<?php
declare(strict_types=1);

/**
 * POST /api/results/solo.php
 *
 * Личный рекорд одиночного прохождения трассы. Отправитель — авторизованный
 * ученик. Сервер хранит только лучшее время на трассу/режим (и число попыток),
 * поэтому повторные заезды не засоряют доску рекордов.
 *
 * Тело: {track, mode, model?, time, stars?}
 */

require_once __DIR__ . '/../../lib/http.php';
require_once __DIR__ . '/../../lib/Db.php';
require_once __DIR__ . '/../../lib/results.php';

flyMethod();
$user = flyRequireUser();
$body = flyBody();
$userId = (int) $user['id'];
$now = time();

$track = flySanitizeRace((string) ($body['track'] ?? ''));
if ($track === '') {
    flyFail('Неизвестная трасса', 400);
}
$mode = ((string) ($body['mode'] ?? 'angle')) === 'acro' ? 'acro' : 'angle';
$model = flySanitizeDrone((string) ($body['model'] ?? ''));
$time = flyResultsFloat($body['time'] ?? null, null);
if ($time === null || $time < flyRaceMinTime($track) || $time > flyRaceMaxTime($track)) {
    flyFail('Некорректное время', 400);
}
/* Звёзды — по времени и нормативам трассы; присланные клиентом игнорируем. */
$stars = flyRaceStarsForTime($track, $time);

$db = FlyDb::getInstance();
flyRateLimit($db, $userId);

$name = flyName($user);
$classNames = flyResultsClassNames([$userId]);
$className = $classNames[$userId] ?? '';

$record = flyResultsSoloUpsert(
    $db,
    $userId,
    $name,
    $className,
    $track,
    $mode,
    round($time, 3),
    $stars,
    $now,
    $model
);

flyJson([
    'ok' => true,
    'track' => $track,
    'mode' => $mode,
    'model' => $model,
    'record' => $record,
]);
