<?php
declare(strict_types=1);

/**
 * Проверки серверного хранилища 3D-повторов (без веб-сервера/auth-web):
 *
 *   php tools/test-replays.php
 *
 * Работает на временном каталоге FLY_DATA_DIR. Проверяет миграцию v13,
 * нормализацию gzip-JSON, идемпотентность загрузки, лимит 500 МБ с отказом
 * quota_exceeded БЕЗ автоудаления, статус near/full, список/получение,
 * ZIP-выгрузку и ручное удаление с освобождением места.
 */

$tmp = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'fly-replays-' . bin2hex(random_bytes(4));
putenv('FLY_DATA_DIR=' . $tmp);
putenv('FLY_REPLAYS_MAX_BYTES');
putenv('FLY_REPLAYS_WARN_BYTES');

require_once __DIR__ . '/../server/lib/http.php';
require_once __DIR__ . '/../server/lib/Db.php';
require_once __DIR__ . '/../server/lib/replays.php';

$fail = 0;
$check = static function (string $name, $got, $want) use (&$fail): void {
    if ($got !== $want) {
        $fail++;
        fwrite(STDERR, "FAIL {$name}: got " . var_export($got, true) . ', want ' . var_export($want, true) . "\n");
    } else {
        echo "ok {$name}\n";
    }
};

function replayPayload(string $id, int $startedAt = 1700000000000, string $title = 'Тест', string $compId = '123', int $heatId = 7): array
{
    return [
        'v' => 1,
        'id' => $id,
        'kind' => 'comp',
        'title' => $title,
        'startedAt' => $startedAt,
        'finishedAt' => $startedAt + 12000,
        'durationMs' => 12000,
        'track' => 'utt1',
        'map' => 'meadow',
        'mode' => 'angle',
        'model' => 'racing',
        'motor' => '2807',
        'prop' => '5',
        'battery' => '6s',
        'compId' => $compId,
        'heatId' => $heatId,
        'roomId' => 42,
        'raceKey' => 'r42:test',
        'heatLabel' => 'Заезд 1',
        'round' => 1,
        'className' => '7 А',
        'interrupted' => false,
        'reason' => 'done',
        'pilots' => [
            [
                'id' => 1, 'name' => 'Аня', 'station' => 'R109-01', 'color' => 0,
                'samples' => [
                    [0, 0, 1, 0, 0, 0, 0, 1],
                    [500, 1.25, 1.5, 0.75, 0, 0.1, 0, 0.9949],
                ],
            ],
            [
                'id' => 2, 'name' => 'Боря', 'station' => 'R109-02', 'color' => 1,
                'samples' => [
                    [100, 2, 1, -1, 0, 0, 0, 1],
                ],
            ],
        ],
        'results' => [
            ['pilotId' => 1, 'name' => 'Аня', 'place' => 1, 'fin' => 11.5, 'time' => 11.5, 'prog' => 10, 'done' => true, 'failed' => false, 'dns' => false],
            ['pilotId' => 2, 'name' => 'Боря', 'place' => 2, 'fin' => null, 'time' => 0, 'prog' => 4, 'done' => false, 'failed' => true, 'dns' => false],
        ],
    ];
}
function replayGz(array $payload): string
{
    $json = json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    return gzencode($json, 6);
}

/* Миграция v13/v14: таблицы replays и индекса ключей создаются. */
$db = FlyDb::getInstance();
$check('v13: user_version = 16', (int) $db->query('PRAGMA user_version')->fetchColumn(), 16);
$check('v13: replays table exists', (int) $db->query(
    "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'replays'"
)->fetchColumn(), 1);
$check('v14: replay_event_keys table exists', (int) $db->query(
    "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'replay_event_keys'"
)->fetchColumn(), 1);

$gzA = replayGz(replayPayload('r-test-0001', 1700000000000, 'Первый заезд'));
$gzB = replayGz(replayPayload('r-test-0002', 1700000100000, 'Второй заезд', '124', 8));
$gzC = replayGz(replayPayload('r-test-0003', 1700000200000, 'Третий заезд'));

/* Лимит ровно под две записи: третья должна получить 507 без удаления старых. */
$limit = strlen($gzA) + strlen($gzB);
putenv('FLY_REPLAYS_MAX_BYTES=' . $limit);
putenv('FLY_REPLAYS_WARN_BYTES=' . (int) floor($limit * 0.5));
$check('default upload max is 6 MiB', FLY_REPLAYS_UPLOAD_MAX, 6 * 1024 * 1024);
$check('limit from env', flyReplaysLimitBytes(), $limit);

$status0 = flyReplaysStatus($db);
$check('initial used 0', $status0['usedBytes'], 0);
$check('initial full false', $status0['full'], false);

/* BD-13: нормализатор сохраняет v2-хвост сэмплов [vx,vy,vz,ct], timeline,
   gt и events; старые 8-элементные сэмплы остаются валидными. */
$v2 = replayPayload('r-test-v2', 1700000000500, 'v2');
$v2['v'] = 2;
$v2['pilots'][0]['samples'][0] = [0, 0, 1, 0, 0, 0, 0, 1, 1.5, -2, 3, 0.12];
$v2['pilots'][0]['timeline'] = [[0, 1, 500, 0], [500, 2, 1200, 1, 1200]];
$v2['pilots'][0]['gt'] = [100, 300];
$v2['events'] = [[0, 'start', 3, '101']];
$v2Norm = flyReplaysNormalize($v2);
$v2Full = $v2Norm['full'];
$check('v2 full version is 2', $v2Full['v'], 2);
$check('v2 sample tail preserved', count($v2Full['pilots'][0]['samples'][0]), 12);
$check('v2 sample tail velocity', $v2Full['pilots'][0]['samples'][0][8], 1.5);
$check('v2 timeline preserved', $v2Full['pilots'][0]['timeline'][1][4], 1200);
$check('v2 gt preserved', $v2Full['pilots'][0]['gt'], [100, 300]);
$check('v2 events preserved', $v2Full['events'][0], [0, 'start', 3, '101']);
/* Стики пилота: аддитивный хвост сэмпла (арность 16, индексы 12..15). */
$v2Sticks = $v2;
$v2Sticks['pilots'][0]['samples'][0] = [0, 0, 1, 0, 0, 0, 0, 1, 1.5, -2, 3, 0.12, 0.256, -1, 0.5, 0.004];
$sticksNorm = flyReplaysNormalize($v2Sticks);
$sticksRow = $sticksNorm['full']['pilots'][0]['samples'][0];
$check('sticks sample preserved', count($sticksRow), 16);
$check('sticks sample rounded', $sticksRow[12], 0.26);
$check('sticks sample tail', $sticksRow[15], 0.0);
$badSticks = $v2Sticks;
$badSticks['pilots'][0]['samples'][0][12] = 'oops';
/* F-15: битый хвост стиков отбрасывается, сэмпл остаётся валидным (12). */
$badSticksNorm = flyReplaysNormalize($badSticks);
$check('F-15 bad sample sticks: хвост стиков отброшен, сэмпл сохранён',
    count($badSticksNorm['full']['pilots'][0]['samples'][0]), 12);
$badTail = $v2;
$badTail['pilots'][0]['samples'][0] = [0, 0, 1, 0, 0, 0, 0, 1, 'oops', 0, 0, 0];
$badTailNorm = flyReplaysNormalize($badTail);
$check('F-15 bad sample tail: сэмпл остаётся 8-элементным',
    count($badTailNorm['full']['pilots'][0]['samples'][0]), 8);
$v2Bad = $v2;
$v2Bad['pilots'][0]['gt'] = [300, 100];
$v2BadNorm = flyReplaysNormalize($v2Bad);
$check('F-15 non-monotonic gt: оставлен монотонный префикс [300]',
    $v2BadNorm['full']['pilots'][0]['gt'], [300]);
$v2BadTimeline = $v2;
$v2BadTimeline['pilots'][0]['timeline'] = [[0, 1, 500, 0], ['bad', 2, 600, 0], [400, 2, 700, 0], [600, 3, 800, 1]];
$v2BadTimelineNorm = flyReplaysNormalize($v2BadTimeline);
$check('F-15 bad/out-of-order timeline rows skipped, good preserved',
    count($v2BadTimelineNorm['full']['pilots'][0]['timeline']), 3);

$resA = flyReplaysUpload($db, $gzA);
$check('upload A accepted', $resA['status'], 'accepted');
$check('upload A id', $resA['id'], 'r-test-0001');
$check('upload A size', $resA['sizeBytes'], strlen($gzA));
$check('status used after A', flyReplaysStatus($db)['usedBytes'], strlen($gzA));
$check('replay keys indexed', flyReplaysEventIndex($db, ['comp:123:7']), ['comp:123:7' => 'r-test-0001']);
$check('replay keys index ignores unknown', flyReplaysEventIndex($db, ['comp:999:99']), []);
$check('replay keys fallback full scan', flyReplaysEventIndex($db, null), ['comp:123:7' => 'r-test-0001']);

$dup = flyReplaysUpload($db, $gzA);
$check('duplicate upload is idempotent', $dup['status'], 'duplicate');
$check('duplicate did not double size', flyReplaysStatus($db)['usedBytes'], strlen($gzA));

/* Конфликт того же id с другим содержимым. */
$conflict = false;
try {
    $changed = replayPayload('r-test-0001', 1700000000000, 'Другой заголовок');
    flyReplaysUpload($db, replayGz($changed));
} catch (FlyHttpError $e) {
    $conflict = $e->statusCode() === 409;
}
$check('same id with different payload -> 409', $conflict, true);

$resB = flyReplaysUpload($db, $gzB);
$check('upload B accepted', $resB['status'], 'accepted');
$check('status full when exactly at limit', flyReplaysStatus($db)['full'], true);
$check('status near when >= warn threshold', flyReplaysStatus($db)['near'], true);

$quotaError = null;
try {
    flyReplaysUpload($db, $gzC);
} catch (FlyHttpError $e) {
    $quotaError = $e->statusCode() . ':' . $e->getMessage();
}
$check('third upload rejected with 507 quota_exceeded', $quotaError, '507:quota_exceeded');
$check('old records NOT auto-deleted', count(flyReplaysList($db)), 2);
$check('old file A still on disk', is_file(flyReplaysFilePath('r-test-0001')), true);

$list = flyReplaysList($db);
$check('list newest first', $list[0]['id'], 'r-test-0002');
$check('list has result rows', count($list[0]['results']), 2);
$check('list has no samples field on pilots', isset($list[0]['pilots'][0]['samples']), false);
$check('list pilot sample count', $list[0]['pilots'][0]['sampleCount'], 2);

$full = flyReplaysGet($db, 'r-test-0001');
$check('get returns samples', count($full['pilots'][0]['samples']), 2);
$check('get normalizes startedAt', (int) $full['startedAt'], 1700000000000);
$check('get preserves roomId', (int) $full['roomId'], 42);
$check('get preserves raceKey', (string) $full['raceKey'], 'r42:test');
$check('get unknown is null', flyReplaysGet($db, 'r-test-9999'), null);
$check('get traversal id is null', flyReplaysGet($db, '../signaling.db'), null);
/* REP-03: убывающее время выборок отклоняется (бинарный поиск плеера). */
$badOrder = replayPayload('r-bad-order-1', 1700000300000, 'Порядок');
$badOrder['pilots'][0]['samples'] = [
    [500, 0, 1, 0, 0, 0, 0, 1],
    [200, 1, 1, 0, 0, 0, 0, 1],
    [900, 2, 1, 0, 0, 0, 0, 1],
];
$badOrderRejected = false;
try {
    flyReplaysUpload($db, replayGz($badOrder));
} catch (FlyHttpError $e) {
    $badOrderRejected = $e->statusCode() === 400;
}
$check('sample time order rejected 400', $badOrderRejected, true);

/* Битые данные отклоняются. */
$bad = replayPayload('r-bad-0001');
$bad['pilots'][0]['samples'][0][1] = 'not-a-number';
$badErr = false;
try {
    flyReplaysUpload($db, replayGz($bad));
} catch (FlyHttpError $e) {
    $badErr = $e->statusCode() === 400;
}
$check('invalid sample rejected 400', $badErr, true);
$badId = false;
try {
    flyReplaysUpload($db, replayGz(replayPayload('../evil')));
} catch (FlyHttpError $e) {
    $badId = $e->statusCode() === 400;
}
$check('bad id rejected 400', $badId, true);
$badGz = false;
try {
    flyReplaysUpload($db, 'not gzip');
} catch (FlyHttpError $e) {
    $badGz = $e->statusCode() === 400;
}
$check('non-gzip rejected 400', $badGz, true);

/* ZIP-выгрузка: поток store-архива содержит выбранные файлы. */
$plan = flyReplaysZipPlan($db, ['r-test-0001', 'r-test-0002', 'nope']);
$check('zip plan skips unknown', count($plan), 2);
ob_start();
flyReplaysZipStream($plan);
$zip = (string) ob_get_clean();
$check('zip signature PK', substr($zip, 0, 2), 'PK');
$check('zip contains replay file name', strpos($zip, 'fly-replay-r-test-0001.json.gz') !== false, true);
$check('zip contains raw gz bytes', strpos($zip, $gzA) !== false, true);

/* Ручное удаление освобождает место; после него снова можно загружать. */
$del = flyReplaysDelete($db, ['r-test-0001']);
$check('delete removed count 1', $del['removedCount'], 1);
$check('delete removed bytes', $del['removedBytes'], strlen($gzA));
$check('delete removed file', is_file(flyReplaysFilePath('r-test-0001')), false);
$check('delete removed replay keys', flyReplaysEventIndex($db, ['comp:123:7']), []);
$check('delete keeps other file', is_file(flyReplaysFilePath('r-test-0002')), true);
$st = flyReplaysStatus($db);
$check('used decreased after delete', $st['usedBytes'], strlen($gzB));
$check('full false after delete', $st['full'], false);
$delUnknown = flyReplaysDelete($db, ['r-test-9999', '../x']);
$check('delete unknown/unsafe ids -> 0', $delUnknown['removedCount'], 0);
/* Лимит под B+C: после ручного удаления A третья запись снова помещается. */
putenv('FLY_REPLAYS_MAX_BYTES=' . (strlen($gzB) + strlen($gzC)));
$resC = flyReplaysUpload($db, $gzC);
$check('upload C accepted after freeing space', $resC['status'], 'accepted');
$check('replay key points to newest replay', flyReplaysEventIndex($db, ['comp:123:7']), ['comp:123:7' => 'r-test-0003']);

/* cleanup */
/* Пойманные FlyHttpError хранят стек с аргументом $db (PDO) — обнуляем,
   иначе на Windows signaling.db остаётся заблокированным для unlink. */
$e = null;
$db = null;
FlyDb::close();
putenv('FLY_REPLAYS_MAX_BYTES');
putenv('FLY_REPLAYS_WARN_BYTES');
foreach (glob($tmp . DIRECTORY_SEPARATOR . '*' ) ?: [] as $f) {
    if (is_dir($f)) {
        foreach (glob($f . DIRECTORY_SEPARATOR . '*') ?: [] as $ff) {
            @unlink($ff);
        }
        @rmdir($f);
    } else {
        @unlink($f);
    }
}
@rmdir($tmp);

if ($fail > 0) {
    fwrite(STDERR, "\nFAILED: {$fail}\n");
    exit(1);
}
echo "\nOK: серверное хранилище повторов (лимит без автоудаления, ZIP, ручное удаление).\n";
