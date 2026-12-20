<?php
declare(strict_types=1);

/**
 * GET /api/results/leaderboard.php
 * Рейтинг Elo. Доступен только после входа через auth-web.
 */

require_once __DIR__ . '/../../lib/http.php';
require_once __DIR__ . '/../../lib/Db.php';
require_once __DIR__ . '/../../lib/rating.php';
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
/* Чтение тоже ограничиваем: за тяжёлыми выборками приходят не только
   страницы (иначе цикл GET'ов грузит SQLite). */
flyRateLimit($db, (int) $user['id']);
$limit = (int) ($_GET['limit'] ?? 50);

$leaderboard = flyRatingLeaderboard($db, $limit);
$me = flyRatingForUser($db, (int) $user['id']);
/* Класс в рейтинге — актуальный из auth-web, а не застывший в архиве на
   момент заезда; при недоступности портала остаются сохранённые значения.
   Справочники обновляем принудительно, чтобы перевод в другой класс был
   виден сразу, не дожидаясь истечения кэша сессии. Заодно обновляем «себя»
   в том же запросе к порталу. */
$rows = $leaderboard;
if ($me !== null) {
    $rows[] = $me;
}
if ($rows) {
    $lbCount = count($leaderboard);
    /* Форс-обновление справочников не чаще раза в 30 с: остальные запросы
       довольствуются 5-минутным кэшем сессии портала (NEW-01). */
    $rows = flyResultsApplyLiveClasses($rows, flyResultsForceClassRefreshAllowed($db, 30));
    $leaderboard = array_slice($rows, 0, $lbCount);
    if ($me !== null) {
        $me = $rows[$lbCount];
    }
}
/* Ссылка на повтор последнего рейтингового заезда с этим участником. */
$withReplays = $leaderboard;
if ($me !== null) {
    $withReplays[] = $me;
}
if ($withReplays) {
    $withReplays = flyResultsAttachLastReplays($db, $withReplays);
    $lbCount = count($leaderboard);
    $leaderboard = array_slice($withReplays, 0, $lbCount);
    if ($me !== null) {
        $me = $withReplays[$lbCount];
    }
}

flyJson([
    'ok' => true,
    'updatedAt' => time(),
    'leaderboard' => $leaderboard,
    'me' => $me,
    'isAdmin' => flyIsAdmin($user),
    'provisionalRaces' => FLY_RATING_PROV_RACES,
]);

