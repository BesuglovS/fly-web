<?php
declare(strict_types=1);

/**
 * GET /api/results/replays_list.php
 * Список загруженных на сайт повторов (после входа через auth-web).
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
$limit = max(1, min(500, (int) ($_GET['limit'] ?? 200)));
flyJson(array_merge([
    'ok' => true,
    'source' => 'site',
    'updatedAt' => time(),
    'canManage' => flyIsAdmin($user),
    'recordings' => flyReplaysList($db, $limit),
], flyReplaysStatus($db)));
