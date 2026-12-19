<?php
declare(strict_types=1);

/**
 * GET /api/results/replays_get.php?id=<id>
 * Телеметрия одной записи для 3D-повтора (после входа через auth-web).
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
flyRequireUser();
$id = strtolower(trim((string) ($_GET['id'] ?? '')));
$data = flyReplaysGet(FlyDb::getInstance(), $id);
if ($data === null) {
    flyFail('Replay not found', 404);
}
flyJson($data);
