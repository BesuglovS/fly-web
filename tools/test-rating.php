<?php
declare(strict_types=1);

/**
 * Проверка пересчёта Elo без веб-сервера:
 *
 *   php tools/test-rating.php
 *
 * Использует временный каталог данных (FLY_DATA_DIR), поэтому рабочую БД
 * и `server/data` не трогает. Проверяет то, что легко сломать незаметно:
 * среднее место считается по финишам, а сходы его не «улучшают».
 */

$tmp = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'fly-rating-' . bin2hex(random_bytes(4));
putenv('FLY_DATA_DIR=' . $tmp);

require_once __DIR__ . '/../server/lib/Db.php';
require_once __DIR__ . '/../server/lib/rating.php';

$fail = static function (string $msg): void {
    fwrite(STDERR, "FAIL: {$msg}\n");
    exit(1);
};

$db = FlyDb::getInstance();
$now = time();

/* Два рейтинговых заезда: A выигрывает первый и сходит во втором,
   B финиширует вторым и первым. */
$events = [
    [$now - 600, [['A', 1, 1, 0], ['B', 2, 2, 0]]],
    [$now - 300, [['A', 0, 0, 1], ['B', 1, 1, 0]]],
];
$insEvent = $db->prepare(
    'INSERT INTO race_events (record_key, source, track, mode, format, rated, finished_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
);
$insRow = $db->prepare(
    'INSERT INTO race_rows (event_id, user_id, name, place, fin, time, prog, done, failed)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
);

$uid = ['A' => 101, 'B' => 102];
foreach ($events as $i => [$ts, $rows]) {
    $insEvent->execute(["test:$i", 'comp', 'utt1', 'angle', 'heats', 1, $ts, $ts]);
    $eventId = (int) $db->lastInsertId();
    foreach ($rows as [$name, $place, $fin, $failed]) {
        $insRow->execute([
            $eventId,
            $uid[$name],
            $name,
            $place,
            $failed ? null : 30.0 + $place,
            $failed ? 12.0 : 30.0 + $place,
            100,
            $failed ? 0 : 1,
            $failed ? 1 : 0,
        ]);
    }
}

flyRatingRebuild($db);

$board = [];
foreach (flyRatingLeaderboard($db, 10) as $row) {
    $board[$row['name']] = $row;
}

/* A: одна гонка доехана (1-е место) и один сход → среднее место 1.0.
   Раньше делилось на races и получалось 0.5 — «лучше» двух финишей B. */
if (!isset($board['A'], $board['B'])) {
    $fail('в рейтинге нет обоих пилотов');
}
if ((float) $board['A']['avg_place'] !== 1.0) {
    $fail('avg_place A = ' . $board['A']['avg_place'] . ', ожидалось 1.0 (сход не учитывается)');
}
if ((float) $board['B']['avg_place'] !== 1.5) {
    $fail('avg_place B = ' . $board['B']['avg_place'] . ', ожидалось 1.5');
}
if ((int) $board['A']['races'] !== 2) {
    $fail('races A = ' . $board['A']['races'] . ', ожидалось 2');
}
if ($board['A']['rating'] <= 0 || $board['B']['rating'] <= 0) {
    $fail('рейтинг не пересчитан');
}

/* Уборка: каталог временный, но не оставляем мусор в %TEMP%. */
foreach (['signaling.db', 'signaling.db-wal', 'signaling.db-shm'] as $f) {
    @unlink($tmp . DIRECTORY_SEPARATOR . $f);
}
@rmdir($tmp);

echo "OK: Elo и среднее место считаются верно (A avg=1.0 при 1 финише + 1 сход).\n";
