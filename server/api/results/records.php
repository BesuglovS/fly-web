<?php
declare(strict_types=1);

/**
 * GET /api/results/records.php
 *
 * Доска рекордов трасс: личные результаты одиночных полётов и результаты
 * соревнований (тренировочных и рейтинговых). Доступна после входа через
 * auth-web — как и рейтинг гонщиков.
 */

require_once __DIR__ . '/../../lib/http.php';
require_once __DIR__ . '/../../lib/Db.php';
require_once __DIR__ . '/../../lib/results.php';

if (($_SERVER['REQUEST_METHOD'] ?? '') === 'OPTIONS') {
    http_response_code(204);
    exit;
}
if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'GET') {
    flyFail('Method not allowed', 405);
}

$user = flyRequireUser();
$db = FlyDb::getInstance();
/* Доска рекордов читает весь архив — без лимита её можно дёргать в цикле. */
flyRateLimit($db, (int) $user['id']);
$filters = [
    'kind' => (string) ($_GET['kind'] ?? ''),
    'track' => (string) ($_GET['track'] ?? ''),
    'mode' => (string) ($_GET['mode'] ?? ''),
    'model' => (string) ($_GET['model'] ?? ''),
    'class' => (string) ($_GET['class'] ?? ''),
    'q' => (string) ($_GET['q'] ?? ''),
    'from' => (string) ($_GET['from'] ?? ''),
    'to' => (string) ($_GET['to'] ?? ''),
    'per' => (int) ($_GET['per'] ?? 10),
];

flyJson(array_merge([
    'ok' => true,
    'updatedAt' => time(),
    'me' => [
        'user_id' => (int) $user['id'],
        'name' => flyName($user),
    ],
], flyResultsRecords($db, $filters)));
