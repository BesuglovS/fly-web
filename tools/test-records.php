<?php
declare(strict_types=1);

/**
 * Проверки доски рекордов без веб-сервера:
 *
 *   php tools/test-records.php
 *
 * Временная БД (FLY_DATA_DIR). Проверяет слияние одиночных и соревновательных
 * результатов, приоритет рейтинга при равном времени, попытки, DNF, фильтры
 * и группировку по трассе/режиму.
 */

$tmp = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'fly-records-' . bin2hex(random_bytes(4));
putenv('FLY_DATA_DIR=' . $tmp);

require_once __DIR__ . '/../server/lib/http.php';
require_once __DIR__ . '/../server/lib/results.php';

$db = FlyDb::getInstance();
$now = time();

/* --- одиночные рекорды --- */
$solo = $db->prepare(
    'INSERT INTO solo_records (user_id, name, name_norm, class_name, track, mode, time, stars, attempts, best_at, last_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
);
$solo->execute([1, 'A', flyResultsNameNorm('A'), '7 В', 'utt1', 'angle', 40.0, 3, 3, $now - 3000, $now - 3000]);
$solo->execute([2, 'B', flyResultsNameNorm('B'), '', 'utt1', 'angle', 45.0, 2, 1, $now - 3000, $now - 3000]);
$solo->execute([1, 'A', flyResultsNameNorm('A'), '7 В', 'utt1', 'acro', 30.0, 3, 1, $now - 3000, $now - 3000]);

/* --- события --- */
$insEvent = $db->prepare(
    'INSERT INTO race_events (record_key, source, title, class_name, track, mode, format, rated, finished_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
);
$insRow = $db->prepare(
    'INSERT INTO race_rows (event_id, user_id, name, name_norm, class_name, place, fin, time, prog, done, failed)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
);
$event = static function (string $key, string $class, string $track, string $mode, int $rated, int $ts) use ($db, $insEvent): int {
    $insEvent->execute([$key, 'comp', 'Заезд', $class, $track, $mode, 'heats', $rated, $ts, $ts]);
    return (int) $db->lastInsertId();
};
$row = static function (int $eventId, int $uid, string $name, ?float $fin, int $done, int $failed, int $place) use ($insRow): void {
    $insRow->execute([$eventId, $uid, $name, flyResultsNameNorm($name), '', $place, $fin, $fin ?? 0, $done ? 100 : 0, $done, $failed]);
};

$ratedAngle = $event('rated-angle', '8 А', 'utt1', 'angle', 1, $now - 1000);
$row($ratedAngle, 1, 'A', 38.0, 1, 0, 1);
$row($ratedAngle, 2, 'B', 50.0, 1, 0, 2);
$row($ratedAngle, 3, 'C', 60.0, 1, 0, 3);

$trainAngle = $event('train-angle', '8 А', 'utt1', 'angle', 0, $now - 2000);
$row($trainAngle, 1, 'A', 39.0, 1, 0, 1);
$row($trainAngle, 2, 'B', 46.0, 1, 0, 2);

$ratedAcro = $event('rated-acro', '8 А', 'utt1', 'acro', 1, $now - 500);
$row($ratedAcro, 2, 'B', 35.0, 1, 0, 1);

$anon1 = $event('anon-1', '8 А', 'utt1', 'angle', 1, $now - 800);
$row($anon1, 0, 'Иван', 44.0, 1, 0, 1);
$anon2 = $event('anon-2', '8 А', 'utt1', 'angle', 1, $now - 700);
$row($anon2, 0, 'иван', 43.0, 1, 0, 1);

$fail = 0;
$check = static function (string $name, $got, $want) use (&$fail): void {
    if ($got !== $want) {
        $fail++;
        fwrite(STDERR, "FAIL {$name}: got " . var_export($got, true) . ', want ' . var_export($want, true) . "\n");
    } else {
        echo "ok {$name}\n";
    }
};
$group = static function (array $res, string $track, string $mode): ?array {
    foreach ($res['groups'] as $g) {
        if ($g['track'] === $track && $g['mode'] === $mode) return $g;
    }
    return null;
};

$all = flyResultsRecords($db, ['per' => 10]);
$angle = $group($all, 'utt1', 'angle');
$acro = $group($all, 'utt1', 'acro');
$check('angle group exists', $angle !== null, true);
$check('angle rows', count($angle['rows']), 4);
$check('angle times order', array_map(static fn(array $r): float => (float) $r['time'], $angle['rows']), [38.0, 43.0, 45.0, 60.0]);
$byName = [];
foreach ($angle['rows'] as $r) {
    $byName[(string) $r['name']] = $r;
}
$check('A best is rated 38', (float) $byName['A']['time'], 38.0);
$check('A kind is rated', (string) $byName['A']['kind'], 'rated');
$check('A attempts = solo 3 + comp 2', (int) $byName['A']['attempts'], 5);
$check('B best is solo 45', (float) $byName['B']['time'], 45.0);
$check('B kind is solo', (string) $byName['B']['kind'], 'solo');
$check('B attempts = solo 1 + comp 2', (int) $byName['B']['attempts'], 3);
$check('C is rated 60', (float) $byName['C']['time'], 60.0);
$check('anonymous merged by name', isset($byName['иван']), true);
$check('anonymous best 43', (float) $byName['иван']['time'], 43.0);
$check('anonymous attempts 2', (int) $byName['иван']['attempts'], 2);
$check('acro group exists', $acro !== null, true);
$check('acro rows', count($acro['rows']), 2);
$check('acro A 30, B 35', array_map(static fn(array $r): float => (float) $r['time'], $acro['rows']), [30.0, 35.0]);
$check('total entries', (int) $all['total'], 6);
$check('summary runs', (int) $all['summary']['runs'], 13);
$check('summary solo', (int) $all['summary']['solo'], 5);
$check('summary training', (int) $all['summary']['training'], 2);
$check('summary rated', (int) $all['summary']['rated'], 6);
$check('class facet has 7 В', in_array('7 В', $all['facets']['classes'], true), true);

$training = flyResultsRecords($db, ['per' => 10, 'kind' => 'training']);
$tAngle = $group($training, 'utt1', 'angle');
$check('training only angle', count($training['groups']), 1);
$check('training angle rows', count($tAngle['rows']), 2);
$check('training A 39', (float) $tAngle['rows'][0]['time'], 39.0);
$check('training summary runs', (int) $training['summary']['runs'], 2);
$check('training summary solo', (int) $training['summary']['solo'], 0);

$soloOnly = flyResultsRecords($db, ['per' => 10, 'kind' => 'solo']);
$check('solo only total', (int) $soloOnly['total'], 3);
$check('solo only summary', (int) $soloOnly['summary']['solo'], 5);

$acroOnly = flyResultsRecords($db, ['per' => 10, 'mode' => 'acro']);
$check('acro filter groups', count($acroOnly['groups']), 1);
$check('acro filter total', (int) $acroOnly['total'], 2);

$compOnly = flyResultsRecords($db, ['per' => 10, 'kind' => 'comp']);
$check('comp only total', (int) $compOnly['total'], 5);
$check('comp only runs', (int) $compOnly['summary']['runs'], 8);
$check('comp only solo', (int) $compOnly['summary']['solo'], 0);

$ratedOnly = flyResultsRecords($db, ['per' => 10, 'kind' => 'rated']);
$check('rated only total', (int) $ratedOnly['total'], 5);
$check('rated only rated', (int) $ratedOnly['summary']['rated'], 6);
$check('rated only training', (int) $ratedOnly['summary']['training'], 0);

$noneClass = flyResultsRecords($db, ['per' => 10, 'class' => '__none__']);
$check('class __none__ total', (int) $noneClass['total'], 1);
$check('class __none__ time', (float) $noneClass['groups'][0]['rows'][0]['time'], 45.0);

$classFiltered = flyResultsRecords($db, ['per' => 10, 'class' => '7 В']);
$check('class filter total', (int) $classFiltered['total'], 2);
$check('class filter groups', count($classFiltered['groups']), 2);

$q = flyResultsRecords($db, ['per' => 10, 'q' => 'ван']);
$check('q filter total', (int) $q['total'], 1);
$check('q filter time', (float) $q['groups'][0]['rows'][0]['time'], 43.0);
/* Unicode case-fold: SQLite LIKE не приводит регистр кириллицы, поэтому
   поиск идёт по name_norm (BE-08). */
$qUpper = flyResultsRecords($db, ['per' => 10, 'q' => 'ИВАН']);
$check('q filter uppercase total', (int) $qUpper['total'], 1);
$check('q filter uppercase time', (float) $qUpper['groups'][0]['rows'][0]['time'], 43.0);
$qMixed = flyResultsRecords($db, ['per' => 10, 'q' => 'ИвАн']);
$check('q filter mixed case total', (int) $qMixed['total'], 1);

$paged = flyResultsRecords($db, ['per' => 2, 'track' => 'utt1', 'mode' => 'angle']);
$check('per slice rows', count($paged['groups'][0]['rows']), 2);
$check('per total remains', (int) $paged['groups'][0]['total'], 4);

/* ── 5. Модель и все параметры сборки БПЛА: запись и фильтр ─────────── */
/* После основных проверок добавляем результаты с моделью racing/hexa:
   отдельные ключи solo_records по полной сборке не затирают старые
   записи без модели/оборудования. */
$check('solo model racing saved', (float) flyResultsSoloUpsert(
    $db, 1, 'A', '7 В', 'utt1', 'angle', 36.0, 3, $now, 'racing', '2807', '5', '6s'
)['best'], 36.0);
flyResultsSoloUpsert(
    $db, 1, 'A', '7 В', 'utt1', 'angle', 37.0, 2, $now, 'racing', '2306', '3', '4s'
);
$soloModels = $db->query(
    "SELECT model, time FROM solo_records WHERE user_id = 1 AND track = 'utt1' AND mode = 'angle' ORDER BY model, time"
)->fetchAll();
$check('solo model rows are separate', array_map(static fn(array $r): string => (string) $r['model'], $soloModels), ['', 'racing', 'racing']);
$check('solo full build rows are separate', (int) $db->query(
    "SELECT COUNT(*) FROM solo_records WHERE user_id = 1 AND model = 'racing'"
)->fetchColumn(), 2);
$racing = flyResultsRecords($db, ['per' => 10, 'model' => 'racing']);
$check('records model filter racing groups', count($racing['groups']), 1);
$check('records model filter racing Rows', array_map(
    static fn(array $r): string => (string) $r['name'] . ':' . (string) $r['model'] . ':' . (string) $r['motor'] . '/' . (string) $r['prop'] . '/' . (string) $r['battery'],
    $racing['groups'][0]['rows']
), ['A:racing:2807/5/6s']);
$check('records model filter racing time', (float) $racing['groups'][0]['rows'][0]['time'], 36.0);
$noModel = flyResultsRecords($db, ['per' => 10, 'model' => '__none__']);
$check('records model filter __none__ count', (int) $noModel['total'], 6);
$noModelBad = 0;
foreach ($noModel['groups'] as $g) {
    foreach ($g['rows'] as $r) {
        if ((string) ($r['model'] ?? '') !== '') $noModelBad++;
    }
}
$check('records model filter __none__ rows blank', $noModelBad, 0);
$insM = $db->prepare(
    'INSERT INTO race_events (record_key, source, title, class_name, track, mode, model, motor, prop, battery, format, rated, finished_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
);
$insMRow = $db->prepare(
    'INSERT INTO race_rows (event_id, user_id, name, name_norm, class_name, model, motor, prop, battery, place, fin, time, prog, done, failed)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
);
$insM->execute(['model-comp', 'comp', 'Модель', '', 'utt1', 'angle', 'hexa', '2807', '5', '6s', 'heats', 0, $now - 50, $now - 50]);
$mEvent = (int) $db->lastInsertId();
$insMRow->execute([$mEvent, 10, 'E', flyResultsNameNorm('E'), '', 'hexa', '2807', '5', '6s', 1, 30.0, 30.0, 100, 1, 0]);
$insMRow->execute([$mEvent, 11, 'F', flyResultsNameNorm('F'), '', '', '', '', '', 2, 32.0, 32.0, 100, 1, 0]);
$hexa = flyResultsRecords($db, ['per' => 10, 'model' => 'hexa', 'kind' => 'comp']);
$check('records comp model hexa found', (int) $hexa['total'], 2);
$check('records comp model hexa first', (float) $hexa['groups'][0]['rows'][0]['time'], 30.0);
$check('records comp model inherits event', (string) $hexa['groups'][0]['rows'][1]['model'], 'hexa');
$check('records comp build inherits event', implode('/', [
    (string) $hexa['groups'][0]['rows'][1]['motor'],
    (string) $hexa['groups'][0]['rows'][1]['prop'],
    (string) $hexa['groups'][0]['rows'][1]['battery'],
]), '2807/5/6s');
$check('admin model filter', (int) flyResultsAdminQuery($db, ['model' => 'hexa'])['total'], 1);
$check('admin model filter rows', count(flyResultsAdminQuery($db, ['model' => 'hexa'])['events'][0]['rows']), 2);
$adminBuild = flyResultsAdminQuery($db, ['model' => 'hexa'])['events'][0];
$check('admin event build fields', $adminBuild['model'] . '/' . $adminBuild['motor'] . '/' . $adminBuild['prop'] . '/' . $adminBuild['battery'], 'hexa/2807/5/6s');

/* --- ссылки на 3D-повторы в истории и рекордах --- */
$linkEvent = $event('comp:777:9', '9 A', 'utt2', 'angle', 1, $now - 100);
$row($linkEvent, 20, 'Linker', 34.0, 1, 0, 1);
$row($linkEvent, 21, 'Other', 40.0, 1, 0, 2);
$db->prepare(
    'INSERT INTO replays (id, kind, title, started_at, meta_json) VALUES (?, ?, ?, ?, ?)'
)->execute([
    'r-link-0001', 'comp', 'Link replay', $now,
    json_encode(['id' => 'r-link-0001', 'compId' => '777', 'heatId' => 9], JSON_UNESCAPED_UNICODE),
]);
/* Индекс ключей заезда ведёт flyReplaysUpload; здесь вставляем напрямую. */
$db->prepare(
    'INSERT OR IGNORE INTO replay_event_keys (replay_id, event_key) VALUES (?, ?)'
)->execute(['r-link-0001', 'comp:777:9']);
$histLink = 0;
foreach (flyResultsHistory($db, 100) as $he) {
    if ($he['key'] === 'comp:777:9') {
        $histLink = $he['replayId'];
    }
}
$check('history replayId', $histLink, 'r-link-0001');
$adminLink = '';
foreach (flyResultsAdminQuery($db, ['track' => 'utt2', 'page' => 1, 'per' => 25])['events'] as $ae) {
    if ($ae['key'] === 'comp:777:9') {
        $adminLink = $ae['replayId'];
    }
}
$check('admin history replayId', $adminLink, 'r-link-0001');
$linkBoard = flyResultsRecords($db, ['kind' => 'comp', 'track' => 'utt2', 'mode' => 'angle', 'per' => 10]);
$linkRow = null;
foreach ($linkBoard['groups'] as $g) {
    if ($g['track'] === 'utt2' && $g['mode'] === 'angle') {
        foreach ($g['rows'] as $rr) {
            if ($rr['name'] === 'Linker') {
                $linkRow = $rr;
            }
        }
    }
}
$check('records replayId', $linkRow ? $linkRow['replayId'] : '', 'r-link-0001');
$soloBoard = flyResultsRecords($db, ['kind' => 'solo', 'track' => 'utt1', 'per' => 10]);
$soloReplay = $soloBoard['groups'][0]['rows'][0]['replayId'] ?? 'x';
$check('solo records have no replay', $soloReplay, '');
/* Одиночный рекорд быстрее соревновательного: строка остаётся solo и не
   должна получать replayId проигравшего соревновательного заезда. */
$db->prepare(
    'INSERT INTO solo_records (user_id, name, name_norm, class_name, track, mode, time, stars, attempts, best_at, last_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
)->execute([20, 'Linker', flyResultsNameNorm('Linker'), '', 'utt2', 'angle', 33.0, 3, 1, $now - 50, $now - 50]);
$mixedBoard = flyResultsRecords($db, ['track' => 'utt2', 'mode' => 'angle', 'per' => 10]);
$mixedRow = null;
foreach ($mixedBoard['groups'] as $g) {
    if ($g['track'] === 'utt2' && $g['mode'] === 'angle') {
        foreach ($g['rows'] as $rr) {
            if ($rr['name'] === 'Linker') {
                $mixedRow = $rr;
            }
        }
    }
}
$check('faster solo wins record', $mixedRow ? (string) $mixedRow['kind'] : '', 'solo');
$check('faster solo time', $mixedRow ? (float) $mixedRow['time'] : 0.0, 33.0);
$check('faster solo does not borrow comp replay', $mixedRow ? $mixedRow['replayId'] : 'x', '');
$lbLinked = flyResultsAttachLastReplays($db, [['user_id' => 20, 'name' => 'Linker']]);
$check('rating lastReplayId', $lbLinked[0]['lastReplayId'], 'r-link-0001');

/* Уборка временного каталога (закрыть PDO до удаления — Windows). */
$row = null;
$event = null;
$solo = $insEvent = $insRow = $insM = $insMRow = null;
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
echo "\nOK: доска рекордов (слияние solo/comp, попытки, фильтры, модель и параметры БПЛА) работает.\n";
