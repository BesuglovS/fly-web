<?php
declare(strict_types=1);

/**
 * Проверки отчёта сетевой гонки/турнира без веб-сервера:
 *
 *   php tools/test-report.php
 *
 * Временная БД (FLY_DATA_DIR). Проверяет:
 *   1) авторитетные проверки внутри транзакции: повторный отчёт рейтинговой
 *      комнаты не пишет второе событие и второй раз не меняет Elo (BE-01);
 *   2) параллельные отчёты с разными race_key: учитывается ровно один —
 *      два процесса одновременно бьют в одну комнату (BE-01);
 *   3) тренировочная комната: повтор в пределах 20 с → 429;
 *   4) инвариант done/failed в строках отчёта (BE-06);
 *   5) порядок турнирных заездов: первый только из prep, следующий только из
 *      between, повтор текущего идемпотентен, отчёт только текущего раунда
 *      и не откатывает state активного заезда (BE-05).
 */

$tmp = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'fly-report-' . bin2hex(random_bytes(4));
putenv('FLY_DATA_DIR=' . $tmp);

require_once __DIR__ . '/../server/lib/http.php';
require_once __DIR__ . '/../server/lib/Db.php';
require_once __DIR__ . '/../server/lib/rating.php';
require_once __DIR__ . '/../server/lib/results.php';
require_once __DIR__ . '/../server/lib/report.php';

$fail = 0;
$check = static function (string $name, $got, $want) use (&$fail): void {
    if ($got !== $want) {
        $fail++;
        fwrite(STDERR, "FAIL {$name}: got " . var_export($got, true) . ', want ' . var_export($want, true) . "\n");
    } else {
        echo "ok {$name}\n";
    }
};
$noClasses = static fn(array $ids): array => [];
$db = FlyDb::getInstance();
$now = time();

/** Комната с двумя гонщиками; хост — 101. */
$makeRoom = static function (PDO $db, array $params, int $now, string $title = 'Тест'): int {
    /* Серверное время старта должно быть раньше реалистичных fin=45..50 с. */
    $params['startedAt'] = ($now - 60) * 1000;
    /* players.user_id — глобально уникальный ключ (игрок в одной комнате),
       поэтому прошлые тестовые комнаты «освобождаем». */
    $db->exec('DELETE FROM players');
    $db->prepare(
        'INSERT INTO rooms (title, map, params, host_user_id, started, max, created_at)
         VALUES (?, ?, ?, 101, 0, 4, ?)'
    )->execute([$title, 'meadow', json_encode($params), $now]);
    $roomId = (int) $db->lastInsertId();
    $insPlayer = $db->prepare(
        'INSERT INTO players (user_id, name, room_id, slot, seen_at, joined_at) VALUES (?, ?, ?, ?, ?, ?)'
    );
    $insPlayer->execute([101, 'A', $roomId, 0, $now, $now]);
    $insPlayer->execute([102, 'B', $roomId, 1, $now, $now]);
    return $roomId;
};
$rows = static fn(float $a = 45.0, float $b = 50.0): array => [
    ['user_id' => 101, 'name' => 'A', 'done' => true, 'failed' => false, 'fin' => $a, 'time' => $a, 'prog' => 40,
        'model' => 'racing', 'motor' => '2807', 'prop' => '5', 'battery' => '6s'],
    ['user_id' => 102, 'name' => 'B', 'done' => true, 'failed' => false, 'fin' => $b, 'time' => $b, 'prog' => 40,
        'model' => 'racing', 'motor' => '2807', 'prop' => '5', 'battery' => '6s'],
];
$report = static function (array $body) use ($db, $noClasses): array {
    return flyReportSubmit($db, 101, $body, $noClasses);
};
$reportError = static function (array $body) use ($db, $noClasses): array {
    try {
        flyReportSubmit($db, 101, $body, $noClasses);
    } catch (FlyHttpError $e) {
        return ['code' => $e->statusCode(), 'error' => $e->getMessage()];
    }
    return ['code' => 0, 'error' => ''];
};

/* ── 1. Рейтинговая комната: один отчёт, второе событие невозможно ──── */
$ratedRoom = $makeRoom($db, ['mode' => 'angle', 'race' => 'utt1', 'rated' => 1], $now, 'Рейтинг');
flyApplyControl($db, $ratedRoom, 101, ['started' => true], $now);
$first = $report(['room_id' => $ratedRoom, 'race_key' => 'k1', 'rows' => $rows(), 'track' => 'utt1']);
$check('rated: first report accepted', $first['status'], 'accepted');
$second = $report(['room_id' => $ratedRoom, 'race_key' => 'k2', 'rows' => $rows(44.0, 49.0), 'track' => 'utt1']);
$check('rated: second report rated_once', $second['status'], 'rated_once');
$check('rated: only one event', (int) $db->query('SELECT COUNT(*) FROM race_events')->fetchColumn(), 1);
$check('rated: only one Elo race for A',
    (int) $db->query('SELECT races FROM ratings WHERE user_id = 101')->fetchColumn(), 1);
$params = json_decode((string) $db->query("SELECT params FROM rooms WHERE id = {$ratedRoom}")->fetchColumn(), true);
$check('rated: lastReportAt saved', (int) ($params['lastReportAt'] ?? 0) > 0, true);
$check('rated: event model saved',
    (string) $db->query("SELECT model FROM race_events WHERE record_key = 'net:{$ratedRoom}:k1'")->fetchColumn(),
    'racing');
$check('rated: event build saved',
    (string) $db->query(
        "SELECT motor || '/' || prop || '/' || battery FROM race_events WHERE record_key = 'net:{$ratedRoom}:k1'"
    )->fetchColumn(),
    '2807/5/6s');
$check('rated: row model saved',
    (string) $db->query("SELECT DISTINCT r.model FROM race_rows r JOIN race_events e ON e.id = r.event_id
                         WHERE e.record_key = 'net:{$ratedRoom}:k1'")->fetchColumn(),
    'racing');
$check('rated: row build saved',
    (string) $db->query("SELECT DISTINCT r.motor || '/' || r.prop || '/' || r.battery FROM race_rows r
                         JOIN race_events e ON e.id = r.event_id
                         WHERE e.record_key = 'net:{$ratedRoom}:k1'")->fetchColumn(),
    '2807/5/6s');

/* ── 2. Параллельные отчёты в новую рейтинговую комнату ─────────────── */
$parRoom = $makeRoom($db, ['mode' => 'angle', 'race' => 'utt1', 'rated' => 1], $now, 'Параллель');
flyApplyControl($db, $parRoom, 101, ['started' => true], $now);
$before = (int) $db->query('SELECT COUNT(*) FROM race_events')->fetchColumn();

$libPath = realpath(__DIR__ . '/../server/lib/report.php');
$workerFile = $tmp . DIRECTORY_SEPARATOR . 'report-worker.php';
$goFile = $tmp . DIRECTORY_SEPARATOR . 'go.flag';
$payloadA = $tmp . DIRECTORY_SEPARATOR . 'payload-a.json';
$payloadB = $tmp . DIRECTORY_SEPARATOR . 'payload-b.json';
file_put_contents($workerFile, "<?php\ndeclare(strict_types=1);\n"
    . 'require ' . var_export($libPath, true) . ";\n"
    . 'putenv(' . var_export('FLY_DATA_DIR=' . $tmp, true) . ");\n"
    . '$payload = json_decode((string) file_get_contents($argv[1]), true);' . "\n"
    . '$go = (string) $argv[2];' . "\n"
    . '$deadline = microtime(true) + 20;' . "\n"
    . 'while (!is_file($go)) { if (microtime(true) > $deadline) { echo "timeout"; exit(9); } usleep(2000); }' . "\n"
    . '$db = FlyDb::getInstance();' . "\n"
    . 'try {' . "\n"
    . '    $res = flyReportSubmit($db, (int) $payload["user"], $payload["body"], static fn(array $ids): array => []);' . "\n"
    . '    echo json_encode(["ok" => true, "status" => $res["status"] ?? ""]);' . "\n"
    . '} catch (FlyHttpError $e) {' . "\n"
    . '    echo json_encode(["ok" => false, "code" => $e->statusCode(), "error" => $e->getMessage()]);' . "\n"
    . '}' . "\n");
file_put_contents($payloadA, json_encode([
    'user' => 101,
    'body' => ['room_id' => $parRoom, 'race_key' => 'par-a', 'track' => 'utt1', 'rows' => $rows()],
]));
file_put_contents($payloadB, json_encode([
    'user' => 101,
    'body' => ['room_id' => $parRoom, 'race_key' => 'par-b', 'track' => 'utt1', 'rows' => $rows(44.5, 49.5)],
]));
@unlink($goFile);

$procs = [];
foreach ([$payloadA, $payloadB] as $payload) {
    $descriptors = [1 => ['pipe', 'w'], 2 => ['pipe', 'w']];
    $proc = proc_open([PHP_BINARY, $workerFile, $payload, $goFile], $descriptors, $pipes);
    $procs[] = [$proc, $pipes];
}
usleep(150000);
file_put_contents($goFile, 'go');
$statuses = [];
foreach ($procs as [$proc, $pipes]) {
    $out = stream_get_contents($pipes[1]);
    $err = stream_get_contents($pipes[2]);
    fclose($pipes[1]);
    fclose($pipes[2]);
    proc_close($proc);
    $decoded = json_decode((string) $out, true);
    if (!is_array($decoded)) {
        $statuses[] = 'broken:' . trim((string) $out . ' ' . (string) $err);
        continue;
    }
    $statuses[] = $decoded['ok'] ? (string) $decoded['status'] : ('error ' . $decoded['code']);
}
sort($statuses);
$check('parallel: one accepted, one rated_once', $statuses, ['accepted', 'rated_once']);
$check('parallel: one new event',
    (int) $db->query('SELECT COUNT(*) FROM race_events')->fetchColumn() - $before, 1);
$check('parallel: Elo applied once',
    (int) $db->query('SELECT races FROM ratings WHERE user_id = 101')->fetchColumn(), 2);
@unlink($goFile);
@unlink($payloadA);
@unlink($payloadB);
@unlink($workerFile);

/* ── 3. Тренировочная комната: повтор в окне 20 с → 429 ─────────────── */
$trainRoom = $makeRoom($db, ['mode' => 'angle', 'race' => 'utt1', 'rated' => 0], $now, 'Тренировка');
flyApplyControl($db, $trainRoom, 101, ['started' => true], $now);
$first = $report(['room_id' => $trainRoom, 'race_key' => 't1', 'rows' => $rows(), 'track' => 'utt1']);
$check('training: first accepted', $first['status'], 'accepted');
$again = $reportError(['room_id' => $trainRoom, 'race_key' => 't2', 'rows' => $rows(), 'track' => 'utt1']);
$check('training: repeat -> 429', $again['code'], 429);

/* ── 4. Инвариант done/failed (BE-06) ───────────────────────────────── */
$invRoom = $makeRoom($db, ['mode' => 'angle', 'race' => 'utt1', 'rated' => 0], $now, 'Инвариант');
flyApplyControl($db, $invRoom, 101, ['started' => true], $now);
$res = $report([
    'room_id' => $invRoom,
    'race_key' => 'inv',
    'track' => 'utt1',
    'rows' => [
        ['user_id' => 101, 'name' => 'A', 'done' => true, 'failed' => true, 'fin' => 45.0, 'time' => 45.0, 'prog' => 40],
        ['user_id' => 102, 'name' => 'B', 'done' => false, 'failed' => false, 'prog' => 10],
    ],
]);
$check('invariant: accepted', $res['status'], 'accepted');
$stmt = $db->query(
    "SELECT r.user_id, r.done, r.failed FROM race_rows r
     JOIN race_events e ON e.id = r.event_id
     WHERE e.record_key = 'net:{$invRoom}:inv' ORDER BY r.user_id"
);
$got = array_map(static fn(array $r): string => $r['done'] . '/' . $r['failed'], $stmt->fetchAll());
$check('invariant: done=1 failed=0, done=0 failed=1', $got, ['1/0', '0/1']);

/* ── 4b. Серверное время и фактическая трасса/режим строки ─────────── */
$timingRoom = $makeRoom($db, ['mode' => 'angle', 'race' => 'utt1', 'rated' => 0], $now, 'Тайминг');
flyApplyControl($db, $timingRoom, 101, ['started' => true], $now);
$paramsNow = json_decode((string) $db->query("SELECT params FROM rooms WHERE id = {$timingRoom}")->fetchColumn(), true);
$paramsNow['startedAt'] = $now * 1000; // заезд начался только что
$db->prepare('UPDATE rooms SET params = ? WHERE id = ?')->execute([json_encode($paramsNow), $timingRoom]);
$tooFast = $reportError([
    'room_id' => $timingRoom, 'race_key' => 'fast', 'track' => 'utt1', 'rows' => $rows(),
]);
$check('timing: мгновенный fin=45 отклонён', $tooFast['code'], 400);

$paramsNow['startedAt'] = ($now - 60) * 1000;
$db->prepare('UPDATE rooms SET params = ? WHERE id = ?')->execute([json_encode($paramsNow), $timingRoom]);
$wrongRows = $rows();
$wrongRows[1]['track'] = 'utt2';
$wrongRows[1]['mode'] = 'angle';
$wrong = $reportError([
    'room_id' => $timingRoom, 'race_key' => 'wrong-track', 'track' => 'utt1', 'rows' => $wrongRows,
]);
$check('track/mode: подмена трассы отклонена', $wrong['code'], 400);

$noGatesRows = $rows();
$noGatesRows[0]['prog'] = 0;
$noGates = $reportError([
    'room_id' => $timingRoom, 'race_key' => 'no-gates', 'track' => 'utt1', 'rows' => $noGatesRows,
]);
$check('финиш без progress ворот отклонён', $noGates['code'], 400);

/* ── 5. Турнир: порядок заездов и идемпотентность (BE-05) ───────────── */
$tournament = [
    'id' => 'site-test',
    'rounds' => 2,
    'tracks' => ['utt1', 'utt2'],
    'mode' => 'angle',
    'createdAt' => $now,
];
$tRoom = flyCreateRoom($db, 101, 'A', '', $now, 4, false, false, $tournament);
$db->exec('DELETE FROM players WHERE user_id = 102');
$db->prepare('INSERT INTO players (user_id, name, room_id, slot, seen_at, joined_at) VALUES (?, ?, ?, ?, ?, ?)')
    ->execute([102, 'B', $tRoom, 1, $now, $now]);
$state = static function () use ($db, $tRoom): array {
    $raw = (string) $db->query("SELECT params FROM rooms WHERE id = {$tRoom}")->fetchColumn();
    $params = json_decode($raw, true);
    return is_array($params['tournamentState'] ?? null) ? $params['tournamentState'] : [];
};
/* В тесте заезд должен «длиться» дольше реалистичного fin=45..50 с. */
$ageTournament = static function (int $seconds) use ($db, $tRoom): void {
    $raw = (string) $db->query("SELECT params FROM rooms WHERE id = {$tRoom}")->fetchColumn();
    $params = json_decode($raw, true);
    $params['tournamentState']['startedAt'] = time() - $seconds;
    $db->prepare('UPDATE rooms SET params = ? WHERE id = ?')->execute([json_encode($params), $tRoom]);
};

/* Пропуск раунда из prep (сразу 2-й) запрещён. */
flyApplyControl($db, $tRoom, 101, ['tournamentRound' => 2, 'tournamentPhase' => 'racing', 'startedAt' => ($now - 60) * 1000, 'started' => true], $now);
$check('tournament: skip from prep ignored', (int) ($state()['round'] ?? 0), 0);

/* Первый заезд — только из prep. */
flyApplyControl($db, $tRoom, 101, [
    'started' => true, 'race' => 'utt1', 'tournamentRound' => 1, 'tournamentPhase' => 'racing', 'startedAt' => ($now - 60) * 1000,
], $now);
$ageTournament(60);
$s1 = $state();
$check('tournament: first racing from prep', [(string) $s1['phase'], (int) $s1['round']], ['racing', 1]);
$startedAt = (int) $s1['startedAt'];

/* Повтор текущего racing идемпотентен и не сбрасывает startedAt. */
flyApplyControl($db, $tRoom, 101, [
    'race' => 'utt1', 'tournamentRound' => 1, 'tournamentPhase' => 'racing', 'startedAt' => ($now - 60) * 1000,
], $now + 10);
$s1b = $state();
$check('tournament: repeat keeps startedAt', (int) $s1b['startedAt'], $startedAt);
$check('tournament: repeat keeps phase', [(string) $s1b['phase'], (int) $s1b['round']], ['racing', 1]);

/* Следующий заезд во время racing запрещён. */
flyApplyControl($db, $tRoom, 101, [
    'race' => 'utt2', 'tournamentRound' => 2, 'tournamentPhase' => 'racing', 'startedAt' => ($now - 60) * 1000,
], $now + 11);
$check('tournament: next while racing ignored', (int) ($state()['round'] ?? 0), 1);

/* Отчёт заезда 2 до его старта → 409. */
$early = $reportError([
    'room_id' => $tRoom, 'track' => 'utt1', 'tournamentRound' => 2, 'rows' => $rows(),
]);
$check('tournament: report future round -> 409', $early['code'], 409);

/* Отчёт текущего заезда принимается. */
$r1 = $report(['room_id' => $tRoom, 'track' => 'utt1', 'tournamentRound' => 1, 'rows' => $rows()]);
$check('tournament: round 1 accepted', $r1['status'], 'accepted');
$check('tournament: phase after round 1', (string) ($r1['tournamentState']['phase'] ?? ''), 'between');
$check('tournament: round after round 1', (int) ($r1['tournamentState']['round'] ?? 0), 1);

/* Повтор отчёта того же раунда — duplicate, очки не двоятся. */
$r1b = $report(['room_id' => $tRoom, 'track' => 'utt1', 'tournamentRound' => 1, 'rows' => $rows(44.0, 49.0)]);
$check('tournament: repeat report duplicate', $r1b['status'], 'duplicate');
$points = 0;
foreach ((array) ($r1b['tournamentState']['standings'] ?? []) as $standing) {
    $points += (int) ($standing['points'] ?? 0);
}
$check('tournament: standings not doubled', $points, 25 + 22);

/* Следующий раунд — только из between. */
flyApplyControl($db, $tRoom, 101, [
    'race' => 'utt2', 'tournamentRound' => 3, 'tournamentPhase' => 'racing', 'startedAt' => ($now - 60) * 1000,
], $now + 20);
$check('tournament: skip from between ignored', (int) ($state()['round'] ?? 0), 1);
flyApplyControl($db, $tRoom, 101, [
    'race' => 'utt2', 'tournamentRound' => 2, 'tournamentPhase' => 'racing', 'startedAt' => ($now - 60) * 1000,
], $now + 21);
$ageTournament(60);
$s2 = $state();
$check('tournament: round 2 started', [(string) $s2['phase'], (int) $s2['round']], ['racing', 2]);

/* Запоздавший отчёт первого раунда не откатывает состояние второго. */
$stale = $report(['room_id' => $tRoom, 'track' => 'utt1', 'tournamentRound' => 1, 'rows' => $rows()]);
$check('tournament: stale report duplicate', $stale['status'], 'duplicate');
$check('tournament: stale report keeps round 2', (int) ($stale['tournamentState']['round'] ?? 0), 2);
$check('tournament: stale report keeps racing', (string) ($stale['tournamentState']['phase'] ?? ''), 'racing');

/* Отчёт текущего второго заезда завершает турнир. */
$r2 = $report(['room_id' => $tRoom, 'track' => 'utt2', 'tournamentRound' => 2, 'rows' => $rows(30.0, 33.0)]);
$check('tournament: round 2 accepted', $r2['status'], 'accepted');
$check('tournament: finished', (string) ($r2['tournamentState']['phase'] ?? ''), 'finished');
$check('tournament: final archive event', (int) $db->query(
    "SELECT COUNT(*) FROM race_events WHERE record_key = 'comp:{$tRoom}:site-test:final'"
)->fetchColumn(), 1);

/* RAT-01: рейтинговый заезд без единого финиша (все DNS/DNF) — тренировка. */
$dnfRoom = $makeRoom($db, ['mode' => 'angle', 'race' => 'utt1', 'rated' => 1], $now, 'Все DNF');
flyApplyControl($db, $dnfRoom, 101, ['started' => true], $now);
$dnfRows = [
    ['user_id' => 101, 'name' => 'A', 'done' => false, 'failed' => true, 'time' => 12.0, 'prog' => 3],
    ['user_id' => 102, 'name' => 'B', 'done' => false, 'failed' => true, 'time' => 10.0, 'prog' => 5],
];
$dnfRes = $report(['room_id' => $dnfRoom, 'race_key' => 'dnf1', 'rows' => $dnfRows, 'track' => 'utt1']);
$check('rat01: all-dnf report accepted', $dnfRes['status'], 'accepted');
$check('rat01: event downgraded to training',
    (int) $db->query("SELECT rated FROM race_events WHERE record_key = 'net:{$dnfRoom}:dnf1'")->fetchColumn(), 0);
$check('rat01: response rated false', $dnfRes['rated'], false);
$check('rat01: room lock released',
    (int) $db->query("SELECT COUNT(*) FROM settings WHERE key = 'rated_net_room:{$dnfRoom}'")->fetchColumn(), 0);
/* Следующий нормальный заезд в той же комнате снова может стать рейтинговым. */
$goodRes = $report(['room_id' => $dnfRoom, 'race_key' => 'good1', 'rows' => $rows(), 'track' => 'utt1']);
$check('rat01: next finished race accepted', $goodRes['status'], 'accepted');
$check('rat01: next finished race is rated', $goodRes['rated'], true);
$check('rat01: next event stored as rated',
    (int) $db->query("SELECT rated FROM race_events WHERE record_key = 'net:{$dnfRoom}:good1'")->fetchColumn(), 1);

/* NEW-01: форс-обновление справочников классов — не чаще раза в 30 с. */
$forceFirst = flyResultsForceClassRefreshAllowed($db, 30);
$check('classes force: first refresh allowed', $forceFirst, true);
$check('classes force: second throttled', flyResultsForceClassRefreshAllowed($db, 30), false);
$check('classes force: zero interval always', flyResultsForceClassRefreshAllowed($db, 0), true);

/* Уборка временного каталога (закрыть PDO — Windows не удаляет открытые файлы SQLite;
   сначала обнуляем замыкания и подготовленные выражения, держащие соединение). */
$report = $reportError = $state = $ageTournament = null;
$stmt = null;
$db = null;
FlyDb::close();
foreach (['signaling.db', 'signaling.db-wal', 'signaling.db-shm'] as $f) {
    @unlink($tmp . DIRECTORY_SEPARATOR . $f);
}
@unlink($goFile);
@rmdir($tmp);

if ($fail) {
    fwrite(STDERR, "\nFAILED: {$fail}\n");
    exit(1);
}
echo "\nOK: отчёт атомарен (в т.ч. параллельно), инвариант done/failed, порядок турнирных заездов и троттлинг обновления классов соблюдены.\n";
