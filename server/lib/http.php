<?php
declare(strict_types=1);

/**
 * Общие помощники API сигналинга сетевой игры fly-web.
 *
 * Авторизация — только сервер-к-серверу через канонический AuthClient
 * (auth.nayanovaacademy.ru/api/check.php): доверяем исключительно серверу,
 * клиентские данные (user_id/имя) не принимаем. Соперники подбираются среди
 * всех вошедших учеников.
 *
 * Запросы принимаем только POST с Content-Type: application/json — это также
 * отсекает кросс-сайтовые form-POST (простые запросы не умеют JSON).
 */

require_once __DIR__ . '/../auth-client/AuthClient.php';
require_once __DIR__ . '/Db.php';

/* Часовой пояс для фильтров по датам и разбивки purge. По умолчанию —
   школьный (Самара, UTC+4), иначе на UTC-сервере «с 10.12» отсекало бы
   результаты с 00:00 до 04:00 местного времени. FLY_TZ переопределяет. */
if (!defined('FLY_TZ_APPLIED')) {
    define('FLY_TZ_APPLIED', true);
    $flyTz = getenv('FLY_TZ');
    if (!is_string($flyTz) || trim($flyTz) === '') {
        $flyTz = 'Europe/Samara';
    }
    @date_default_timezone_set(trim($flyTz));
}

const FLY_DEFAULT_MAX   = 4;                   // размер комнаты по умолчанию
const FLY_MAX_PLAYERS   = 8;                   // жёсткий потолок участников (mesh)
const FLY_MAX_OPTIONS   = [2, 4, 6, 8];        // разрешённые размеры комнаты
const FLY_PUBLIC_MAX    = 4;                   // больше — только администратор
const FLY_PAIR_MAX      = 3;                   // парная гонка: наблюдатель-админ + 2 гонщика
const FLY_DIRECTOR_MAX  = 7;                   // гонка с наблюдателем: админ + до 6 гонщиков
const FLY_DIRECTOR_RACERS = 6;
const FLY_RACES         = ['utt1', 'utt2', 'utt5', 'utt4', 'forest', 'city', 'village', 'quarry', 'port', 'alpine', 'metro', 'skyport', 'foundry', 'city17', 'ravenholm'];
/* Нормативы трасс (star3 / star2 / timeLimit) — копия LEVELS из public/app.js.
   Нужны, чтобы сервер сам проверял время и считал звёзды: клиентские время,
   звёзды и места доверять нельзя. Сверяется tools/check-levels.mjs. */
const FLY_RACE_LIMITS = [
    'utt1'      => ['star3' => 40,  'star2' => 50,  'timeLimit' => 75,  'gates' => 10],
    'utt2'      => ['star3' => 27,  'star2' => 34,  'timeLimit' => 50,  'gates' => 8],
    'utt5'      => ['star3' => 23,  'star2' => 29,  'timeLimit' => 45,  'gates' => 9],
    'utt4'      => ['star3' => 36,  'star2' => 45,  'timeLimit' => 70,  'gates' => 9],
    'forest'    => ['star3' => 126, 'star2' => 158, 'timeLimit' => 240, 'gates' => 40],
    'city'      => ['star3' => 122, 'star2' => 152, 'timeLimit' => 235, 'gates' => 40],
    'village'   => ['star3' => 118, 'star2' => 147, 'timeLimit' => 225, 'gates' => 40],
    'quarry'    => ['star3' => 116, 'star2' => 145, 'timeLimit' => 220, 'gates' => 40],
    'port'      => ['star3' => 115, 'star2' => 144, 'timeLimit' => 220, 'gates' => 40],
    'alpine'    => ['star3' => 131, 'star2' => 164, 'timeLimit' => 250, 'gates' => 40],
    'metro'     => ['star3' => 142, 'star2' => 177, 'timeLimit' => 270, 'gates' => 40],
    'skyport'   => ['star3' => 134, 'star2' => 167, 'timeLimit' => 255, 'gates' => 40],
    'foundry'   => ['star3' => 162, 'star2' => 202, 'timeLimit' => 310, 'gates' => 40],
    'city17'    => ['star3' => 155, 'star2' => 195, 'timeLimit' => 270, 'gates' => 40],
    'ravenholm' => ['star3' => 195, 'star2' => 240, 'timeLimit' => 360, 'gates' => 40],
];
/** Половина норматива трёх звёзд — недостижимое время, отсекает подделки. */
function flyRaceMinTime(string $track): float
{
    $lim = FLY_RACE_LIMITS[$track] ?? null;
    return $lim ? round((float) $lim['star3'] * 0.5, 2) : 0.0;
}
/** Верхняя граница разумного времени: лимит трассы плюс запас на финиш. */
function flyRaceMaxTime(string $track): float
{
    $lim = FLY_RACE_LIMITS[$track] ?? null;
    return $lim ? (float) $lim['timeLimit'] + 5.0 : 7200.0;
}
/** Число целей трассы: финиш без полного progress не принимается. */
function flyRaceGateCount(string $track): int
{
    $lim = FLY_RACE_LIMITS[$track] ?? null;
    return $lim ? max(1, (int) ($lim['gates'] ?? 0)) : 0;
}
/** Звёзды считает сервер по времени, а не клиент. */
function flyRaceStarsForTime(string $track, float $time): int
{
    $lim = FLY_RACE_LIMITS[$track] ?? null;
    if (!$lim) {
        return 1;
    }
    if ($time < (float) $lim['star3']) {
        return 3;
    }
    if ($time < (float) $lim['star2']) {
        return 2;
    }
    return 1;
}
/* Турнир на сайте (без релея): серия заездов с очками среди вошедших
   пользователей. Потолок — размер WebRTC-mesh, 8 человек. */
const FLY_TOURNAMENT_MAX        = 8;
const FLY_TOURNAMENT_ROUNDS_MAX = 8;
const FLY_TOURNAMENT_POINTS     = [25, 22, 20, 18, 16, 15, 14, 13];
const FLY_SDP_MAX_BYTES = 32768;
const FLY_BODY_MAX_BYTES = 1572864;  // 1.5 МБ: потолок тела запроса API
const FLY_NAME_MAX      = 60;
const FLY_POLL_WINDOW   = 60;   // окно rate-limit, сек
const FLY_POLL_LIMIT    = 120;  // запросов на окно на игрока (~2/сек)

function flyJson($data, int $code = 200): void
{
    http_response_code($code);
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store');
    echo json_encode($data, JSON_UNESCAPED_UNICODE);
    exit;
}

function flyFail(string $message, int $code = 400): void
{
    flyJson(['error' => $message], $code);
}

/**
 * Ошибка запроса, которую можно бросить изнутри транзакции: flyFail() делает
 * exit и не даёт откатить BEGIN IMMEDIATE, поэтому проверки внутри транзакции
 * бросают это исключение, а контроллер превращает его в JSON-ответ.
 */
class FlyHttpError extends RuntimeException
{
    private int $statusCode;

    public function __construct(string $message, int $statusCode = 400)
    {
        parent::__construct($message);
        $this->statusCode = $statusCode;
    }

    public function statusCode(): int
    {
        return $this->statusCode;
    }
}

/** Бросить FlyHttpError (ответ отдаст контроллер после отката транзакции). */
function flyAbort(string $message, int $code = 400): void
{
    throw new FlyHttpError($message, $code);
}

/** Разрешить только POST с JSON (и короткий ответ на preflight OPTIONS). */
function flyMethod(): void
{
    $method = $_SERVER['REQUEST_METHOD'] ?? '';
    if ($method === 'OPTIONS') {
        http_response_code(204);
        exit;
    }
    if ($method !== 'POST') {
        flyFail('Method not allowed', 405);
    }
    // JSON обязателен для ВСЕХ эндпоинтов (даже без тела) — это, вместе с
    // SameSite=Lax, отсекает кросс-сайтовые form-POST (простые запросы не умеют JSON).
    $ctype = strtolower((string) ($_SERVER['CONTENT_TYPE'] ?? ''));
    if (strpos($ctype, 'application/json') === false) {
        flyFail('Expected application/json', 415);
    }
}

function flyBody(): array
{
    /* Проверяем размер до чтения: иначе тело целиком буферизуется в памяти
       PHP, а лимит применяется уже после. */
    $len = (int) ($_SERVER['CONTENT_LENGTH'] ?? 0);
    if ($len > FLY_BODY_MAX_BYTES) {
        flyFail('Payload too large', 413);
    }
    $raw = file_get_contents('php://input');
    if ($raw === false || $raw === '') {
        return [];
    }
    /* Лимит тела проверяем здесь: CONTENT_LENGTH при chunked-запросе пустой,
       а nginx по умолчанию режет только на 1 МБ. */
    if (strlen($raw) > FLY_BODY_MAX_BYTES) {
        flyFail('Payload too large', 413);
    }
    $data = json_decode($raw, true);
    if (!is_array($data)) {
        flyFail('Invalid JSON', 400);
    }
    return $data;
}

/** Текущий авторизованный пользователь либо 401. */
function flyRequireUser(): array
{
    if (session_status() === PHP_SESSION_NONE) {
        ini_set('session.use_only_cookies', 1);
        ini_set('session.use_strict_mode', 1);
        ini_set('session.cookie_httponly', 1);
        ini_set('session.cookie_samesite', 'Lax');
        if (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off') {
            ini_set('session.cookie_secure', 1);
        }
        @session_start();
    }
    /* checkStatus() отличает «гостя» от «auth-web недоступен»: во втором
       случае 401 сбивал бы с толку и заставлял входить заново, хотя вход
       не потерян. 503 — временная ошибка, клиент повторит запрос. */
    $status = AuthClient::checkStatus();
    if (($status['status'] ?? '') === 'unavailable') {
        flyFail('Сервис авторизации временно недоступен', 503);
    }
    $user = $status['user'] ?? null;
    if (!is_array($user) || !isset($user['id'])) {
        flyFail('Требуется авторизация', 401);
    }
    return $user;
}

/** Имя для отображения из профиля auth-web. */
function flyName(array $user): string
{
    $name = (string) ($user['display_name'] ?? '');
    if ($name === '') {
        $name = (string) ($user['login'] ?? 'Пилот');
    }
    $name = preg_replace('/[\x00-\x1F\x7F]/u', '', $name) ?? '';
    $name = trim($name);
    if ($name === '') {
        return 'Пилот';
    }
    return mb_substr($name, 0, FLY_NAME_MAX);
}

/** Фиксированное окно rate-limit на игрока. */
function flyRateLimit(PDO $db, int $userId): void
{
    $name = 'signal:' . $userId;
    $now = time();
    $allowed = FlyDb::immediateTxn($db, function (PDO $db) use ($name, $now): bool {
        $stmt = $db->prepare('SELECT window_started_at, hits FROM rate_limits WHERE name = ?');
        $stmt->execute([$name]);
        $row = $stmt->fetch();

        if (!$row || ($now - (int) $row['window_started_at']) >= FLY_POLL_WINDOW) {
            $db->prepare(
                'INSERT INTO rate_limits (name, window_started_at, hits) VALUES (?, ?, 1)
                 ON CONFLICT(name) DO UPDATE SET window_started_at = excluded.window_started_at, hits = 1'
            )->execute([$name, $now]);
            return true;
        }
        if ((int) $row['hits'] >= FLY_POLL_LIMIT) {
            return false;
        }
        $db->prepare('UPDATE rate_limits SET hits = hits + 1 WHERE name = ?')->execute([$name]);
        return true;
    });

    if (!$allowed) {
        flyFail('Too many requests', 429);
    }
}

/**
 * Забрать входящие SDP. Сигнал помечается доставленным, но НЕ удаляется:
 * удаление — только по ack клиента (flySignalsAck) или по TTL в cleanup.
 * Если ответ потерялся по дороге, через $redeliverAfter секунд сигнал
 * выдаётся снова (at-least-once) — иначе пара восстанавливалась только
 * watchdog'ом через ~7 с.
 *
 * @return array<int,array{id:int,from_user_id:int,sdp_type:string,sdp:string}>
 */
function flySignalsFetch(PDO $db, int $roomId, int $userId, int $now, int $redeliverAfter = 5): array
{
    $stmt = $db->prepare(
        'SELECT id, from_user_id, sdp_type, sdp
           FROM signals
          WHERE room_id = ? AND to_user_id = ? AND (delivered_at = 0 OR delivered_at <= ?)
          ORDER BY id ASC
          LIMIT 32'
    );
    $stmt->execute([$roomId, $userId, $now - $redeliverAfter]);
    $rows = $stmt->fetchAll();
    if ($rows) {
        $ids = array_map(static fn(array $r): int => (int) $r['id'], $rows);
        $placeholders = implode(',', array_fill(0, count($ids), '?'));
        $db->prepare("UPDATE signals SET delivered_at = ? WHERE id IN ($placeholders)")
            ->execute(array_merge([$now], $ids));
    }
    return $rows;
}

/** Подтверждение приёма: удаляем только свои и только подтверждённые. */
function flySignalsAck(PDO $db, int $roomId, int $userId, array $ids): void
{
    $clean = [];
    foreach ($ids as $id) {
        $id = (int) $id;
        if ($id > 0) {
            $clean[$id] = true;
        }
    }
    if (!$clean) {
        return;
    }
    $list = implode(',', array_map('intval', array_keys($clean)));
    $db->prepare("DELETE FROM signals WHERE room_id = ? AND to_user_id = ? AND id IN ($list)")
        ->execute([$roomId, $userId]);
}

/** @return array<int,array{user_id:int,name:string,slot:int,role:string}> */
function flyParticipants(PDO $db, int $roomId, ?int $spectatorId = null): array
{
    $stmt = $db->prepare(
        'SELECT user_id, name, slot FROM players WHERE room_id = ? ORDER BY joined_at ASC, user_id ASC'
    );
    $stmt->execute([$roomId]);
    $out = [];
    foreach ($stmt->fetchAll() as $row) {
        $out[] = [
            'user_id' => (int) $row['user_id'],
            'name' => (string) $row['name'],
            'slot' => (int) $row['slot'],
            'role' => ($spectatorId !== null && (int) $row['user_id'] === $spectatorId) ? 'spectator' : 'racer',
        ];
    }
    return $out;
}

/* ─── комнаты как самостоятельные игры (несколько одновременно) ─── */

const FLY_MAPS  = ['meadow', 'city', 'canyon', 'forest'];
const FLY_MODES = ['angle', 'acro'];
const FLY_DRONES = ['mini2', 'base', 'racing', 'hexa'];
const FLY_MOTORS = ['0802', '2306', '2807'];
const FLY_PROPS = ['2', '3', '5'];
const FLY_BATTERIES = ['2s', '3s', '4s', '6s'];
/* Значения сборки по умолчанию (те же, что выбирает релей для старых записей). */
const FLY_DEFAULT_MODEL = 'mini2';
const FLY_DEFAULT_MOTOR = '2306';
const FLY_DEFAULT_PROP = '3';
const FLY_DEFAULT_BATTERY = '4s';

/** @return array{model:string,motor:string,prop:string,battery:string} */
function flyDefaultBuild(): array
{
    return [
        'model' => FLY_DEFAULT_MODEL,
        'motor' => FLY_DEFAULT_MOTOR,
        'prop' => FLY_DEFAULT_PROP,
        'battery' => FLY_DEFAULT_BATTERY,
    ];
}

function flySanitizeMap(?string $map): string
{
    return in_array((string) $map, FLY_MAPS, true) ? (string) $map : 'meadow';
}

function flySanitizeMode(?string $mode): string
{
    return in_array((string) $mode, FLY_MODES, true) ? (string) $mode : 'angle';
}

/** ID модели БПЛА; пустая строка — не указана/неизвестна. */
function flySanitizeDrone(?string $model): string
{
    $m = strtolower(trim((string) $model));
    return in_array($m, FLY_DRONES, true) ? $m : '';
}

/** ID параметра сборки из фиксированного списка; пустая строка — не указан. */
function flySanitizeDronePart(array $allowed, ?string $value): string
{
    $v = strtolower(trim((string) $value));
    return in_array($v, $allowed, true) ? $v : '';
}

function flySanitizeMotor(?string $motor): string
{
    return flySanitizeDronePart(FLY_MOTORS, $motor);
}

function flySanitizeProp(?string $prop): string
{
    return flySanitizeDronePart(FLY_PROPS, $prop);
}

function flySanitizeBattery(?string $battery): string
{
    return flySanitizeDronePart(FLY_BATTERIES, $battery);
}

/** ID гоночной трассы; пустая строка — не задана/неизвестна. */
function flySanitizeRace(?string $race): string
{
    return in_array((string) $race, FLY_RACES, true) ? (string) $race : '';
}

function flySanitizeTitle(?string $title): string
{
    $title = preg_replace('/[\x00-\x1F\x7F]/u', '', (string) $title) ?? '';
    return mb_substr(trim($title), 0, 60);
}

/**
 * Настройки сайтового турнира: число заездов, набор трасс и режим полёта.
 * $id передаётся при редактировании существующего турнира, чтобы не менять
 * идентификатор и не плодить новые записи в архиве.
 * @return array{id:string,rounds:int,tracks:array<int,string>,mode:string,createdAt:int}|null
 */
function flySanitizeTournament($raw, string $id = ''): ?array
{
    if (!is_array($raw)) {
        return null;
    }
    $rounds = (int) ($raw['rounds'] ?? 3);
    if ($rounds < 1 || $rounds > FLY_TOURNAMENT_ROUNDS_MAX) {
        return null;
    }
    $tracks = [];
    $seen = [];
    foreach ((array) ($raw['tracks'] ?? []) as $track) {
        $race = flySanitizeRace((string) $track);
        if ($race === '' || isset($seen[$race])) {
            continue;
        }
        $seen[$race] = true;
        $tracks[] = $race;
    }
    if (!$tracks) {
        return null;
    }
    $id = preg_replace('/[^A-Za-z0-9:_\-.]/', '', $id) ?? '';
    if ($id === '') {
        $id = 'site-' . bin2hex(random_bytes(6));
    }
    return [
        'id' => mb_substr($id, 0, 80),
        'rounds' => $rounds,
        'tracks' => $tracks,
        'mode' => flySanitizeMode((string) ($raw['mode'] ?? 'angle')),
        'createdAt' => time(),
    ];
}

/** @return array{round:int,phase:string,track:string,startedAt:int,standings:array,heats:array,updatedAt:int} */
function flyTournamentInitialState(array $tournament): array
{
    return [
        'round' => 0,
        'phase' => 'prep',
        'track' => (string) ($tournament['tracks'][0] ?? 'utt1'),
        'startedAt' => 0,
        'standings' => [],
        'heats' => [],
        'updatedAt' => time(),
    ];
}

/**
 * Записать результат заезда в состояние турнира и пересчитать общий зачёт.
 * Вызывается только сервером после успешной вставки события в архив, поэтому
 * очки и места не зависят от того, что пришлёт клиент.
 * @param array<int,array<string,mixed>> $rows уже отсортированные строки с place
 * @return array<string,mixed> новое состояние
 */
function flyTournamentApplyHeat(PDO $db, int $roomId, array $tournament, int $round, string $track, array $rows): array
{
    $stmt = $db->prepare('SELECT params FROM rooms WHERE id = ?');
    $stmt->execute([$roomId]);
    $raw = $stmt->fetchColumn();
    $params = json_decode((string) ($raw ?: ''), true);
    if (!is_array($params)) {
        $params = [];
    }
    $state = is_array($params['tournamentState'] ?? null) ? $params['tournamentState'] : [];
    $state['standings'] = is_array($state['standings'] ?? null) ? $state['standings'] : [];
    $state['heats'] = is_array($state['heats'] ?? null) ? $state['heats'] : [];
    $totalRounds = max(1, (int) ($tournament['rounds'] ?? 1));
    $pointsTable = FLY_TOURNAMENT_POINTS;

    /* Повторный отчёт того же заезда не должен начислять очки дважды. */
    if (isset($state['heats'][(string) $round])) {
        return $state;
    }
    /* Отчёт принимаем только для текущего racing-заезда: иначе запоздавший
       отчёт прошлого раунда перезаписывал state активной гонки. */
    $curPhase = (string) ($state['phase'] ?? 'prep');
    $curRound = (int) ($state['round'] ?? 0);
    if ($curPhase !== 'racing' || $curRound !== $round) {
        return $state;
    }

    $byUser = [];
    foreach ($state['standings'] as $row) {
        $uid = (int) ($row['user_id'] ?? $row['id'] ?? 0);
        if ($uid > 0) {
            $byUser[$uid] = $row;
        }
    }

    $heatRows = [];
    foreach ($rows as $index => $row) {
        $uid = (int) ($row['user_id'] ?? 0);
        if ($uid <= 0) {
            continue;
        }
        $place = (int) ($row['place'] ?? ($index + 1));
        if ($place < 1) {
            $place = $index + 1;
        }
        $done = !empty($row['done']);
        /* Инвариант: доехал ⇒ не сход, не доехал ⇒ сход. Противоречивая
           строка (done=1, failed=1) давала первое место по done и поражение
           в Elo по failed. */
        $failed = $done ? 0 : 1;
        $points = $done ? (int) ($pointsTable[$place - 1] ?? 0) : 0;
        $entry = $byUser[$uid] ?? [
            'user_id' => $uid,
            'name' => mb_substr(trim((string) ($row['name'] ?? 'Участник')), 0, FLY_NAME_MAX),
            'points' => 0,
            'wins' => 0,
            'races' => 0,
            'best' => 0,
            'lastPlace' => 0,
            'lastPoints' => 0,
        ];
        $entry['name'] = mb_substr(trim((string) ($row['name'] ?? $entry['name'])), 0, FLY_NAME_MAX);
        $entry['points'] = (int) $entry['points'] + $points;
        $entry['races'] = (int) ($entry['races'] ?? 0) + 1;
        if ($done && $place === 1) {
            $entry['wins'] = (int) ($entry['wins'] ?? 0) + 1;
        }
        if ($done && ((int) ($entry['best'] ?? 0) === 0 || $place < (int) $entry['best'])) {
            $entry['best'] = $place;
        }
        $entry['lastPlace'] = $done ? $place : 0;
        $entry['lastPoints'] = $points;
        $byUser[$uid] = $entry;

        $heatRows[] = [
            'user_id' => $uid,
            'name' => $entry['name'],
            'place' => $done ? $place : 0,
            'points' => $points,
            'fin' => $row['fin'] ?? null,
            'time' => (float) ($row['time'] ?? 0),
            'prog' => (int) ($row['prog'] ?? 0),
            'done' => $done,
            'failed' => $failed,
        ];
    }

    $state['standings'] = array_values($byUser);
    usort($state['standings'], static function (array $a, array $b): int {
        if ((int) $a['points'] !== (int) $b['points']) {
            return (int) $b['points'] <=> (int) $a['points'];
        }
        if ((int) $a['wins'] !== (int) $b['wins']) {
            return (int) $b['wins'] <=> (int) $a['wins'];
        }
        $ab = (int) ($a['best'] ?? 0);
        $bb = (int) ($b['best'] ?? 0);
        if ($ab > 0 && $bb > 0 && $ab !== $bb) {
            return $ab <=> $bb;
        }
        return strcmp((string) $a['name'], (string) $b['name']);
    });
    $state['heats'][(string) $round] = [
        'round' => $round,
        'track' => $track,
        'finishedAt' => time(),
        'rows' => $heatRows,
    ];
    $state['round'] = $round;
    $state['track'] = $track;
    $state['phase'] = $round >= $totalRounds ? 'finished' : 'between';
    $state['updatedAt'] = time();
    $params['tournamentState'] = $state;
    $db->prepare('UPDATE rooms SET params = ? WHERE id = ?')
        ->execute([json_encode($params), $roomId]);
    return $state;
}

/** Размер комнаты: только из FLY_MAX_OPTIONS, иначе значение по умолчанию. */
function flySanitizeMax($value): int
{
    $max = (int) $value;
    return in_array($max, FLY_MAX_OPTIONS, true) ? $max : FLY_DEFAULT_MAX;
}

function flyIsAdmin(array $user): bool
{
    /* Строго: auth-web может отдать is_admin строкой ("false"/"0"),
       а !empty() от неё истинно — это была бы эскалация прав. */
    $v = $user['is_admin'] ?? false;
    return $v === true || $v === 1 || $v === '1';
}

/** Доступные размеры комнаты для создания: > FLY_PUBLIC_MAX — только админ. */
function flyAllowedMaxOptions(bool $isAdmin): array
{
    if ($isAdmin) {
        return FLY_MAX_OPTIONS;
    }
    return array_values(array_filter(FLY_MAX_OPTIONS, static fn(int $n): bool => $n <= FLY_PUBLIC_MAX));
}

/** Ограничить размер по правам: не-админу — не больше FLY_PUBLIC_MAX. */
function flyClampMaxForUser(int $max, bool $isAdmin): int
{
    if (!$isAdmin && $max > FLY_PUBLIC_MAX) {
        return FLY_PUBLIC_MAX;
    }
    return $max;
}

function flyRoomRow(PDO $db, int $roomId): ?array
{
    $stmt = $db->prepare(
        'SELECT id, title, map, params, host_user_id, started, max, created_at FROM rooms WHERE id = ?'
    );
    $stmt->execute([$roomId]);
    $row = $stmt->fetch();
    return $row ?: null;
}

/** Если хост покинул комнату — назначить хостом самого «старого» участника. */
function flyEnsureHost(PDO $db, int $roomId): void
{
    $room = flyRoomRow($db, $roomId);
    if (!$room) {
        return;
    }
    $hostId = (int) $room['host_user_id'];
    $chk = $db->prepare('SELECT 1 FROM players WHERE user_id = ? AND room_id = ?');
    $chk->execute([$hostId, $roomId]);
    if ($chk->fetchColumn()) {
        return;
    }

    // В парной гонке/гонке с наблюдателем админ — обязательный наблюдатель:
    // без него комната закрывается, а не передаёт хост гонщику.
    $params = json_decode((string) $room['params'], true);
    if (!empty($params['pair']) || !empty($params['director'])) {
        $db->prepare('DELETE FROM players WHERE room_id = ?')->execute([$roomId]);
        $db->prepare('DELETE FROM rooms WHERE id = ?')->execute([$roomId]);
        return;
    }

    $stmt = $db->prepare(
        'SELECT user_id FROM players WHERE room_id = ? ORDER BY joined_at ASC, user_id ASC LIMIT 1'
    );
    $stmt->execute([$roomId]);
    $newHost = $stmt->fetchColumn();
    if ($newHost !== false) {
        $db->prepare('UPDATE rooms SET host_user_id = ? WHERE id = ?')->execute([(int) $newHost, $roomId]);
    }
}

function flyRoomInfo(PDO $db, int $roomId): ?array
{
    $room = flyRoomRow($db, $roomId);
    if (!$room) {
        return null;
    }
    $hostId = (int) $room['host_user_id'];
    $hn = $db->prepare('SELECT name FROM players WHERE user_id = ?');
    $hn->execute([$hostId]);
    $params = json_decode((string) $room['params'], true);
    if (!is_array($params)) {
        $params = ['mode' => 'angle'];
    }
    $started = (int) $room['started'] === 1;
    $startedAtMs = (int) ($params['startedAt'] ?? 0);
    $tState = is_array($params['tournamentState'] ?? null) ? $params['tournamentState'] : null;
    if ($tState && (string) ($tState['phase'] ?? '') === 'racing') {
        $roundStart = (int) ($tState['startedAt'] ?? 0);
        if ($roundStart > 0) {
            $startedAtMs = $roundStart < 1000000000000 ? $roundStart * 1000 : $roundStart;
        }
    }
    $raceStartedAtMs = (int) ($params['raceStartedAt'] ?? 0);
    $elapsedBaseMs = $raceStartedAtMs > 0 ? $raceStartedAtMs : $startedAtMs;
    $raceElapsed = ($started && $elapsedBaseMs > 0)
        ? max(0.0, (microtime(true) * 1000 - $elapsedBaseMs) / 1000) : 0.0;
    return [
        'id' => (int) $room['id'],
        'title' => (string) $room['title'],
        'map' => (string) $room['map'],
        'params' => $params,
        'pair' => !empty($params['pair']),
        'director' => !empty($params['director']),
        'host_user_id' => $hostId,
        'host_name' => (string) ($hn->fetchColumn() ?: ''),
        'started' => $started,
        'startedAt' => $startedAtMs,
        'raceStartedAt' => $raceStartedAtMs,
        'raceElapsed' => $raceElapsed,
        'max' => (int) $room['max'],
    ];
}

/** Снимок комнаты для клиента (без сигналов). */
function flySnapshot(PDO $db, int $roomId, int $viewerId, string $viewerName, bool $isAdmin = false): array
{
    $slotStmt = $db->prepare('SELECT slot FROM players WHERE user_id = ?');
    $slotStmt->execute([$viewerId]);
    $room = flyRoomInfo($db, $roomId);
    $spectate = is_array($room) && (!empty($room['params']['pair']) || !empty($room['params']['director']));
    $spectatorId = $spectate ? (int) ($room['host_user_id'] ?? 0) : null;
    return [
        'room' => $room,
        'self' => [
            'id' => $viewerId,
            'name' => $viewerName,
            'slot' => (int) $slotStmt->fetchColumn(),
            'role' => ($spectatorId !== null && $viewerId === $spectatorId) ? 'spectator' : 'racer',
        ],
        'participants' => flyParticipants($db, $roomId, $spectatorId),
        'max' => is_array($room) ? (int) $room['max'] : FLY_DEFAULT_MAX,
        'maxOptions' => flyAllowedMaxOptions($isAdmin),
        'maxHard' => $isAdmin ? FLY_MAX_PLAYERS : FLY_PUBLIC_MAX,
        'isAdmin' => $isAdmin,
        'maps' => FLY_MAPS,
        'races' => FLY_RACES,
    ];
}

/** Наименьший свободный слот (0..3) в комнате; -1, если свободных нет. */
function flyPickSlot(PDO $db, int $roomId, int $excludeUserId): int
{
    $stmt = $db->prepare(
        'SELECT slot FROM players WHERE room_id = ? AND user_id <> ? AND slot >= 0'
    );
    $stmt->execute([$roomId, $excludeUserId]);
    $used = $stmt->fetchAll(PDO::FETCH_COLUMN);
    $used = array_map('intval', $used);
    for ($s = 0; $s < FLY_MAX_PLAYERS; $s++) {
        if (!in_array($s, $used, true)) {
            return $s;
        }
    }
    return -1;
}

/** Применить управление игрой от хоста (иначе — no-op). */
function flyApplyControl(PDO $db, int $roomId, int $userId, array $control, int $now, bool $isAdmin = false): void
{
    $room = flyRoomRow($db, $roomId);
    if (!$room || (int) $room['host_user_id'] !== $userId) {
        return;
    }

    $map = array_key_exists('map', $control)
        ? flySanitizeMap((string) $control['map'])
        : (string) $room['map'];

    $params = json_decode((string) $room['params'], true);
    if (!is_array($params)) {
        $params = [];
    }
    /* Фактический GO: до него startedAt означает только начало подготовки
       (выбор камеры + отсчёт), и reconnect не должен добавлять это время. */
    if (!empty($room['started']) && array_key_exists('raceStartedAt', $control)) {
        $params['raceStartedAt'] = $now * 1000;
    }
    $isTournament = !empty($params['tournament']) && is_array($params['tournament']);
    $roomStarted = (int) $room['started'] === 1;
    /* После старта карта/режим/трасса не меняются (NET-11): иначе клиенты
       перезагружали уровень посреди заезда, а отчёт расходился с настройками
       комнаты. Исключение — переход турнирного раунда: сервер сам валидирует
       фазу ниже (tournamentPhase). */
    if ($roomStarted) {
        $map = (string) $room['map'];
    }
    $allowRaceChange = !$roomStarted || ($isTournament && isset($control['tournamentPhase']));
    if (array_key_exists('mode', $control) && !$roomStarted) {
        $params['mode'] = flySanitizeMode((string) $control['mode']);
    }
    if (array_key_exists('race', $control) && $allowRaceChange) {
        $race = flySanitizeRace((string) $control['race']);
        if ($race !== '') {
            $params['race'] = $race;
        }
    }
    /* Настройки турнира можно менять только до первого заезда. */
    if ($isTournament && isset($control['tournament']) && !(int) $room['started']) {
        $cfg = flySanitizeTournament($control['tournament'], (string) ($params['tournament']['id'] ?? ''));
        if ($cfg !== null) {
            $cfg['createdAt'] = (int) ($params['tournament']['createdAt'] ?? $cfg['createdAt']);
            $params['tournament'] = $cfg;
            $params['mode'] = $cfg['mode'];
            if (!array_key_exists('race', $control)) {
                $params['race'] = $cfg['tracks'][0];
            }
        }
    }
    $isSpectate = !empty($params['pair']) || !empty($params['director']);

    $started = array_key_exists('started', $control)
        ? (int) (!empty($control['started']) ? 1 : 0)
        : (int) $room['started'];

    /* Начатую гонку нельзя «отменить» через control.started=false: иначе
       хост мог сбросить комнату в лобби и повторно стартовать её, а на
       старте заново фиксируются roster/hostAtStart — это позволяло ученику
       (после смены хоста) писать рейтинговые результаты от себя. */
    if ((int) $room['started'] === 1 && $started === 0) {
        $started = 1;
    }

    /* Старт турнира имеет смысл только при двух и более участниках. */
    if ($isTournament && $started && !(int) $room['started']) {
        $cnt = $db->prepare('SELECT COUNT(*) FROM players WHERE room_id = ?');
        $cnt->execute([$roomId]);
        if ((int) $cnt->fetchColumn() < 2) {
            $started = 0;
        }
    }

    /* Очередной заезд турнира: сервер помнит фазу и номер, чтобы зачёт
       пережил переподключение и смену хоста. */
    if ($isTournament && isset($control['tournamentPhase'])) {
        $phase = (string) $control['tournamentPhase'];
        $state = is_array($params['tournamentState'] ?? null) ? $params['tournamentState'] : flyTournamentInitialState($params['tournament']);
        $maxRound = max(1, (int) ($params['tournament']['rounds'] ?? 1));
        if ($phase === 'racing' && $started) {
            $round = (int) ($control['tournamentRound'] ?? 0);
            $curRound = (int) ($state['round'] ?? 0);
            $curPhase = (string) ($state['phase'] ?? 'prep');
            /* Переходы строго по фазе: первый заезд — только из prep (раунд 1),
               следующий — только из between (ровно +1), повтор текущего
               racing — идемпотентен и НЕ сбрасывает startedAt. Иначе хост мог
               начать раунд 2 до отчёта раунда 1 и откатить зачёт. */
            $repeat = $round >= 1 && $curPhase === 'racing' && $round === $curRound;
            $first = $round === 1 && $curPhase === 'prep' && $curRound === 0;
            $next = $curPhase === 'between' && $round === $curRound + 1;
            if ($round >= 1 && $round <= $maxRound && ($repeat || $first || $next)) {
                if (!$repeat) {
                    /* Только серверные часы: клиентский startedAt не источник. */
                    $state['startedAt'] = $now;
                }
                $state['phase'] = 'racing';
                $state['round'] = $round;
                $state['track'] = (string) ($params['race'] ?? $state['track'] ?? '');
                $state['updatedAt'] = $now;
                $params['tournamentState'] = $state;
            }
        } elseif ($phase === 'prep') {
            /* «prep» — отмена турнира до первого заезда. После начала он
               не должен откатывать зачёт: раньше любой хост (а хостом
               становится и ученик, если учитель вышел) мог стереть standings,
               снять started и пустить в комнату новых людей. */
            $played = (int) ($state['round'] ?? 0) > 0
                || !empty($state['heats'])
                || !empty($state['standings'])
                || (int) $room['started'] === 1;
            if (!$played) {
                $state['phase'] = 'prep';
                $state['round'] = 0;
                $state['standings'] = [];
                $state['heats'] = [];
                $state['updatedAt'] = $now;
                $params['tournamentState'] = $state;
                $started = 0;
            }
        }
    }

    // Рейтинговую гонку включает только администратор и только до старта.
    // Турниры на сайте всегда тренировочные: Elo не трогаем.
    if (array_key_exists('rated', $control) && !$isTournament) {
        if ($isAdmin && !$started && !(int) $room['started']) {
            $params['rated'] = !empty($control['rated']) ? 1 : 0;
        }
    }
    if ($isTournament) {
        $params['rated'] = 0;
    }

    // На старте фиксируем состав комнаты: результаты можно прислать даже
    // после выхода участников (для отчёта хоста).
    $firstStart = $started && !(int) $room['started'];
    $restarted = $started && (int) $room['started'] === 1
        && array_key_exists('startedAt', $control);
    if ($started && ($restarted || empty($params['startedAt'])
        || array_key_exists('startedAt', $control))) {
        /* Абсолютный старт попытки нужен для reconnect, но берём только
           серверные часы: Date.now() школьного ПК может быть сдвинут. */
        $params['startedAt'] = $now * 1000;
        if ($firstStart || $restarted || empty($params['raceStartedAt'])) {
            $params['raceStartedAt'] = 0;
        }
    }
    if ($started && ($firstStart || ($restarted && !$isTournament))) {
        $rosterStmt = $db->prepare(
            'SELECT user_id, name, slot FROM players WHERE room_id = ? ORDER BY joined_at ASC, user_id ASC'
        );
        $rosterStmt->execute([$roomId]);
        $roster = [];
        foreach ($rosterStmt->fetchAll() as $row) {
            $roster[] = [
                'user_id' => (int) $row['user_id'],
                'name' => (string) $row['name'],
                'slot' => (int) $row['slot'],
                'role' => ($isSpectate && (int) $row['user_id'] === (int) $room['host_user_id'])
                    ? 'spectator' : 'racer',
            ];
        }
        /* Первый старт — заморозка состава. Рестарт той же комнаты — новый
           заезд с актуальными участниками (B ушёл, C подключился). Турнир
           сохраняет исходный roster на всю серию. */
        if ($firstStart) {
            if (empty($params['roster'])) {
                $params['roster'] = $roster;
            }
        } else {
            $params['roster'] = $roster;
            $params['hostAtStart'] = (int) $room['host_user_id'];
        }
        if (empty($params['hostAtStart'])) {
            $params['hostAtStart'] = (int) $room['host_user_id'];
        }
    }

    $title = (string) $room['title'];
    if (array_key_exists('title', $control)) {
        $t = flySanitizeTitle((string) $control['title']);
        if ($t !== '') {
            $title = $t;
        }
    }

    // Размер комнаты: нельзя опустить ниже числа текущих участников.
    // У парной гонки размер фиксирован (3), у турнира — 8, менять нельзя.
    $max = (int) $room['max'];
    if (!$isSpectate && !$isTournament && array_key_exists('max', $control)) {
        $cand = flyClampMaxForUser(flySanitizeMax($control['max']), $isAdmin);
        $cnt = $db->prepare('SELECT COUNT(*) FROM players WHERE room_id = ?');
        $cnt->execute([$roomId]);
        if ($cand >= (int) $cnt->fetchColumn()) {
            $max = $cand;
        }
    }

    $db->prepare('UPDATE rooms SET map = ?, params = ?, started = ?, title = ?, max = ? WHERE id = ?')
        ->execute([$map, json_encode($params), $started, $title, $max, $roomId]);
}

function flyUpsertPlayer(PDO $db, int $userId, string $name, int $roomId, int $now): void
{
    // Слот (точка спавна) сохраняем при обновлении в той же комнате;
    // при входе/переходе — занимаем наименьший свободный.
    $cur = $db->prepare('SELECT room_id, slot FROM players WHERE user_id = ?');
    $cur->execute([$userId]);
    $row = $cur->fetch();
    if ($row && (int) $row['room_id'] === $roomId && (int) $row['slot'] >= 0) {
        $slot = (int) $row['slot'];
    } else {
        $slot = flyPickSlot($db, $roomId, $userId);
        if ($slot < 0) {
            $slot = 0;
        }
    }

    $db->prepare(
        'INSERT INTO players (user_id, name, room_id, joined_at, seen_at, slot)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           name = excluded.name, room_id = excluded.room_id,
           joined_at = excluded.joined_at, seen_at = excluded.seen_at, slot = excluded.slot'
    )->execute([$userId, $name, $roomId, $now, $now, $slot]);
}

function flyCreateRoom(PDO $db, int $userId, string $name, string $title, int $now, int $max = FLY_DEFAULT_MAX, bool $pair = false, bool $director = false, ?array $tournament = null): int
{
    if ($pair && $director) {
        $director = false;
    }
    if ($tournament !== null) {
        $pair = false;
        $director = false;
    }
    if ($title === '') {
        $title = mb_substr(
            $tournament !== null ? 'Турнир'
                : ($pair ? 'Парная гонка' : ($director ? 'Гонка с наблюдателем' : 'Игра: ' . $name)),
            0,
            60
        );
    }
    $max = $tournament !== null
        ? FLY_TOURNAMENT_MAX
        : ($pair ? FLY_PAIR_MAX : ($director ? FLY_DIRECTOR_MAX : flySanitizeMax($max)));
    $params = ['mode' => 'angle'];
    if ($tournament !== null) {
        $params['mode'] = (string) ($tournament['mode'] ?? 'angle');
        $params['race'] = (string) ($tournament['tracks'][0] ?? 'utt1');
        $params['tournament'] = $tournament;
        $params['tournamentState'] = flyTournamentInitialState($tournament);
        $params['rated'] = 0;
    } elseif ($pair) {
        $params['pair'] = true;
        $params['race'] = 'utt1';
    } elseif ($director) {
        $params['director'] = true;
        $params['racersMax'] = FLY_DIRECTOR_RACERS;
        $params['race'] = 'utt1';
    }
    $db->prepare(
        'INSERT INTO rooms (title, map, params, host_user_id, started, max, created_at)
         VALUES (?, ?, ?, ?, 0, ?, ?)'
    )->execute([$title, 'meadow', json_encode($params), $userId, $max, $now]);
    $roomId = (int) $db->lastInsertId();
    flyUpsertPlayer($db, $userId, $name, $roomId, $now);
    return $roomId;
}

/** @return array{ok:bool,room_id?:int,error?:string,code?:int} */
function flyJoinRoom(PDO $db, int $userId, string $name, int $roomId, int $now): array
{
    $room = flyRoomRow($db, $roomId);
    if (!$room) {
        return ['ok' => false, 'error' => 'Комната не найдена', 'code' => 404];
    }

    $cur = $db->prepare('SELECT room_id FROM players WHERE user_id = ?');
    $cur->execute([$userId]);
    $curRoom = $cur->fetchColumn();
    if ($curRoom !== false && (int) $curRoom === $roomId) {
        $db->prepare('UPDATE players SET name = ?, seen_at = ? WHERE user_id = ?')->execute([$name, $now, $userId]);
        return ['ok' => true, 'room_id' => $roomId];
    }

    // В pair/director после старта пускаем только стартовый состав: это
    // возврат после F5/обрыва, а не вход нового гонщика в чужой заезд.
    $params = json_decode((string) $room['params'], true);
    if ((!empty($params['pair']) || !empty($params['director']))
        && (int) $room['started'] === 1) {
        $allowed = false;
        foreach ((array) ($params['roster'] ?? []) as $p) {
            if (is_array($p) && (int) ($p['user_id'] ?? $p['id'] ?? 0) === $userId) {
                $allowed = true;
                break;
            }
        }
        if (!$allowed) {
            return ['ok' => false, 'error' => 'Гонка уже идёт', 'code' => 409];
        }
    }
    /* Турнир на сайте: после старта пускаем только тех, кто был в стартовом
       составе (переподключение/обновление страницы). Новых участников — нет. */
    if (!empty($params['tournament']) && (int) $room['started'] === 1) {
        $allowed = false;
        foreach ((array) ($params['roster'] ?? []) as $p) {
            if (is_array($p) && (int) ($p['user_id'] ?? $p['id'] ?? 0) === $userId) {
                $allowed = true;
                break;
            }
        }
        if (!$allowed) {
            return ['ok' => false, 'error' => 'Турнир уже идёт', 'code' => 409];
        }
    }

    $cnt = $db->prepare('SELECT COUNT(*) FROM players WHERE room_id = ?');
    $cnt->execute([$roomId]);
    if ((int) $cnt->fetchColumn() >= (int) $room['max']) {
        return ['ok' => false, 'error' => 'Комната заполнена', 'code' => 409];
    }

    if ($curRoom !== false) {
        flyRemovePlayer($db, $userId, (int) $curRoom, $now);
    }
    flyUpsertPlayer($db, $userId, $name, $roomId, $now);
    flyEnsureHost($db, $roomId);
    /* Админ-наблюдатель pair/director возвращается после F5 и снова получает
       роль хоста; иначе комната осталась бы без наблюдателя. */
    if ((!empty($params['pair']) || !empty($params['director']))
        && (int) ($params['hostAtStart'] ?? 0) === $userId) {
        $db->prepare('UPDATE rooms SET host_user_id = ? WHERE id = ?')->execute([$userId, $roomId]);
    }
    return ['ok' => true, 'room_id' => $roomId];
}

/** Убрать игрока из комнаты; переназначить хоста; удалить пустую комнату. */
function flyRemovePlayer(PDO $db, int $userId, int $roomId, int $now): void
{
    $db->prepare('DELETE FROM players WHERE user_id = ? AND room_id = ?')->execute([$userId, $roomId]);
    flyEnsureHost($db, $roomId);
    $cnt = $db->prepare('SELECT COUNT(*) FROM players WHERE room_id = ?');
    $cnt->execute([$roomId]);
    if ((int) $cnt->fetchColumn() === 0) {
        $db->prepare('DELETE FROM rooms WHERE id = ?')->execute([$roomId]);
    }
}
