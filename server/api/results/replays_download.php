<?php
declare(strict_types=1);

/**
 * GET /api/results/replays_download.php?id=<id>        — одна запись (.json.gz)
 * GET /api/results/replays_download.php?ids=a,b,c      — ZIP выбранных (админ)
 *
 * Скачивание ничего не удаляет: освобождение места — только ручным
 * удалением через replays_delete.php.
 */

require_once __DIR__ . '/../../lib/http.php';
require_once __DIR__ . '/../../lib/Db.php';
require_once __DIR__ . '/../../lib/replays.php';

if (($_SERVER['REQUEST_METHOD'] ?? '') === 'OPTIONS') {
    http_response_code(204);
    exit;
}
if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'GET') {
    flyFail('Method not allowed', 405);
}
$user = flyRequireUser();
$db = FlyDb::getInstance();

if (isset($_GET['ids'])) {
    if (!flyIsAdmin($user)) {
        flyFail('Архив доступен только администратору', 403);
    }
    $ids = array_filter(array_map('trim', explode(',', (string) $_GET['ids'])));
    $entries = flyReplaysZipPlan($db, $ids);
    if (!$entries) {
        flyFail('Replays not found', 404);
    }
    $stamp = date('Ymd-His');
    header('Content-Type: application/zip');
    header('Content-Disposition: attachment; filename="fly-replays-' . $stamp . '.zip"');
    header('Cache-Control: no-store');
    header('X-Content-Type-Options: nosniff');
    header('X-Frame-Options: DENY');
    flyReplaysZipStream($entries);
    exit;
}

$id = strtolower(trim((string) ($_GET['id'] ?? '')));
$row = flyReplaysRow($db, $id);
if (!$row) {
    flyFail('Replay not found', 404);
}
$file = flyReplaysFilePath($id);
if (!is_file($file)) {
    flyFail('Replay file missing', 404);
}
header('Content-Type: application/gzip');
header('Content-Disposition: attachment; filename="fly-replay-' . $id . '.json.gz"');
header('Content-Length: ' . filesize($file));
header('Cache-Control: no-store');
header('X-Content-Type-Options: nosniff');
header('X-Frame-Options: DENY');
readfile($file);
exit;
