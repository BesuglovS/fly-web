<?php
declare(strict_types=1);

/**
 * POST /api/results/dedupe.php
 *
 * Обслуживание старого архива: до транзакционного report.php одна рейтинговая
 * сетевая комната могла записать несколько событий. Оставляем самое раннее,
 * остальные удаляем и пересчитываем Elo. Только по sync-токену.
 *
 * Тело: {dry_run?: true, confirm?: "DEDUPE"}
 */

require_once __DIR__ . '/../../lib/http.php';
require_once __DIR__ . '/../../lib/Db.php';
require_once __DIR__ . '/../../lib/rating.php';
require_once __DIR__ . '/../../lib/results.php';
require_once __DIR__ . '/../../lib/maintenance.php';

flyMethod();
flyResultsRequireToken();

$body = flyBody();
$dryRun = !empty($body['dry_run']);
if (!$dryRun && (string) ($body['confirm'] ?? '') !== 'DEDUPE') {
    flyFail('Для удаления дублей нужен confirm: "DEDUPE"', 400);
}

$db = FlyDb::getInstance();
flyJson(flyResultsDedupeRatedRooms($db, $dryRun));
