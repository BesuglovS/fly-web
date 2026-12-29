<?php
declare(strict_types=1);

/**
 * GET /api/results/pilot_admin.php
 *
 * «Лётные книжки» участников для администратора auth-web.
 *  - без параметров: список участников (auth-web + те, у кого есть данные
 *    пилота/архива) с краткой сводкой; фильтры class, q, sort, page, per;
 *  - ?id=<user_id>: полная книжка участника (ранг, 30 дней опыта, статистика,
 *    достижения) — тот же канонический снимок, что видит сам участник.
 *
 * Доступ только администратору auth-web.
 */

require_once __DIR__ . '/../../lib/http.php';
require_once __DIR__ . '/../../lib/Db.php';
require_once __DIR__ . '/../../lib/results.php';
require_once __DIR__ . '/../../lib/pilot.php';

if (($_SERVER['REQUEST_METHOD'] ?? '') === 'OPTIONS') {
    http_response_code(204);
    exit;
}
if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'GET') {
    flyFail('Method not allowed', 405);
}
$user = flyRequireUser();
if (!flyIsAdmin($user)) {
    flyFail('Лётные книжки доступны только администратору', 403);
}
$db = FlyDb::getInstance();
flyRateLimit($db, (int) $user['id']);

$force = flyResultsForceClassRefreshAllowed($db, 30);
$directory = flyPilotAdminDirectory($db, null, null, $force);
$now = time();

$id = (int) ($_GET['id'] ?? $_GET['user'] ?? 0);
if ($id > 0) {
    $view = flyPilotAdminBuildView($db, $directory, $id, $now);
    if ($view === null) {
        flyFail('Участник не найден', 404);
    }
    flyJson(array_merge([
        'ok' => true,
        'updatedAt' => $now,
        'authOk' => $directory['authOk'],
    ], $view));
}

$filters = [
    'class' => (string) ($_GET['class'] ?? ''),
    'q' => (string) ($_GET['q'] ?? ''),
    'sort' => (string) ($_GET['sort'] ?? 'class'),
    'page' => (int) ($_GET['page'] ?? 1),
    'per' => (int) ($_GET['per'] ?? 25),
];
flyJson(array_merge([
    'ok' => true,
    'updatedAt' => $now,
    'authOk' => $directory['authOk'],
], flyPilotAdminBuildList($db, $directory, $filters, $now)));
