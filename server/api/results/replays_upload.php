<?php
declare(strict_types=1);

/**
 * POST /api/results/replays_upload.php
 * Приём 3D-повтора с LAN-релея (gzip-JSON в теле запроса). Авторизация —
 * общий sync-токен (как у ingest). Лимит 500 МБ: при заполнении — 507
 * quota_exceeded, старые записи не удаляются.
 */

require_once __DIR__ . '/../../lib/http.php';
require_once __DIR__ . '/../../lib/Db.php';
require_once __DIR__ . '/../../lib/results.php';
require_once __DIR__ . '/../../lib/replays.php';

if (($_SERVER['REQUEST_METHOD'] ?? '') === 'OPTIONS') {
    http_response_code(204);
    exit;
}
if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST') {
    flyFail('Method not allowed', 405);
}
flyResultsRequireToken();

$len = (int) ($_SERVER['CONTENT_LENGTH'] ?? 0);
if ($len > FLY_REPLAYS_UPLOAD_MAX) {
    flyFail('Payload too large', 413);
}
$raw = file_get_contents('php://input');
if (!is_string($raw) || $raw === '') {
    flyFail('Empty body', 400);
}
if (strlen($raw) > FLY_REPLAYS_UPLOAD_MAX) {
    flyFail('Payload too large', 413);
}

$db = FlyDb::getInstance();
try {
    flyJson(flyReplaysUpload($db, $raw));
} catch (FlyHttpError $e) {
    $code = $e->statusCode();
    if ($code === 507 && $e->getMessage() === 'quota_exceeded') {
        flyJson(array_merge([
            'ok' => false,
            'error' => 'quota_exceeded',
        ], flyReplaysStatus($db)), 507);
    }
    flyJson(['ok' => false, 'error' => $e->getMessage()], $code);
} catch (Throwable $e) {
    flyJson(['ok' => false, 'error' => 'storage error'], 500);
}
