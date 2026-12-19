<?php
declare(strict_types=1);

/**
 * POST /api/results/replays_delete.php
 * Ручное удаление выбранных повторов с сайта (только администратор
 * auth-web). Тело: {ids: ["...", ...]}.
 */

require_once __DIR__ . '/../../lib/http.php';
require_once __DIR__ . '/../../lib/Db.php';
require_once __DIR__ . '/../../lib/replays.php';

flyMethod();
$user = flyRequireUser();
if (!flyIsAdmin($user)) {
    flyFail('Удаление повторов доступно только администратору', 403);
}
$body = flyBody();
$ids = $body['ids'] ?? null;
if (!is_array($ids) || !$ids) {
    flyFail('ids required', 400);
}
if (count($ids) > 200) {
    flyFail('Слишком много записей за один раз', 413);
}
$db = FlyDb::getInstance();
try {
    flyJson(flyReplaysDelete($db, $ids));
} catch (FlyHttpError $e) {
    flyJson(['ok' => false, 'error' => $e->getMessage()], $e->statusCode());
} catch (Throwable $e) {
    flyJson(['ok' => false, 'error' => 'delete failed'], 500);
}
