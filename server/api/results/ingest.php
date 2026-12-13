<?php
declare(strict_types=1);

/**
 * POST /api/results/ingest.php
 *
 * Пакетная синхронизация архива с LAN-релея. Авторизация — общий токен
 * (data/results_token или FLY_RESULTS_TOKEN), не пользовательская кука.
 * Идемпотентность по record_key; Elo обновляется инкрементально (полный
 * пересчёт — только если события пришли не по порядку).
 */

require_once __DIR__ . '/../../lib/http.php';
require_once __DIR__ . '/../../lib/Db.php';
require_once __DIR__ . '/../../lib/rating.php';
require_once __DIR__ . '/../../lib/results.php';

flyMethod();
flyResultsRequireToken();

$len = (int) ($_SERVER['CONTENT_LENGTH'] ?? 0);
if ($len > 2 * 1024 * 1024) {
    flyFail('Payload too large', 413);
}
$body = flyBody();
$events = $body['events'] ?? null;
if (!is_array($events) || !$events) {
    flyFail('events required', 400);
}
if (count($events) > 100) {
    flyFail('Too many events', 413);
}

$db = FlyDb::getInstance();
$accepted = [];
$acceptedIds = [];
$duplicates = [];
$errors = [];

FlyDb::immediateTxn($db, function (PDO $db) use ($events, &$accepted, &$acceptedIds, &$duplicates, &$errors): void {
    /* Граница читается из settings той же БД и тем же соединением: purge
       обновил её в своей транзакции, поэтому удалённое не вернётся (BE-02). */
    $minTs = flyResultsMinFinishedAt($db);
    foreach ($events as $raw) {
        if (!is_array($raw)) {
            continue;
        }
        $key = flyResultsSanitizeKey((string) ($raw['key'] ?? ''));
        $norm = flyResultsNormalizeEvent($raw);
        if ($norm['event'] === null) {
            $errors[] = ['key' => $key, 'error' => $norm['error']];
            continue;
        }
        if ($minTs > 0 && (int) $norm['event']['finished_at'] < $minTs) {
            $errors[] = ['key' => $key, 'error' => 'old physics'];
            continue;
        }
        $res = flyResultsInsertEvent($db, $norm['event']);
        if ($res['status'] === 'accepted') {
            $accepted[] = $norm['event']['key'];
            $acceptedIds[] = (int) $res['event_id'];
        } else {
            $duplicates[] = $norm['event']['key'];
        }
    }
    /* Инкрементально: полный пересчёт на каждый батч — O(всего архива) и
       перезапись всех строк. Если порядок событий нарушен, функция сама
       откатится к полному пересчёту. */
    if ($acceptedIds) {
        flyRatingApplyNewEvents($db, $acceptedIds);
    }
});

flyJson([
    'ok' => true,
    'accepted' => $accepted,
    'duplicates' => $duplicates,
    'errors' => $errors,
    'updatedAt' => time(),
]);

