<?php
declare(strict_types=1);

/**
 * Проверка рейтинга без веб-сервера:
 *
 *   php tools/test-rating.php
 *
 * Работает на временном каталоге (FLY_DATA_DIR), рабочую БД не трогает.
 * Проверяет:
 *   1) «среднее место» считается по финишам — сходы его не улучшают;
 *   2) инкрементальное обновление даёт ровно тот же результат, что полный
 *      пересчёт (рейтинги и rating_* в строках заездов);
 *   3) событие, пришедшее не по порядку, откатывается к полному пересчёту.
 */

$tmp = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'fly-rating-' . bin2hex(random_bytes(4));
putenv('FLY_DATA_DIR=' . $tmp);

require_once __DIR__ . '/../server/lib/Db.php';
require_once __DIR__ . '/../server/lib/rating.php';
require_once __DIR__ . '/../server/lib/results.php';

$fail = static function (string $msg): void {
    fwrite(STDERR, "FAIL: {$msg}\n");
    exit(1);
};

$db = FlyDb::getInstance();
$now = time();

$uid = ['A' => 101, 'B' => 102];

/** Вставить заезд; вернуть его id. */
function addEvent(PDO $db, string $key, int $ts, array $rows, array $uid): int
{
    $insEvent = $db->prepare(
        'INSERT INTO race_events (record_key, source, track, mode, format, rated, finished_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    );
    $insEvent->execute([$key, 'comp', 'utt1', 'angle', 'heats', 1, $ts, $ts]);
    $eventId = (int) $db->lastInsertId();
    $insRow = $db->prepare(
        'INSERT INTO race_rows (event_id, user_id, name, place, fin, time, prog, done, failed)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    );
    foreach ($rows as [$name, $place, $failed]) {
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
    return $eventId;
}

function ratingsSnapshot(PDO $db): array
{
    $out = [];
    $q = $db->query(
        'SELECT user_id, name, class_name, rating, races, wins, podiums, place_sum, finishes, last_event_at
           FROM ratings ORDER BY user_id'
    );
    foreach ($q as $r) {
        $out[(int) $r['user_id']] = [
            'name' => (string) $r['name'],
            'class_name' => (string) $r['class_name'],
            'rating' => (float) $r['rating'],
            'races' => (int) $r['races'],
            'wins' => (int) $r['wins'],
            'podiums' => (int) $r['podiums'],
            'place_sum' => (int) $r['place_sum'],
            'finishes' => (int) $r['finishes'],
            'last_event_at' => (int) $r['last_event_at'],
        ];
    }
    return $out;
}

function rowsSnapshot(PDO $db): array
{
    $out = [];
    $q = $db->query('SELECT id, rating_before, rating_after, rating_delta FROM race_rows ORDER BY id');
    foreach ($q as $r) {
        $out[(int) $r['id']] = [
            round((float) $r['rating_before'], 2),
            round((float) $r['rating_after'], 2),
            round((float) $r['rating_delta'], 2),
        ];
    }
    return $out;
}

/* --- события: A выигрывает первый заезд и сходит во втором, B — 2-й и 1-й. */
$e1 = addEvent($db, 'test:1', $now - 600, [['A', 1, 0], ['B', 2, 0]], $uid);
$e2 = addEvent($db, 'test:2', $now - 300, [['A', 0, 1], ['B', 1, 0]], $uid);

/* 1. Инкрементально (как в обычном приёме отчётов). */
flyRatingApplyNewEvents($db, [$e1, $e2]);
$incRatings = ratingsSnapshot($db);
$incRows = rowsSnapshot($db);

/* 2. Полный пересчёт — эталон. */
flyRatingRebuild($db);
$fullRatings = ratingsSnapshot($db);
$fullRows = rowsSnapshot($db);

if ($incRatings !== $fullRatings) {
    $fail("инкрементальный рейтинг != полный пересчёт:\n"
        . json_encode($incRatings, JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT) . "\n---\n"
        . json_encode($fullRatings, JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT));
}
if ($incRows !== $fullRows) {
    $fail("rating_* в race_rows не совпадают с полным пересчётом:\n"
        . json_encode($incRows, JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT) . "\n---\n"
        . json_encode($fullRows, JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT));
}

/* 3. Среднее место — по финишам (A: 1 финиш + 1 сход → 1.0, а не 0.5). */
if ($fullRatings[$uid['A']]['finishes'] !== 1 || $fullRatings[$uid['A']]['races'] !== 2) {
    $fail('/A ожидались 1 финиш и 2 гонки, получено '
        . $fullRatings[$uid['A']]['finishes'] . '/' . $fullRatings[$uid['A']]['races']);
}
if ($fullRatings[$uid['B']]['finishes'] !== 2) {
    $fail('B: ожидалось 2 финиша');
}
$board = [];
foreach (flyRatingLeaderboard($db, 10) as $row) {
    $board[$row['name']] = $row;
}
if ((float) $board['A']['avg_place'] !== 1.0 || (float) $board['B']['avg_place'] !== 1.5) {
    $fail('avg_place: A=' . $board['A']['avg_place'] . ' B=' . $board['B']['avg_place']
        . ', ожидалось 1.0 и 1.5');
}

/* 4. Событие «из прошлого» (архив релея догнал позже) — порядок Elo иной,
      поэтому должен сработать полный пересчёт, и результат совпадёт с эталоном. */
$e0 = addEvent($db, 'test:0', $now - 900, [['A', 2, 0], ['B', 1, 0]], $uid);
flyRatingApplyNewEvents($db, [$e0]);
$outOfOrder = ratingsSnapshot($db);
flyRatingRebuild($db);
$reference = ratingsSnapshot($db);
if ($outOfOrder !== $reference) {
    $fail('событие не по порядку не привело к корректному пересчёту');
}
if ($reference[$uid['A']]['races'] !== 3) {
    $fail('A: ожидалось 3 рейтинговых гонки, получено ' . $reference[$uid['A']]['races']);
}

/* 5. Актуальный класс из auth-web подменяет сохранённый в рейтинге;
      «Без класса» (нет в карте) очищает старый класс, гость не трогается;
      при недоступности портала (null) сохранённые классы остаются. */
$classRows = [
    ['user_id' => 101, 'class_name' => '', 'name' => 'A'],
    ['user_id' => 102, 'class_name' => '7 В', 'name' => 'B'],
    ['user_id' => 0, 'class_name' => 'гость', 'name' => 'Гость'],
];
$liveRows = flyResultsApplyClassMap($classRows, [101 => '6 Ж']);
if ($liveRows[0]['class_name'] !== '6 Ж'
    || $liveRows[1]['class_name'] !== ''
    || $liveRows[2]['class_name'] !== 'гость') {
    $fail('актуальные классы из auth-web применились неверно: '
        . json_encode($liveRows, JSON_UNESCAPED_UNICODE));
}
if (flyResultsApplyClassMap($classRows, null) !== $classRows) {
    $fail('при недоступности auth-web сохранённые классы не должны меняться');
}

/* Уборка временного каталога (закрыть PDO до удаления — Windows). */
$insEvent = $insRow = null;
$db = null;
FlyDb::close();
foreach (['signaling.db', 'signaling.db-wal', 'signaling.db-shm'] as $f) {
    @unlink($tmp . DIRECTORY_SEPARATOR . $f);
}
@rmdir($tmp);

echo "OK: Elo — инкремент совпадает с пересчётом, avg_place по финишам,"
    . " событие не по порядку пересчитывается полностью.\n";
