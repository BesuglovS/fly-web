<?php
declare(strict_types=1);

/**
 * POST /api/results/report.php
 *
 * Итоги сетевой гонки с сайта. Отправляет только хост комнаты; сервер
 * проверяет комнату, состав на старте и сам пересчитывает места.
 * Для рейтинговой комнаты (params.rated, включает только админ) обновляет Elo;
 * для тренировочной сохраняет только историю.
 *
 * Турнир на сайте (params.tournament): тело содержит {tournamentRound}; сервер
 * проверяет, что это текущий racing-заезд, пишет событие source:'comp' /
 * format:'points', начисляет очки по местам и обновляет params.tournamentState.
 * Турниры тренировочные (rated=0), поэтому Elo не меняют.
 *
 * Все авторитетные проверки и отметки — в одной транзакции, см. lib/report.php.
 */

require_once __DIR__ . '/../../lib/http.php';
require_once __DIR__ . '/../../lib/Db.php';
require_once __DIR__ . '/../../lib/rating.php';
require_once __DIR__ . '/../../lib/results.php';
require_once __DIR__ . '/../../lib/report.php';

flyMethod();
$user = flyRequireUser();
$body = flyBody();
$userId = (int) $user['id'];
$db = FlyDb::getInstance();

flyRateLimit($db, $userId);

try {
    $response = flyReportSubmit($db, $userId, $body);
} catch (FlyHttpError $e) {
    flyFail($e->getMessage(), $e->statusCode());
} catch (Throwable $e) {
    error_log('report.php: ' . $e->getMessage());
    flyFail('Не удалось сохранить результат', 500);
}

flyJson($response);
