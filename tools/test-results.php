<?php
declare(strict_types=1);

/**
 * Проверки целостности результатов без веб-сервера:
 *
 *   php tools/test-results.php
 *
 * Работает на временном каталоге (FLY_DATA_DIR), рабочую БД не трогает.
 * Проверяет:
 *   1) отсутствующие в отчёте гонщики ростера получают DNF (а не исчезают);
 *   2) ingest-нормализация отвергает подделанный fin и плохой finishedAt;
 *   3) начатую гонку нельзя отменить через control.started=false, а
 *      roster/hostAtStart фиксируются один раз.
 */

$tmp = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'fly-results-' . bin2hex(random_bytes(4));
putenv('FLY_DATA_DIR=' . $tmp);

require_once __DIR__ . '/../server/lib/http.php';
require_once __DIR__ . '/../server/lib/results.php';

$fail = 0;
$check = static function (string $name, $got, $want) use (&$fail): void {
    if ($got !== $want) {
        $fail++;
        fwrite(STDERR, "FAIL {$name}: got " . var_export($got, true) . ', want ' . var_export($want, true) . "\n");
    } else {
        echo "ok {$name}\n";
    }
};

/* ── 1. DNF для отсутствующих в отчёте ─────────────────────────────── */
$roster = [
    1 => ['name' => 'A', 'class_name' => '7 В', 'role' => 'racer'],
    2 => ['name' => 'B', 'class_name' => '', 'role' => 'racer'],
    3 => ['name' => 'Boss', 'class_name' => '', 'role' => 'spectator'],
    4 => ['name' => 'C', 'class_name' => '', 'role' => 'racer'],
];
$rows = [[
    'user_id' => 1, 'name' => 'A', 'class_name' => '7 В', 'place' => 1,
    'fin' => 45.0, 'time' => 45.0, 'prog' => 40, 'done' => 1, 'failed' => 0, 'points' => 0,
]];
$out = flyResultsCompleteRoster($rows, $roster);
$byId = [];
foreach ($out as $r) {
    $byId[(int) $r['user_id']] = $r;
}
$check('present row kept', (int) $byId[1]['done'], 1);
$check('missing racer added', isset($byId[2]), true);
$check('missing racer is DNF', (int) $byId[2]['failed'], 1);
$check('missing racer has no fin', $byId[2]['fin'], null);
$check('spectator not added', isset($byId[3]), false);
$check('second missing racer added', isset($byId[4]), true);
$check('roster rows count', count($out), 3);

/* ── 2. Нормализация ingest: fin и finishedAt ──────────────────────── */
function ingestEvent(int $finishedAt, float $fin): array
{
    return [
        'key' => 'k' . $finishedAt,
        'track' => 'utt1',
        'mode' => 'angle',
        'format' => 'race',
        'finishedAt' => $finishedAt,
        'rows' => [
            ['user_id' => 1, 'name' => 'A', 'done' => 1, 'fin' => $fin, 'time' => $fin, 'prog' => 40],
            ['user_id' => 2, 'name' => 'B', 'done' => 1, 'fin' => 50, 'time' => 50, 'prog' => 40],
        ],
    ];
}
$norm = flyResultsNormalizeEvent(ingestEvent(time(), 0.01));
$check('fake fin -> DNF', (int) $norm['event']['rows'][0]['failed'], 1);
$check('fake fin -> done=0', (int) $norm['event']['rows'][0]['done'], 0);
$check('fake fin -> fin=null', $norm['event']['rows'][0]['fin'], null);

$norm = flyResultsNormalizeEvent(ingestEvent(time(), 45));
$check('honest fin kept', (float) $norm['event']['rows'][0]['fin'], 45.0);

$check('finishedAt=0 rejected', flyResultsNormalizeEvent(ingestEvent(0, 45))['event'], null);
$check('future finishedAt rejected', flyResultsNormalizeEvent(ingestEvent(time() + 3600, 45))['event'], null);
$check('ms timestamp accepted', flyResultsNormalizeEvent(ingestEvent((time() - 60) * 1000, 45))['event'] !== null, true);

/* ── 3. started=false не откатывает гонку, roster фиксируется ──────── */
$db = FlyDb::getInstance();
$now = time();
$db->exec("INSERT INTO rooms (title, map, params, host_user_id, started, max, created_at)
           VALUES ('t', 'meadow', '{}', 42, 0, 4, {$now})");
$roomId = (int) $db->lastInsertId();
$db->exec("INSERT INTO players (user_id, name, room_id, slot, seen_at, joined_at)
           VALUES (1, 'A', {$roomId}, 0, {$now}, {$now})");

flyApplyControl($db, $roomId, 42, ['started' => true], $now + 1, false);
$room = $db->query("SELECT started, params FROM rooms WHERE id = {$roomId}")->fetch();
$params = json_decode((string) $room['params'], true);
$check('first start -> started=1', (int) $room['started'], 1);
$check('first start -> hostAtStart=42', (int) ($params['hostAtStart'] ?? 0), 42);
$check('first start -> roster captured', count($params['roster'] ?? []), 1);

/* Позже вошёл второй участник. */
$db->exec("INSERT INTO players (user_id, name, room_id, slot, seen_at, joined_at)
           VALUES (2, 'B', {$roomId}, 1, {$now}, {$now})");

flyApplyControl($db, $roomId, 42, ['started' => false], $now + 2, false);
$started = (int) $db->query("SELECT started FROM rooms WHERE id = {$roomId}")->fetchColumn();
$check('started=false does not reset', $started, 1);

flyApplyControl($db, $roomId, 42, ['started' => true], $now + 3, false);
$params = json_decode((string) $db->query("SELECT params FROM rooms WHERE id = {$roomId}")->fetchColumn(), true);
$check('roster not re-captured', count($params['roster'] ?? []), 1);
$check('hostAtStart kept', (int) ($params['hostAtStart'] ?? 0), 42);

/* Новый заезд в той же комнате (startedAt) — новый актуальный roster. */
$db->exec("INSERT INTO players (user_id, name, room_id, slot, seen_at, joined_at)
           VALUES (3, 'C', {$roomId}, 2, {$now}, {$now})");
flyApplyControl($db, $roomId, 42, ['started' => true, 'startedAt' => $now * 1000], $now + 4, false);
$params = json_decode((string) $db->query("SELECT params FROM rooms WHERE id = {$roomId}")->fetchColumn(), true);
$check('restart -> roster refreshed', count($params['roster'] ?? []), 3);
$check('restart -> server startedAt', (int) ($params['startedAt'] ?? 0), ($now + 4) * 1000);

/* ── 4. Pair/director: после F5 возвращается только стартовый состав ── */
$pairId = flyCreateRoom($db, 42, 'Admin', 'Пара', $now, 3, true, false);
$db->exec("DELETE FROM players WHERE user_id IN (2,3,4)");
$db->prepare('INSERT INTO players (user_id, name, room_id, slot, seen_at, joined_at) VALUES (?, ?, ?, ?, ?, ?)')
    ->execute([2, 'R1', $pairId, 0, $now, $now]);
$db->prepare('INSERT INTO players (user_id, name, room_id, slot, seen_at, joined_at) VALUES (?, ?, ?, ?, ?, ?)')
    ->execute([3, 'R2', $pairId, 1, $now, $now]);
flyApplyControl($db, $pairId, 42, ['started' => true, 'startedAt' => ($now - 20) * 1000], $now, true);
flyRemovePlayer($db, 2, $pairId, $now + 1);
$intruder = flyJoinRoom($db, 4, 'New', $pairId, $now + 2);
$rejoin = flyJoinRoom($db, 2, 'R1', $pairId, $now + 2);
$pairParams = json_decode((string) $db->query("SELECT params FROM rooms WHERE id = {$pairId}")->fetchColumn(), true);
$check('pair: участник стартового roster возвращается', (bool) $rejoin['ok'], true);
$check('pair: чужой после старта отклонён', (int) ($intruder['code'] ?? 0), 409);
$check('pair: startedAt взят по серверным часам', (int) ($pairParams['startedAt'] ?? 0), $now * 1000);

/* Уборка временного каталога (закрыть PDO до удаления — Windows). */
$db = null;
FlyDb::close();
foreach (['signaling.db', 'signaling.db-wal', 'signaling.db-shm'] as $f) {
    @unlink($tmp . DIRECTORY_SEPARATOR . $f);
}
@rmdir($tmp);

if ($fail) {
    fwrite(STDERR, "\nFAILED: {$fail}\n");
    exit(1);
}
echo "\nOK: результаты, DNF и защита комнаты работают как задумано.\n";
