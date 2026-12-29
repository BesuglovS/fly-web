<?php
declare(strict_types=1);

/**
 * POST /api/results/progress.php
 *
 * Опыт пилота, ранг за 30 дней и достижения. Только авторизованный ученик.
 * Тело: {action?: "state"|"sync", events?: [...], achievements?: {id: {at}}, stats?: {...}}
 *  - state — канонический снимок (ранг на сегодня, дневные корзины, достижения);
 *  - sync  — принять очередь событий/достижений (идемпотентно), смержить
 *            статистику для «Лётной книжки» администратора и вернуть снимок.
 */

require_once __DIR__ . '/../../lib/http.php';
require_once __DIR__ . '/../../lib/Db.php';
require_once __DIR__ . '/../../lib/results.php';
require_once __DIR__ . '/../../lib/pilot.php';

flyMethod();
$user = flyRequireUser();
$body = flyBody();
$userId = (int) $user['id'];
$db = FlyDb::getInstance();
flyRateLimit($db, $userId);

$action = (string) ($body['action'] ?? 'state');
try {
    $sync = null;
    if ($action === 'sync') {
        $state = flyPilotSync($db, $userId, $body);
        $sync = is_array($state['sync'] ?? null) ? $state['sync'] : null;
        unset($state['sync']);
    } else {
        $state = flyPilotState($db, $userId);
    }
} catch (Throwable $e) {
    error_log('progress.php: ' . $e->getMessage());
    flyFail('Не удалось обновить профиль пилота', 500);
}

$out = ['ok' => true, 'state' => $state];
if ($sync !== null) {
    $out['sync'] = $sync;
}
flyJson($out);
