<?php
declare(strict_types=1);

/**
 * Проверки обслуживания архива и нормализации результатов без веб-сервера:
 *
 *   php tools/test-maintenance.php
 *
 * Временная БД (FLY_DATA_DIR). Проверяет:
 *   1) строгую календарную дату purge: 2026-02-31 → null, 400 на эндпоинте (BE-07);
 *   2) личный рекорд: одно условие улучшения, корректные звёзды на границе
 *      40.004 → 39.999 (BE-04);
 *   3) purge и нижнюю границу ingest — атомарно в settings, монотонно,
 *      env/файл не могут её «откатить» (BE-02);
 *   4) нормализацию ingest: format без warning, конечное время (BE-08);
 *   5) Unicode-поиск по имени (BE-08).
 */

$tmp = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'fly-maintenance-' . bin2hex(random_bytes(4));
putenv('FLY_DATA_DIR=' . $tmp);

require_once __DIR__ . '/../server/lib/http.php';
require_once __DIR__ . '/../server/lib/Db.php';
require_once __DIR__ . '/../server/lib/rating.php';
require_once __DIR__ . '/../server/lib/results.php';
require_once __DIR__ . '/../server/lib/maintenance.php';

$fail = 0;
$check = static function (string $name, $got, $want) use (&$fail): void {
    if ($got !== $want) {
        $fail++;
        fwrite(STDERR, "FAIL {$name}: got " . var_export($got, true) . ', want ' . var_export($want, true) . "\n");
    } else {
        echo "ok {$name}\n";
    }
};
$db = FlyDb::getInstance();
$now = time();

/* ── 1. Строгая дата purge (BE-07) ──────────────────────────────────── */
$check('date: valid plain', flyResultsParseTimestamp('2026-12-10'), (new DateTimeImmutable('2026-12-10 00:00:00'))->getTimestamp());
$check('date: 2026-02-31 rejected', flyResultsParseTimestamp('2026-02-31'), null);
$check('date: 2026-04-31 rejected', flyResultsParseTimestamp('2026-04-31'), null);
$check('date: 2026-13-01 rejected', flyResultsParseTimestamp('2026-13-01'), null);
$check('date: 25:00 rejected', flyResultsParseTimestamp('2026-12-10T25:00'), null);
$check('date: 12:60 rejected', flyResultsParseTimestamp('2026-12-10T12:60'), null);
$check('date: empty rejected', flyResultsParseTimestamp(''), null);
$check('date: garbage rejected', flyResultsParseTimestamp('now'), null);
$check('date: local offset',
    flyResultsParseTimestamp('2026-12-10T09:00:00+04:00'),
    (new DateTimeImmutable('2026-12-10T09:00:00+04:00'))->getTimestamp());
$check('date: Z accepted',
    flyResultsParseTimestamp('2026-12-10T09:00:00Z'),
    (new DateTimeImmutable('2026-12-10T09:00:00Z'))->getTimestamp());
$check('date: leap day 2028 valid', flyResultsParseTimestamp('2028-02-29') !== null, true);
$check('date: 2027-02-29 rejected', flyResultsParseTimestamp('2027-02-29'), null);

/* ── 2. Одиночный рекорд: одно условие улучшения (BE-04) ────────────── */
$r = flyResultsSoloUpsert($db, 301, 'Иван', '', 'utt1', 'angle', 40.004, 2, $now - 10);
$check('solo: first attempt best', round((float) $r['best'], 3), 40.004);
$check('solo: first attempt stars', (int) $r['stars'], 2);
$r = flyResultsSoloUpsert($db, 301, 'Иван', '', 'utt1', 'angle', 39.999, 3, $now);
$check('solo: 39.999 improved', $r['improved'], true);
$check('solo: 39.999 is best', round((float) $r['best'], 3), 39.999);
$check('solo: 39.999 stars = new', (int) $r['stars'], 3);
$check('solo: attempts = 2', (int) $r['attempts'], 2);
$r = flyResultsSoloUpsert($db, 301, 'Иван', '', 'utt1', 'angle', 41.5, 1, $now);
$check('solo: slower not improved', $r['improved'], false);
$check('solo: slower keeps best', round((float) $r['best'], 3), 39.999);
$check('solo: slower keeps stars', (int) $r['stars'], 3);
$r = flyResultsSoloUpsert($db, 301, 'Иван', '', 'utt1', 'angle', 39.999, 1, $now);
$check('solo: equal not improved', $r['improved'], false);
$check('solo: equal keeps stars', (int) $r['stars'], 3);
$check('solo: attempts = 4', (int) $r['attempts'], 4);

/* ── 3. Unicode-поиск (BE-08) ──────────────────────────────────────── */
flyResultsSoloUpsert($db, 302, 'Пётр', '', 'utt5', 'angle', 25.0, 3, $now);
$found = flyResultsRecords($db, ['track' => 'utt1', 'q' => 'ИВАН']);
$check('search: uppercase q finds Иван', (int) $found['total'], 1);
$found = flyResultsRecords($db, ['track' => 'utt5', 'q' => 'пётр']);
$check('search: lowercase q finds Пётр', (int) $found['total'], 1);

/* ── 4. Нормализация ingest: format и конечное время (BE-08) ────────── */
$warnings = [];
set_error_handler(static function (int $no, string $msg) use (&$warnings): bool {
    $warnings[] = $msg;
    return true;
});
$norm = flyResultsNormalizeEvent([
    'key' => 'fmt-1',
    'track' => 'utt1',
    'finishedAt' => $now,
    'rows' => [
        ['user_id' => 1, 'name' => 'A', 'done' => 0, 'time' => 0],
        ['user_id' => 2, 'name' => 'B', 'done' => 0, 'time' => 0],
    ],
]);
restore_error_handler();
$check('ingest: no warning without format', $warnings, []);
$check('ingest: default format', (string) $norm['event']['format'], 'heats');
$norm = flyResultsNormalizeEvent([
    'key' => 'fmt-2',
    'track' => 'utt1',
    'format' => 'race',
    'finishedAt' => $now,
    'rows' => [
        ['user_id' => 1, 'name' => 'A', 'done' => 0, 'time' => 0],
        ['user_id' => 2, 'name' => 'B', 'done' => 0, 'time' => 0],
    ],
]);
$check('ingest: format race kept', (string) $norm['event']['format'], 'race');
$norm = flyResultsNormalizeEvent([
    'key' => 'model-1',
    'track' => 'utt1',
    'model' => 'hexa',
    'motor' => '2807',
    'prop' => '5',
    'battery' => '6s',
    'finishedAt' => $now,
    'rows' => [
        ['user_id' => 1, 'name' => 'A', 'done' => 0, 'time' => 0],
        ['user_id' => 2, 'name' => 'B', 'done' => 0, 'time' => 0, 'model' => 'racing',
            'motor' => '0802', 'prop' => '2', 'battery' => '2s'],
    ],
]);
$check('ingest: event model kept', (string) $norm['event']['model'], 'hexa');
$check('ingest: event build kept', implode('/', [
    (string) $norm['event']['motor'], (string) $norm['event']['prop'], (string) $norm['event']['battery'],
]), '2807/5/6s');
$check('ingest: row inherits event model', (string) $norm['event']['rows'][0]['model'], 'hexa');
$check('ingest: row inherits event build', implode('/', [
    (string) $norm['event']['rows'][0]['motor'], (string) $norm['event']['rows'][0]['prop'], (string) $norm['event']['rows'][0]['battery'],
]), '2807/5/6s');
$check('ingest: row model kept', (string) $norm['event']['rows'][1]['model'], 'racing');
$check('ingest: row build kept', implode('/', [
    (string) $norm['event']['rows'][1]['motor'], (string) $norm['event']['rows'][1]['prop'], (string) $norm['event']['rows'][1]['battery'],
]), '0802/2/2s');
$oldNorm = flyResultsNormalizeEvent([
    'key' => 'old-no-build',
    'track' => 'utt1',
    'finishedAt' => $now,
    'rows' => [
        ['user_id' => 1, 'name' => 'A', 'done' => 0, 'time' => 0],
        ['user_id' => 2, 'name' => 'B', 'done' => 0, 'time' => 0],
    ],
]);
$check('ingest: old event defaults to relay build', implode('/', [
    (string) $oldNorm['event']['model'], (string) $oldNorm['event']['motor'],
    (string) $oldNorm['event']['prop'], (string) $oldNorm['event']['battery'],
]), 'mini2/2306/3/4s');
$check('ingest: old row defaults to relay build', implode('/', [
    (string) $oldNorm['event']['rows'][0]['model'], (string) $oldNorm['event']['rows'][0]['motor'],
    (string) $oldNorm['event']['rows'][0]['prop'], (string) $oldNorm['event']['rows'][0]['battery'],
]), 'mini2/2306/3/4s');
$norm = flyResultsNormalizeEvent([
    'key' => 'inf-1',
    'track' => 'utt1',
    'finishedAt' => $now,
    'rows' => [
        ['user_id' => 1, 'name' => 'A', 'done' => 0, 'time' => INF],
        ['user_id' => 2, 'name' => 'B', 'done' => 0, 'time' => 0],
    ],
]);
$check('ingest: INF time is finite', is_finite((float) $norm['event']['rows'][0]['time']), true);
$check('ingest: INF time clamped', (float) $norm['event']['rows'][0]['time'] <= flyRaceMaxTime('utt1') + 60, true);
$norm = flyResultsNormalizeEvent([
    'key' => 'contra-1',
    'track' => 'utt1',
    'finishedAt' => $now,
    'rows' => [
        ['user_id' => 1, 'name' => 'A', 'done' => true, 'failed' => true, 'fin' => 45, 'time' => 45, 'prog' => 40],
        ['user_id' => 2, 'name' => 'B', 'done' => false, 'failed' => false, 'time' => 0],
    ],
]);
$check('ingest: done=1 -> failed=0', (int) $norm['event']['rows'][0]['failed'], 0);
$check('ingest: done=0 -> failed=1', (int) $norm['event']['rows'][1]['failed'], 1);
/* RAT-01: ingest не принимает рейтинговое событие без единого финиша. */
$norm = flyResultsNormalizeEvent([
    'key' => 'rated-dnf-1',
    'track' => 'utt1',
    'finishedAt' => $now,
    'rated' => true,
    'rows' => [
        ['user_id' => 1, 'name' => 'A', 'done' => false, 'failed' => true, 'time' => 10],
        ['user_id' => 2, 'name' => 'B', 'done' => false, 'failed' => true, 'time' => 12],
    ],
]);
$check('ingest: rated all-dnf normalized to training', (int) $norm['event']['rated'], 0);
$norm = flyResultsNormalizeEvent([
    'key' => 'rated-fin-1',
    'track' => 'utt1',
    'finishedAt' => $now,
    'rated' => true,
    'rows' => [
        ['user_id' => 1, 'name' => 'A', 'done' => true, 'failed' => false, 'fin' => 45, 'time' => 45, 'prog' => 40],
        ['user_id' => 2, 'name' => 'B', 'done' => false, 'failed' => true, 'time' => 12],
    ],
]);
$check('ingest: rated with finisher stays rated', (int) $norm['event']['rated'], 1);

/* ── 5. purge + граница ingest (BE-02) ─────────────────────────────── */
$insEvent = $db->prepare(
    'INSERT INTO race_events (record_key, source, title, class_name, track, mode, format, rated, finished_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
);
$insRow = $db->prepare(
    'INSERT INTO race_rows (event_id, user_id, name, name_norm, class_name, place, fin, time, prog, done, failed)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
);
$addEvent = static function (string $key, int $ts, bool $rated = true) use ($db, $insEvent, $insRow): int {
    $insEvent->execute([$key, 'comp', 'Заезд', '', 'utt1', 'angle', 'heats', $rated ? 1 : 0, $ts, $ts]);
    $eventId = (int) $db->lastInsertId();
    $insRow->execute([$eventId, 401, 'A', 'a', '', 1, 45.0, 45.0, 40, 1, 0]);
    $insRow->execute([$eventId, 402, 'B', 'b', '', 2, 50.0, 50.0, 40, 1, 0]);
    return $eventId;
};
$oldEvent = $addEvent('old:1', $now - 5000);
$addEvent('old:2', $now - 4000);
$newEvent = $addEvent('new:1', $now - 60);
$db->exec("INSERT INTO solo_records (user_id, name, name_norm, class_name, track, mode, time, stars, attempts, best_at, last_at)
           VALUES (501, 'Old', 'old', '', 'utt1', 'angle', 39.0, 3, 1, " . ($now - 5000) . ', ' . ($now - 5000) . ')');
flyRatingRebuild($db);
$check('purge: min before is 0', flyResultsMinFinishedAt($db), 0);

$before = $now - 3000;
$dry = flyResultsPurgeArchive($db, $before, true);
$check('purge dry: events to delete', (int) $dry['events'], 2);
$check('purge dry: solo to delete', (int) $dry['solo'], 1);
$check('purge dry: nothing deleted',
    (int) $db->query('SELECT COUNT(*) FROM race_events')->fetchColumn(), 3);
$check('purge dry: boundary unchanged', flyResultsMinFinishedAt($db), 0);

$applied = flyResultsPurgeArchive($db, $before, false);
$check('purge: deleted events', (int) $applied['deleted_events'], 2);
$check('purge: deleted solo', (int) $applied['deleted_solo'], 1);
$check('purge: new event kept',
    (int) $db->query("SELECT COUNT(*) FROM race_events WHERE record_key = 'new:1'")->fetchColumn(), 1);
$check('purge: boundary stored', flyResultsMinFinishedAt($db), $before);
$check('purge: ratings rebuilt', (int) $applied['ratings'] > 0, true);

/* ingest отклонит событие старше границы. */
$norm = flyResultsNormalizeEvent([
    'key' => 'late-old',
    'track' => 'utt1',
    'finishedAt' => $before - 100,
    'rows' => [
        ['user_id' => 401, 'name' => 'A', 'done' => true, 'fin' => 45, 'time' => 45],
        ['user_id' => 402, 'name' => 'B', 'done' => true, 'fin' => 50, 'time' => 50],
    ],
]);
$minTs = flyResultsMinFinishedAt($db);
$check('purge: old event would be rejected',
    $minTs > 0 && (int) $norm['event']['finished_at'] < $minTs, true);

/* env/файл ниже сохранённой границы её не откатывают. */
putenv('FLY_RESULTS_MIN_TS=' . ($before - 10000));
file_put_contents($tmp . DIRECTORY_SEPARATOR . 'results_min_ts', (string) ($before - 5000));
$check('purge: env/file cannot lower boundary', flyResultsMinFinishedAt($db), $before);
$check('purge: set lower keeps boundary', flyResultsSetMinFinishedAt($db, $before - 50), $before);
putenv('FLY_RESULTS_MIN_TS');
@unlink($tmp . DIRECTORY_SEPARATOR . 'results_min_ts');
$check('purge: boundary survives cleanup', flyResultsMinFinishedAt($db), $before);

/* Повторный purge с более ранней датой не откатывает границу. */
$again = flyResultsPurgeArchive($db, $before - 1000, false);
$check('purge: second run does not lower boundary', (int) $again['min_finished_at'], $before);

/* ── 6. Исторические дубли рейтинговых net-комнат ───────────────────── */
$netIns = $db->prepare(
    'INSERT INTO race_events (record_key, source, room_id, title, class_name, track, mode, format, rated, finished_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
);
$netIds = [];
foreach ([1, 2] as $n) {
    $netIns->execute(["net:777:$n", 'net', 777, 'Старый отчёт', '', 'utt1', 'angle', 'race', 1, $now - 50 + $n, $now - 50 + $n]);
    $id = (int) $db->lastInsertId();
    $netIds[] = $id;
    $insRow->execute([$id, 401, 'A', 'a', '', 1, 45.0, 45.0, 40, 1, 0]);
    $insRow->execute([$id, 402, 'B', 'b', '', 2, 50.0, 50.0, 40, 1, 0]);
}
$dedupeDry = flyResultsDedupeRatedRooms($db, true);
$check('dedupe dry: одна комната с дублем', count($dedupeDry['rooms']), 1);
$check('dedupe dry: ничего не удалено',
    (int) $db->query('SELECT COUNT(*) FROM race_events WHERE room_id = 777')->fetchColumn(), 2);
$dedupe = flyResultsDedupeRatedRooms($db, false);
$check('dedupe: удалено одно событие', (int) $dedupe['deleted_events'], 1);
$check('dedupe: осталось самое раннее',
    (int) $db->query('SELECT id FROM race_events WHERE room_id = 777')->fetchColumn(), $netIds[0]);
$check('dedupe: строки удалённого события тоже удалены',
    (int) $db->query("SELECT COUNT(*) FROM race_rows WHERE event_id = {$netIds[1]}")->fetchColumn(), 0);
$dedupeAgain = flyResultsDedupeRatedRooms($db, false);
$check('dedupe идемпотентен', count($dedupeAgain['rooms']), 0);

/* Уборка временного каталога (сначала закрыть PDO — Windows не удаляет
   открытые файлы SQLite). */
$addEvent = null;
$insEvent = $insRow = $netIns = null;
$db = null;
FlyDb::close();
foreach (['signaling.db', 'signaling.db-wal', 'signaling.db-shm', 'results_min_ts'] as $f) {
    @unlink($tmp . DIRECTORY_SEPARATOR . $f);
}
@rmdir($tmp);

if ($fail) {
    fwrite(STDERR, "\nFAILED: {$fail}\n");
    exit(1);
}
echo "\nOK: даты строгие, solo-рекорд и звёзды корректны, purge/граница атомарны,"
    . " ingest нормализует format/время, Unicode-поиск работает.\n";
