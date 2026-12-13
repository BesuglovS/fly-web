<?php
declare(strict_types=1);

/**
 * POST /api/results/purge.php
 *
 * Обслуживание архива: удаляет результаты, полученные до смены физики.
 * Доступ только по sync-токену (как ingest), поэтому эндпоинт не публичный.
 *
 * Тело:
 *   {before: "2026-12-10T09:00:00+04:00", dry_run?: true}
 *
 * Удаляются события race_events (и их race_rows) с finished_at < before,
 * личные рекорды solo_records с best_at < before, затем Elo пересчитывается
 * заново по оставшимся событиям.
 */

require_once __DIR__ . '/../../lib/http.php';
require_once __DIR__ . '/../../lib/Db.php';
require_once __DIR__ . '/../../lib/rating.php';
require_once __DIR__ . '/../../lib/results.php';

flyMethod();
flyResultsRequireToken();

$body = flyBody();
$beforeRaw = trim((string) ($body['before'] ?? ''));
/* Принимаем только явную дату (с временем или без): strtotime('now') и
   strtotime('+1 hour') с confirm:"PURGE" вычищали весь архив по опечатке. */
$dateOk = $beforeRaw !== ''
    && preg_match(
        '/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})?)?$/',
        $beforeRaw
    );
$before = $dateOk ? strtotime($beforeRaw) : false;
if ($before === false || $before <= 0) {
    flyFail('before required (например 2026-12-10T09:00:00+04:00)', 400);
}
if ($before > time() + 300) {
    flyFail('before не может быть в будущем', 400);
}
$dryRun = !empty($body['dry_run']);
if (!$dryRun && (string) ($body['confirm'] ?? '') !== 'PURGE') {
    flyFail('Для удаления нужен confirm: "PURGE"', 400);
}

$db = FlyDb::getInstance();

$count = static function (PDO $db, string $sql, int $ts): int {
    $stmt = $db->prepare($sql);
    $stmt->execute([$ts]);
    return (int) $stmt->fetchColumn();
};

$events = $count($db, 'SELECT COUNT(*) FROM race_events WHERE finished_at < ?', $before);
$rows = $count(
    $db,
    'SELECT COUNT(*) FROM race_rows WHERE event_id IN
        (SELECT id FROM race_events WHERE finished_at < ?)',
    $before
);
$solo = $count($db, 'SELECT COUNT(*) FROM solo_records WHERE best_at < ?', $before);

$rangeStmt = $db->prepare(
    'SELECT MIN(finished_at) AS first_at, MAX(finished_at) AS last_at
     FROM race_events WHERE finished_at < ?'
);
$rangeStmt->execute([$before]);
$range = $rangeStmt->fetch() ?: ['first_at' => null, 'last_at' => null];

$byDay = [];
/* Разбивка по дням должна считаться по тому же часовому поясу, что и фильтры
   from/to (PHP), и только по удаляемым событиям: раньше SQL группировал по
   UTC весь архив, и оператор не видел, что именно попадёт под чистку. */
$dayStmt = $db->prepare(
    'SELECT finished_at FROM race_events WHERE finished_at < ? ORDER BY finished_at ASC'
);
$dayStmt->execute([$before]);
foreach ($dayStmt->fetchAll() as $row) {
    $day = date('Y-m-d', (int) $row['finished_at']);
    $byDay[$day] = ($byDay[$day] ?? 0) + 1;
}
ksort($byDay);

$result = [
    'ok' => true,
    'dry_run' => $dryRun,
    'before' => (int) $before,
    'before_iso' => gmdate('c', (int) $before),
    'min_finished_at' => flyResultsMinFinishedAt(),
    'events' => $events,
    'rows' => $rows,
    'solo' => $solo,
    'range' => [
        'first_at' => $range['first_at'] !== null ? (int) $range['first_at'] : null,
        'last_at' => $range['last_at'] !== null ? (int) $range['last_at'] : null,
    ],
    'by_day' => $byDay,
];

if (!$dryRun) {
    FlyDb::immediateTxn($db, function (PDO $db) use ($before, &$result): void {
        $delRows = $db->prepare(
            'DELETE FROM race_rows WHERE event_id IN
                (SELECT id FROM race_events WHERE finished_at < ?)'
        );
        $delRows->execute([$before]);
        $delEvents = $db->prepare('DELETE FROM race_events WHERE finished_at < ?');
        $delEvents->execute([$before]);
        $delSolo = $db->prepare('DELETE FROM solo_records WHERE best_at < ?');
        $delSolo->execute([$before]);
        flyRatingRebuild($db);
        $result['deleted_events'] = $delEvents->rowCount();
        $result['deleted_rows'] = $delRows->rowCount();
        $result['deleted_solo'] = $delSolo->rowCount();
    });
    /* Границу пишем только после успешного удаления и пересчёта Elo: если
       транзакция упала, ingest не должен отвергать ещё живые старые события.
       Файл пишем через .tmp + rename, а при неудаче — напрямую, с проверкой. */
    if ($before > flyResultsMinFinishedAt()) {
        $minFile = FlyDb::dataDir() . DIRECTORY_SEPARATOR . 'results_min_ts';
        $tmpFile = $minFile . '.tmp';
        $saved = @file_put_contents($tmpFile, (string) $before) !== false
            && @rename($tmpFile, $minFile);
        if (!$saved) {
            @unlink($tmpFile);
            $saved = @file_put_contents($minFile, (string) $before) !== false;
        }
        if (!$saved) {
            flyFail('Архив очищен, но границу (results_min_ts) сохранить не удалось', 500);
        }
    }
    $result['remaining_events'] = (int) $db->query('SELECT COUNT(*) FROM race_events')->fetchColumn();
    $result['remaining_rows'] = (int) $db->query('SELECT COUNT(*) FROM race_rows')->fetchColumn();
    $result['remaining_solo'] = (int) $db->query('SELECT COUNT(*) FROM solo_records')->fetchColumn();
    $result['ratings'] = (int) $db->query('SELECT COUNT(*) FROM ratings')->fetchColumn();
    $result['min_finished_at'] = flyResultsMinFinishedAt();
}

flyJson($result);
