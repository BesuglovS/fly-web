<?php
declare(strict_types=1);

/**
 * Нагрузочный замер доски рекордов на временной БД.
 *
 *   php tools/bench-records.php [events=20000] [per=10]
 *
 * Не входит в CI (создаёт десятки тысяч строк), но позволяет измерить
 * flyResultsRecords() на объёме, близком к школьному архиву, без доступа к
 * production-БД. Значения времени/памяти зависят от машины и SQLite.
 */

$events = max(1000, min(200000, (int) ($argv[1] ?? 20000)));
$per = max(1, min(50, (int) ($argv[2] ?? 10)));
$tmp = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'fly-bench-' . bin2hex(random_bytes(4));
putenv('FLY_DATA_DIR=' . $tmp);

require_once __DIR__ . '/../server/lib/http.php';
require_once __DIR__ . '/../server/lib/results.php';

$db = FlyDb::getInstance();
$tracks = FLY_RACES;
$now = time();
$db->beginTransaction();
$insEvent = $db->prepare(
    'INSERT INTO race_events (record_key, source, title, class_name, track, mode, format, rated, finished_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
);
$insRow = $db->prepare(
    'INSERT INTO race_rows (event_id, user_id, name, name_norm, class_name, place, fin, time, prog, done, failed)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
);
for ($i = 1; $i <= $events; $i++) {
    $track = $tracks[$i % count($tracks)];
    $mode = $i % 3 === 0 ? 'acro' : 'angle';
    $rated = $i % 4 !== 0 ? 1 : 0;
    $ts = $now - ($events - $i) * 30;
    $insEvent->execute(['bench:' . $i, 'comp', 'Bench', 'Bench class', $track, $mode, 'heats', $rated, $ts, $ts]);
    $eventId = (int) $db->lastInsertId();
    for ($place = 1; $place <= 6; $place++) {
        $uid = 100000 + (($i + $place) % 500);
        $name = 'Pilot ' . $uid;
        $time = 25.0 + (($i * 7 + $place * 3) % 120);
        $insRow->execute([$eventId, $uid, $name, mb_strtolower($name), 'Bench class', $place, $time, $time, 40, 1, 0]);
    }
}
$db->commit();

$start = hrtime(true);
$result = flyResultsRecords($db, ['per' => $per, 'track' => 'utt1', 'kind' => 'comp']);
$elapsedMs = (hrtime(true) - $start) / 1e6;
$rows = 0;
foreach ($result['groups'] ?? [] as $group) {
    $rows += count($group['rows'] ?? []);
}

printf(
    "events=%d rows=%d per=%d selected_groups=%d selected_rows=%d time=%.1f ms memory=%.1f MiB\n",
    $events,
    $events * 6,
    $per,
    count($result['groups'] ?? []),
    $rows,
    $elapsedMs,
    memory_get_peak_usage(true) / 1048576
);

foreach (['signaling.db', 'signaling.db-wal', 'signaling.db-shm'] as $f) {
    @unlink($tmp . DIRECTORY_SEPARATOR . $f);
}
@rmdir($tmp);
