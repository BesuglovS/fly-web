<?php
declare(strict_types=1);

/**
 * GET /api/results/replays_status.php
 * Занятое место под повторы на сайте (для релея — по sync-токену).
 */

require_once __DIR__ . '/../../lib/http.php';
require_once __DIR__ . '/../../lib/Db.php';
require_once __DIR__ . '/../../lib/results.php';
require_once __DIR__ . '/../../lib/replays.php';

if (($_SERVER['REQUEST_METHOD'] ?? '') === 'OPTIONS') {
    http_response_code(204);
    exit;
}
if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'GET') {
    flyFail('Method not allowed', 405);
}
flyResultsRequireToken();
flyJson(array_merge(['ok' => true], flyReplaysStatus(FlyDb::getInstance())));
