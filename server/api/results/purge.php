<?php
declare(strict_types=1);

/**
 * POST /api/results/purge.php
 *
 * Обслуживание архива: удаляет результаты, полученные до смены физики.
 * Доступ только по sync-токену (как ingest), поэтому эндпоинт не публичный.
 *
 * Тело:
 *   {before: "2026-12-10T09:00:00+04:00", dry_run?: true, confirm?: "PURGE"}
 *
 * Удаляются события race_events (и их race_rows) с finished_at < before,
 * личные рекорды solo_records с best_at < before, Elo пересчитывается заново,
 * а нижняя граница ingest (settings.results_min_ts) обновляется в ТОЙ ЖЕ
 * транзакции (BE-02).
 */

require_once __DIR__ . '/../../lib/http.php';
require_once __DIR__ . '/../../lib/Db.php';
require_once __DIR__ . '/../../lib/rating.php';
require_once __DIR__ . '/../../lib/results.php';
require_once __DIR__ . '/../../lib/maintenance.php';

flyMethod();
flyResultsRequireToken();

$body = flyBody();
$beforeRaw = trim((string) ($body['before'] ?? ''));
/* Строгая календарная дата: форма + checkdate + диапазоны времени.
   strtotime('2026-02-31') молча давал март, и удалялись лишние дни (BE-07). */
$before = flyResultsParseTimestamp($beforeRaw);
if ($before === null || $before <= 0) {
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

try {
    flyJson(flyResultsPurgeArchive($db, $before, $dryRun));
} catch (InvalidArgumentException $e) {
    flyFail($e->getMessage(), 400);
}
