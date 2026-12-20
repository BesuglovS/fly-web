<?php
declare(strict_types=1);

/**
 * Общие помощники архива результатов: токен синхронизации, валидация
 * событий, вставка с защитой от дублей. Elo пересчитывается в rating.php.
 */

require_once __DIR__ . '/replays.php';

function flyResultsToken(): string
{
    $token = getenv('FLY_RESULTS_TOKEN');
    if (is_string($token) && trim($token) !== '') {
        return trim($token);
    }
    $file = FlyDb::dataDir() . DIRECTORY_SEPARATOR . 'results_token';
    if (is_file($file)) {
        $text = @file_get_contents($file);
        if (is_string($text) && trim($text) !== '') {
            return trim($text);
        }
    }
    return '';
}

function flyResultsRequireToken(): void
{
    $expected = flyResultsToken();
    if ($expected === '') {
        flyFail('Результаты не настроены на сервере', 503);
    }
    $header = (string) ($_SERVER['HTTP_AUTHORIZATION'] ?? '');
    $given = '';
    if (stripos($header, 'Bearer ') === 0) {
        $given = trim(substr($header, 7));
    } elseif (isset($_SERVER['HTTP_X_FLY_SYNC_TOKEN'])) {
        $given = trim((string) $_SERVER['HTTP_X_FLY_SYNC_TOKEN']);
    }
    if ($given === '' || !hash_equals($expected, $given)) {
        flyFail('Forbidden', 403);
    }
}

/**
 * Нижняя граница времени события: результаты старше неё получены на старой
 * физике и не принимаются из синхронизации. 0 — ограничения нет.
 *
 * Источник истины — таблица settings (обновляется в транзакции purge).
 * FLY_RESULTS_MIN_TS и legacy-файл data/results_min_ts поддерживаются как
 * ДОПОЛНИТЕЛЬНЫЕ минимумы: берётся максимум, поэтому более низкая env-граница
 * не может «откатить» уже сохранённую (BE-02).
 */
function flyResultsMinFinishedAt(?PDO $db = null): int
{
    $stored = 0;
    try {
        $conn = $db ?? FlyDb::getInstance();
        $stored = (int) flySettingsGet($conn, 'results_min_ts', '0');
    } catch (Throwable $e) {
        $stored = 0;
    }
    $env = getenv('FLY_RESULTS_MIN_TS');
    $envTs = is_string($env) ? (int) trim($env) : 0;
    $fileTs = 0;
    $file = FlyDb::dataDir() . DIRECTORY_SEPARATOR . 'results_min_ts';
    if (is_file($file)) {
        $text = @file_get_contents($file);
        $fileTs = (int) trim((string) $text);
    }
    return max($stored, $envTs > 0 ? $envTs : 0, $fileTs > 0 ? $fileTs : 0);
}

/** Сохранить границу (монотонно, внутри транзакции purge). */
function flyResultsSetMinFinishedAt(PDO $db, int $ts): int
{
    if ($ts <= 0) {
        return (int) flySettingsGet($db, 'results_min_ts', '0');
    }
    $stored = (int) flySettingsGet($db, 'results_min_ts', '0');
    if ($ts > $stored) {
        flySettingsSet($db, 'results_min_ts', (string) $ts);
        return $ts;
    }
    return $stored;
}

/** Значение из таблицы settings (пустая строка/0, если ключа нет). */
function flySettingsGet(PDO $db, string $key, string $default = ''): string
{
    $stmt = $db->prepare('SELECT value FROM settings WHERE key = ?');
    $stmt->execute([$key]);
    $value = $stmt->fetchColumn();
    return $value === false ? $default : (string) $value;
}

/** Записать значение в settings (UPSERT). */
function flySettingsSet(PDO $db, string $key, string $value, ?int $now = null): void
{
    $db->prepare(
        'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
    )->execute([$key, $value, $now ?? time()]);
}

/**
 * Одноразовый «замок» в settings: true — ключ заняли мы (только что вставили),
 * false — он уже занят. Вызывать внутри BEGIN IMMEDIATE: вставка и приём
 * результата должны быть в одной транзакции (BE-01).
 */
function flySettingsClaim(PDO $db, string $key, string $value = '1', ?int $now = null): bool
{
    $stmt = $db->prepare('INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, ?)');
    $stmt->execute([$key, $value, $now ?? time()]);
    return $stmt->rowCount() > 0;
}

/** Нормализованное имя для поиска: схлопнутые пробелы + нижний регистр. */
function flyResultsNameNorm(string $name): string
{
    $name = preg_replace('/\s+/u', ' ', trim($name)) ?? trim($name);
    return mb_strtolower($name, 'UTF-8');
}

/**
 * Строгий разбор календарной даты/времени (purge, фильтры): проверяем
 * компоненты (checkdate + диапазоны), а не только форму строки. Иначе
 * 2026-02-31 через strtotime() превращался в март и «confirm: PURGE» с
 * опечаткой удалял лишние дни (BE-07).
 *
 * Принимает Y-m-d, Y-m-dTH:i[:s][Z|±hh:mm], Y-m-d H:i[:s].
 * Без зоны — локальный пояс (FLY_TZ). null — некорректная дата.
 */
function flyResultsParseTimestamp(string $raw): ?int
{
    $raw = trim($raw);
    if ($raw === '') {
        return null;
    }
    $re = '/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(Z|[+-]\d{2}:\d{2})?)?$/';
    if (!preg_match($re, $raw, $m)) {
        return null;
    }
    $year = (int) $m[1];
    $month = (int) $m[2];
    $day = (int) $m[3];
    if (!checkdate($month, $day, $year)) {
        return null;
    }
    $hour = isset($m[4]) && $m[4] !== '' ? (int) $m[4] : 0;
    $minute = isset($m[5]) && $m[5] !== '' ? (int) $m[5] : 0;
    $second = isset($m[6]) && $m[6] !== '' ? (int) $m[6] : 0;
    if ($hour > 23 || $minute > 59 || $second > 59) {
        return null;
    }
    $zone = isset($m[7]) ? (string) $m[7] : '';
    $stamp = sprintf('%04d-%02d-%02dT%02d:%02d:%02d', $year, $month, $day, $hour, $minute, $second);
    if ($zone !== '') {
        $stamp .= strtoupper($zone) === 'Z' ? 'Z' : $zone;
    }
    try {
        $dt = new DateTimeImmutable($stamp);
    } catch (Throwable $e) {
        return null;
    }
    /* Round-trip: DateTime молча переносит несуществующее время, поэтому
       сверяем компоненты ещё раз. */
    if ($dt->format('Y-m-d') !== sprintf('%04d-%02d-%02d', $year, $month, $day)
        || $dt->format('H:i:s') !== sprintf('%02d:%02d:%02d', $hour, $minute, $second)) {
        return null;
    }
    return $dt->getTimestamp();
}

function flyResultsBool($v): bool
{
    return !empty($v);
}

function flyResultsInt($v, int $min, int $max, int $default = 0): int
{
    $n = (int) $v;
    if ($n < $min || $n > $max) {
        return $default;
    }
    return $n;
}

function flyResultsFloat($v, ?float $default = null): ?float
{
    if ($v === null || $v === '') {
        return $default;
    }
    $n = (float) $v;
    if (!is_finite($n)) {
        return $default;
    }
    return $n;
}

function flyResultsSanitizeKey(string $key): string
{
    $key = preg_replace('/[^A-Za-z0-9:_\-.]/u', '', $key) ?? '';
    return mb_substr($key, 0, 160);
}

/**
 * Дополнить строки отчёта гонщиками, зафиксированными на старте, но не
 * присланными хостом: они получают DNF. Иначе место/Elo считались бы по
 * неполному составу, а участник бесследно исчезал из истории.
 *
 * @param array<int,array<string,mixed>> $rows
 * @param array<int,array<string,mixed>> $roster
 * @return array<int,array<string,mixed>>
 */
function flyResultsCompleteRoster(array $rows, array $roster): array
{
    $seen = [];
    foreach ($rows as $row) {
        $uid = (int) ($row['user_id'] ?? 0);
        if ($uid > 0) {
            $seen[$uid] = true;
        }
    }
    foreach ($roster as $uid => $info) {
        $uid = (int) $uid;
        if ($uid <= 0 || isset($seen[$uid]) || !is_array($info)) {
            continue;
        }
        if (($info['role'] ?? 'racer') === 'spectator') {
            continue;
        }
        $name = trim((string) ($info['name'] ?? ''));
        $rows[] = [
            'user_id' => $uid,
            'name' => $name !== '' ? $name : ('Участник ' . $uid),
            'class_name' => mb_substr(trim((string) ($info['class_name'] ?? '')), 0, 60),
            'place' => 0,
            'fin' => null,
            'time' => 0.0,
            'prog' => 0,
            'done' => 0,
            'failed' => 1,
            'points' => 0,
        ];
    }
    return $rows;
}

/** Все параметры сборки БПЛА из сырого массива (пустая строка — не указан). */
function flyResultsBuildFields(array $raw): array
{
    return [
        'model' => flySanitizeDrone((string) ($raw['model'] ?? '')),
        'motor' => flySanitizeMotor((string) ($raw['motor'] ?? '')),
        'prop' => flySanitizeProp((string) ($raw['prop'] ?? '')),
        'battery' => flySanitizeBattery((string) ($raw['battery'] ?? '')),
    ];
}

/**
 * Нормализация события из синхронизации релея.
 * @return array{event:?array,error:string}
 */
function flyResultsNormalizeEvent(array $raw): array
{
    $key = flyResultsSanitizeKey((string) ($raw['key'] ?? ''));
    if ($key === '') {
        return ['event' => null, 'error' => 'empty key'];
    }
    $source = (string) ($raw['source'] ?? 'comp');
    if ($source !== 'comp') {
        return ['event' => null, 'error' => 'unsupported source'];
    }
    if (!is_array($raw['rows'] ?? null) || count($raw['rows']) < 1 || count($raw['rows']) > 64) {
        return ['event' => null, 'error' => 'bad rows'];
    }
    $track = (string) ($raw['track'] ?? '');
    if (!in_array($track, FLY_RACES, true)) {
        return ['event' => null, 'error' => 'bad track'];
    }
    $mode = (string) ($raw['mode'] ?? 'angle') === 'acro' ? 'acro' : 'angle';
    $build = flyResultsBuildFields($raw);
    /* format читаем один раз с ?? — раньше при отсутствующем поле ветка
       «in_array(default)» обращалась к $raw['format'] и давала warning. */
    $formatRaw = (string) ($raw['format'] ?? 'heats');
    $format = in_array($formatRaw, ['heats', 'olympic', 'points', 'race'], true) ? $formatRaw : 'heats';
    /* Время финиша проверяем по нормативам трассы и здесь: ingest принимает
       события с релея (sync-токен), но релей — обычная машина в классе, и
       подделанный fin не должен попадать в рейтинг/доску рекордов. */
    $minFin = flyRaceMinTime($track);
    $maxFin = flyRaceMaxTime($track);
    $rows = [];
    $seen = [];
    $rowBuilds = [];
    foreach ($raw['rows'] as $r) {
        if (!is_array($r)) {
            continue;
        }
        $uid = (int) ($r['user_id'] ?? $r['sid'] ?? 0);
        if ($uid <= 0 || isset($seen[$uid])) {
            continue;
        }
        $seen[$uid] = true;
        $done = flyResultsBool($r['done'] ?? false) ? 1 : 0;
        /* is_finite + разумный максимум: (float)"INF"/1e300 ломали проверку
           fin > time + 1, а в SQLite огромное время читалось как 0. */
        $time = flyResultsFloat($r['time'] ?? null, 0.0) ?? 0.0;
        if ($time < 0) {
            $time = 0.0;
        }
        if ($time > $maxFin + 60) {
            $time = $maxFin + 60;
        }
        $fin = flyResultsFloat($r['fin'] ?? null, null);
        $prog = flyResultsInt($r['prog'] ?? 0, 0, 1000, 0);
        if ($done) {
            if ($fin === null) {
                $fin = $time;
            }
            $needGates = flyRaceGateCount($track);
            if ($fin < $minFin || $fin > $maxFin || $fin > $time + 1.0
                || ($needGates > 0 && $prog < $needGates)) {
                $done = 0;
                $fin = null;
            }
        } else {
            $fin = null;
        }
        /* Инвариант: done=1 ⇒ failed=0, done=0 ⇒ failed=1. */
        $failed = $done ? 0 : 1;
        $rowBuild = flyResultsBuildFields($r);
        foreach ($rowBuild as $field => $value) {
            if ($value !== '') {
                $rowBuilds[$field][$value] = true;
            }
        }
        $rows[] = [
            'user_id' => $uid,
            'name' => mb_substr(trim((string) ($r['name'] ?? '')), 0, FLY_NAME_MAX),
            'class_name' => mb_substr(trim((string) ($r['class_name'] ?? $r['className'] ?? '')), 0, 60),
            'model' => $rowBuild['model'],
            'motor' => $rowBuild['motor'],
            'prop' => $rowBuild['prop'],
            'battery' => $rowBuild['battery'],
            'place' => flyResultsInt($r['place'] ?? 0, 1, 64, 0),
            'fin' => $fin,
            'time' => $time,
            'prog' => $prog,
            'done' => $done,
            'failed' => $failed,
            'points' => flyResultsInt($r['points'] ?? 0, 0, 100, 0),
        ];
    }
    if (!$rows) {
        return ['event' => null, 'error' => 'no valid rows'];
    }
    $defaults = flyDefaultBuild();
    foreach (['model', 'motor', 'prop', 'battery'] as $field) {
        if ($build[$field] === '' && count($rowBuilds[$field] ?? []) === 1) {
            $build[$field] = (string) array_key_first($rowBuilds[$field]);
        }
        if ($build[$field] === '' && count($rowBuilds[$field] ?? []) === 0) {
            $build[$field] = $defaults[$field];
        }
        if ($build[$field] !== '') {
            foreach ($rows as &$row) {
                if ($row[$field] === '') {
                    $row[$field] = $build[$field];
                }
            }
            unset($row);
        }
    }
    $finishedAt = (int) ($raw['finishedAt'] ?? time());
    if ($finishedAt > 4000000000) {
        $finishedAt = (int) floor($finishedAt / 1000);
    }
    /* 0/1970 и далёкое будущее ломают порядок Elo (событие встаёт первым или
       последним и вызывает полный пересчёт на каждом батче). */
    if ($finishedAt <= 0 || $finishedAt > time() + 300) {
        return ['event' => null, 'error' => 'bad finishedAt'];
    }
    return ['event' => [
        'key' => $key,
        'source' => 'comp',
        'comp_id' => mb_substr((string) ($raw['compId'] ?? ''), 0, 80),
        'room_id' => 0,
        'title' => mb_substr(trim((string) ($raw['title'] ?? '')), 0, 80),
        'class_id' => mb_substr(trim((string) ($raw['classId'] ?? '')), 0, 40),
        'class_name' => mb_substr(trim((string) ($raw['className'] ?? '')), 0, 60),
        'track' => $track,
        'mode' => $mode,
        'model' => $build['model'],
        'motor' => $build['motor'],
        'prop' => $build['prop'],
        'battery' => $build['battery'],
        'format' => $format,
        /* Рейтинговый заезд обязан иметь хотя бы один финиш (RAT-01). */
        'rated' => (flyResultsBool($raw['rated'] ?? false)
            && (bool) array_filter($rows, static fn(array $r): bool => empty($r['failed']))) ? 1 : 0,
        'heat_id' => flyResultsInt($raw['heatId'] ?? 0, 0, 1000000000, 0),
        'round' => flyResultsInt($raw['round'] ?? 0, 0, 1000, 0),
        'label' => mb_substr(trim((string) ($raw['label'] ?? '')), 0, 40),
        'finished_at' => $finishedAt,
        'reason' => mb_substr(trim((string) ($raw['reason'] ?? '')), 0, 40),
        'rows' => $rows,
    ], 'error' => ''];
}

/** @return array{status:string,event_id:int} */
function flyResultsInsertEvent(PDO $db, array $event): array
{
    $chk = $db->prepare('SELECT id FROM race_events WHERE record_key = ?');
    $chk->execute([$event['key']]);
    $existing = $chk->fetchColumn();
    if ($existing !== false) {
        return ['status' => 'duplicate', 'event_id' => (int) $existing];
    }
    $defaults = flyDefaultBuild();
    foreach ($defaults as $field => $fallback) {
        if ((string) ($event[$field] ?? '') === '') {
            $event[$field] = $fallback;
        }
    }
    $db->prepare(
        'INSERT INTO race_events (record_key, source, room_id, comp_id, title, class_id,
            class_name, track, mode, model, motor, prop, battery, format, rated, finished_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )->execute([
        $event['key'],
        $event['source'],
        (int) ($event['room_id'] ?? 0),
        $event['comp_id'],
        $event['title'],
        $event['class_id'],
        $event['class_name'],
        $event['track'],
        $event['mode'],
        (string) ($event['model'] ?? ''),
        (string) ($event['motor'] ?? ''),
        (string) ($event['prop'] ?? ''),
        (string) ($event['battery'] ?? ''),
        $event['format'],
        (int) $event['rated'],
        (int) $event['finished_at'],
        time(),
    ]);
    $eventId = (int) $db->lastInsertId();
    $ins = $db->prepare(
        'INSERT OR IGNORE INTO race_rows (event_id, user_id, name, name_norm, class_name,
            model, motor, prop, battery, place, fin, time, prog, done, failed, points)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    );
    foreach ($event['rows'] as $row) {
        $done = !empty($row['done']) ? 1 : 0;
        /* Инвариант держим и здесь: ingest/report уже нормализуют, но это
           последняя точка записи строк результата (BE-06). */
        $failed = $done ? 0 : 1;
        foreach ($defaults as $field => $fallback) {
            if ((string) ($row[$field] ?? '') === '') {
                $row[$field] = (string) ($event[$field] ?? '') !== '' ? (string) $event[$field] : $fallback;
            }
        }
        $ins->execute([
            $eventId,
            (int) $row['user_id'],
            (string) $row['name'],
            flyResultsNameNorm((string) $row['name']),
            (string) $row['class_name'],
            (string) ($row['model'] ?? $event['model'] ?? ''),
            (string) ($row['motor'] ?? $event['motor'] ?? ''),
            (string) ($row['prop'] ?? $event['prop'] ?? ''),
            (string) ($row['battery'] ?? $event['battery'] ?? ''),
            (int) $row['place'],
            $row['fin'] === null ? null : (float) $row['fin'],
            (float) $row['time'],
            (int) $row['prog'],
            $done,
            $failed,
            (int) $row['points'],
        ]);
    }
    return ['status' => 'accepted', 'event_id' => $eventId];
}

function flyResultsEventRows(PDO $db, int $eventId): array
{
    $rowStmt = $db->prepare(
        'SELECT user_id, name, class_name, model, motor, prop, battery, place, fin, time, prog, done, failed,
                points, rating_before, rating_after, rating_delta
         FROM race_rows WHERE event_id = ? ORDER BY place ASC, id ASC'
    );
    $rowStmt->execute([$eventId]);
    $rows = [];
    foreach ($rowStmt->fetchAll() as $r) {
        $rows[] = [
            'user_id' => (int) $r['user_id'],
            'name' => (string) $r['name'],
            'class_name' => (string) $r['class_name'],
            'model' => (string) ($r['model'] ?? ''),
            'motor' => (string) ($r['motor'] ?? ''),
            'prop' => (string) ($r['prop'] ?? ''),
            'battery' => (string) ($r['battery'] ?? ''),
            'place' => (int) $r['place'],
            'fin' => $r['fin'] === null ? null : (float) $r['fin'],
            'time' => (float) $r['time'],
            'prog' => (int) $r['prog'],
            'done' => (bool) $r['done'],
            'failed' => (bool) $r['failed'],
            'points' => (int) $r['points'],
            'rating_before' => (float) $r['rating_before'],
            'rating_after' => (float) $r['rating_after'],
            'rating_delta' => (float) $r['rating_delta'],
        ];
    }
    return $rows;
}

/** Полная история с фильтрами и пагинацией (только администратор). */
function flyResultsAdminQuery(PDO $db, array $filters): array
{
    $where = [];
    $params = [];

    $class = trim((string) ($filters['class'] ?? ''));
    if ($class !== '') {
        /* Как на доске рекордов: класс берём из строки участника, а если там
           пусто — из события. Смешанный по классам заезд иначе не находился. */
        $where[] = "EXISTS (SELECT 1 FROM race_rows rr
                              WHERE rr.event_id = e.id
                                AND COALESCE(NULLIF(rr.class_name, ''), e.class_name) = :class)";
        $params[':class'] = $class;
    }
    $track = trim((string) ($filters['track'] ?? ''));
    if ($track !== '' && in_array($track, FLY_RACES, true)) {
        $where[] = 'e.track = :track';
        $params[':track'] = $track;
    }
    $model = trim((string) ($filters['model'] ?? ''));
    if ($model === '__none__') {
        $where[] = "e.model = '' AND NOT EXISTS (SELECT 1 FROM race_rows rm
            WHERE rm.event_id = e.id AND rm.model <> '')";
    } elseif (in_array($model, FLY_DRONES, true)) {
        $where[] = "(e.model = :model OR EXISTS (SELECT 1 FROM race_rows rm
            WHERE rm.event_id = e.id AND rm.model = :model))";
        $params[':model'] = $model;
    }
    $rated = (string) ($filters['rated'] ?? '');
    if ($rated === '0' || $rated === '1') {
        $where[] = 'e.rated = :rated';
        $params[':rated'] = (int) $rated;
    }
    $source = trim((string) ($filters['source'] ?? ''));
    if (in_array($source, ['comp', 'net'], true)) {
        $where[] = 'e.source = :source';
        $params[':source'] = $source;
    }
    $from = trim((string) ($filters['from'] ?? ''));
    if ($from !== '') {
        $ts = strtotime($from . ' 00:00:00');
        if ($ts !== false) {
            $where[] = 'e.finished_at >= :from';
            $params[':from'] = (int) $ts;
        }
    }
    $to = trim((string) ($filters['to'] ?? ''));
    if ($to !== '') {
        $ts = strtotime($to . ' 23:59:59');
        if ($ts !== false) {
            $where[] = 'e.finished_at <= :to';
            $params[':to'] = (int) $ts;
        }
    }
    $q = trim((string) ($filters['q'] ?? ''));
    if ($q !== '') {
        /* Поиск по нормализованному имени: SQLite LIKE не делает Unicode
           case-fold, поэтому «иван» не находил «Иван» (BE-08). */
        $like = '%' . str_replace(['\\', '%', '_'], ['\\\\', '\\%', '\\_'], flyResultsNameNorm($q)) . '%';
        $where[] = "EXISTS (SELECT 1 FROM race_rows rq
                              WHERE rq.event_id = e.id
                                AND COALESCE(NULLIF(rq.name_norm, ''), rq.name) LIKE :q ESCAPE '\\')";
        $params[':q'] = $like;
    }

    $whereSql = $where ? ('WHERE ' . implode(' AND ', $where)) : '';
    $countStmt = $db->prepare('SELECT COUNT(*) FROM race_events e ' . $whereSql);
    foreach ($params as $key => $value) {
        $countStmt->bindValue($key, $value, is_int($value) ? PDO::PARAM_INT : PDO::PARAM_STR);
    }
    $countStmt->execute();
    $total = (int) $countStmt->fetchColumn();

    $per = (int) ($filters['per'] ?? 25);
    if (!in_array($per, [25, 50, 100], true)) {
        $per = 25;
    }
    $pages = max(1, (int) ceil($total / $per));
    $page = max(1, min($pages, (int) ($filters['page'] ?? 1)));
    $offset = ($page - 1) * $per;

    $stmt = $db->prepare(
        'SELECT e.* FROM race_events e ' . $whereSql .
        ' ORDER BY e.finished_at DESC, e.id DESC LIMIT :limit OFFSET :offset'
    );
    foreach ($params as $key => $value) {
        $stmt->bindValue($key, $value, is_int($value) ? PDO::PARAM_INT : PDO::PARAM_STR);
    }
    $stmt->bindValue(':limit', $per, PDO::PARAM_INT);
    $stmt->bindValue(':offset', $offset, PDO::PARAM_INT);
    $stmt->execute();

    $eventRows = $stmt->fetchAll();
    $eventKeys = [];
    foreach ($eventRows as $e) {
        $eventKeys[] = (string) $e['record_key'];
    }
    $replayIndex = flyReplaysEventIndex($db, $eventKeys);
    $events = [];
    foreach ($eventRows as $e) {
        $replayId = $replayIndex[(string) $e['record_key']] ?? '';
        $events[] = [
            'key' => (string) $e['record_key'],
            'source' => (string) $e['source'],
            'room_id' => (int) $e['room_id'],
            'comp_id' => (string) $e['comp_id'],
            'title' => (string) $e['title'],
            'class_id' => (string) $e['class_id'],
            'class_name' => (string) $e['class_name'],
            'track' => (string) $e['track'],
            'mode' => (string) $e['mode'],
            'model' => (string) ($e['model'] ?? ''),
            'motor' => (string) ($e['motor'] ?? ''),
            'prop' => (string) ($e['prop'] ?? ''),
            'battery' => (string) ($e['battery'] ?? ''),
            'format' => (string) $e['format'],
            'rated' => (bool) $e['rated'],
            'finished_at' => (int) $e['finished_at'],
            'replayId' => $replayId,
            'rows' => flyResultsEventRows($db, (int) $e['id']),
        ];
    }

    $classes = [];
    foreach ($db->query("SELECT DISTINCT class_name FROM race_events WHERE class_name <> '' ORDER BY class_name")->fetchAll(PDO::FETCH_COLUMN) as $c) {
        $classes[] = (string) $c;
    }
    $tracks = [];
    foreach ($db->query("SELECT DISTINCT track FROM race_events WHERE track <> '' ORDER BY track")->fetchAll(PDO::FETCH_COLUMN) as $t) {
        $tracks[] = (string) $t;
    }
    $sources = [];
    foreach ($db->query("SELECT DISTINCT source FROM race_events ORDER BY source")->fetchAll(PDO::FETCH_COLUMN) as $s) {
        $sources[] = (string) $s;
    }

    return [
        'total' => $total,
        'page' => $page,
        'per' => $per,
        'pages' => $pages,
        'events' => $events,
        'facets' => [
            'classes' => $classes,
            'tracks' => $tracks,
            'models' => FLY_DRONES,
            'motors' => FLY_MOTORS,
            'props' => FLY_PROPS,
            'batteries' => FLY_BATTERIES,
            'sources' => $sources,
        ],
    ];
}

/* ─── доска рекордов трасс ─────────────────────────────────────────────
   Объединяет личные рекорды одиночных полётов (solo_records) и результаты
   соревнований (race_events/race_rows). Наружу отдаёт лучший результат
   каждого пилота на трассе в каждом режиме, сгруппированный по трассе и
   режиму. Фильтры: тип (одиночный/тренировка/рейтинг), трасса, режим,
   класс, имя и даты. */

/** Основной класс из названия группы auth-web: «7 В1» → «7 В». */
function flyResultsMainClassName(string $name): string
{
    $raw = preg_replace('/\s+/u', ' ', trim($name)) ?? '';
    if ($raw === '') {
        return '';
    }
    if (preg_match('/^(\d{1,2})\s*([A-Za-zА-Яа-яЁё])\s*\d+$/u', $raw, $m)) {
        return $m[1] . ' ' . mb_strtoupper($m[2]);
    }
    return $raw;
}

/**
 * Классы участников по данным auth-web (группы + членство).
 * Возвращает [user_id => основной класс]. При недоступности портала — null,
 * чтобы вызывающий код мог отличить сбой от «класса нет» и оставить
 * сохранённое значение.
 * @param array<int,int> $userIds
 * @param bool $force Обновить справочники из auth-web, минуя кэш сессии
 * @return array<int,string>|null
 */
function flyResultsClassNamesLive(array $userIds, bool $force = false): ?array
{
    $ids = [];
    foreach ($userIds as $id) {
        $id = (int) $id;
        if ($id > 0) {
            $ids[$id] = true;
        }
    }
    if (!$ids) {
        return [];
    }
    $groups = AuthClient::getGroups($force);
    if (!is_array($groups)) {
        return null;
    }
    $members = AuthClient::getMemberships($force);
    if (!is_array($members)) {
        return null;
    }
    $nameById = [];
    foreach ($groups as $group) {
        if (!is_array($group)) {
            continue;
        }
        $gid = (string) ($group['id'] ?? '');
        $name = trim((string) ($group['name'] ?? ''));
        if ($gid !== '' && $name !== '') {
            $nameById[$gid] = $name;
        }
    }
    $out = [];
    foreach ($members as $member) {
        if (!is_array($member)) {
            continue;
        }
        $uid = (int) ($member['user_id'] ?? 0);
        if ($uid <= 0 || !isset($ids[$uid])) {
            continue;
        }
        $gid = (string) ($member['group_id'] ?? '');
        $name = $nameById[$gid] ?? '';
        if ($name === '') {
            continue;
        }
        /* В auth-web кроме классов есть служебные группы — берём только
           названия, начинающиеся с номера класса («7 В», «10 А»). */
        if (!preg_match('/^\d{1,2}\s*[A-Za-zА-Яа-яЁё]/u', $name)) {
            continue;
        }
        $main = flyResultsMainClassName($name);
        if ($main === '') {
            continue;
        }
        /* Если ученик в нескольких группах — оставляем более короткий
           основной класс («7 В» вместо «7 В2»). */
        if (!isset($out[$uid]) || mb_strlen($main) < mb_strlen($out[$uid])) {
            $out[$uid] = $main;
        }
    }
    return $out;
}

/**
 * Классы участников по данным auth-web; при недоступности портала — [].
 * @param array<int,int> $userIds
 * @return array<int,string>
 */
function flyResultsClassNames(array $userIds): array
{
    return flyResultsClassNamesLive($userIds) ?? [];
}

/**
 * Подставить актуальные классы из auth-web в строки рейтинга/результатов.
 * В архиве хранится класс на момент заезда, а ученика могли перевести в другой
 * класс — в рейтинге должен быть актуальный. null (портал недоступен) оставляет
 * сохранённые значения нетронутыми.
 * @param array<int,array<string,mixed>> $rows
 * @param array<int,string>|null $classMap
 * @return array<int,array<string,mixed>>
 */
function flyResultsApplyClassMap(array $rows, ?array $classMap): array
{
    if ($classMap === null) {
        return $rows;
    }
    foreach ($rows as &$row) {
        $uid = (int) ($row['user_id'] ?? 0);
        if ($uid > 0) {
            $row['class_name'] = (string) ($classMap[$uid] ?? '');
        }
    }
    unset($row);
    return $rows;
}

/**
 * Разрешение на принудительное (мимо кэша портала) обновление справочников
 * классов не чаще раза в $minIntervalSec секунд на всю БД.
 *
 * Раньше leaderboard.php форсировал обновление на каждый запрос: два
 * синхронных HTTP-вызова к auth-web на каждый рейтинг (нагрузочная
 * амлификация и связка задержки рейтинга с доступностью портала).
 */
function flyResultsForceClassRefreshAllowed(PDO $db, int $minIntervalSec = 30): bool
{
    if ($minIntervalSec <= 0) {
        return true;
    }
    /* Сначала обычное чтение без write-lock: throttle истёк в 29 из 30 секунд,
       и рейтинг не должен открывать BEGIN IMMEDIATE на каждый GET (BE-10). */
    try {
        $stmt = $db->prepare("SELECT value FROM settings WHERE key = 'classes_refresh_at'");
        $stmt->execute();
        $last = (int) ($stmt->fetchColumn() ?: 0);
        if ($last > 0 && (time() - $last) < $minIntervalSec) {
            return false;
        }
    } catch (Throwable $e) {
        return false;
    }
    try {
        return FlyDb::immediateTxn($db, static function (PDO $db) use ($minIntervalSec): bool {
            $now = time();
            $stmt = $db->prepare("SELECT value FROM settings WHERE key = 'classes_refresh_at'");
            $stmt->execute();
            $last = (int) ($stmt->fetchColumn() ?: 0);
            if ($last > 0 && ($now - $last) < $minIntervalSec) {
                return false;
            }
            $db->prepare(
                "INSERT INTO settings (key, value, updated_at) VALUES ('classes_refresh_at', ?, ?)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
            )->execute([(string) $now, $now]);
            return true;
        });
    } catch (Throwable $e) {
        return false;
    }
}

/**
 * Подставить актуальные классы из auth-web в строки рейтинга.
 * @param array<int,array<string,mixed>> $rows
 * @param bool $force Обновить справочники из auth-web, минуя кэш сессии
 * @return array<int,array<string,mixed>>
 */
function flyResultsApplyLiveClasses(array $rows, bool $force = false): array
{
    $ids = [];
    foreach ($rows as $row) {
        $uid = (int) ($row['user_id'] ?? 0);
        if ($uid > 0) {
            $ids[$uid] = true;
        }
    }
    if (!$ids) {
        return $rows;
    }
    return flyResultsApplyClassMap($rows, flyResultsClassNamesLive(array_keys($ids), $force));
}

/**
 * Записать личный рекорд одиночного полёта. Новое время становится лучшим
 * только если оно строго меньше; число попыток увеличивается всегда.
 *
 * Условие улучшения ОДНО и используется и в PHP, и в SQL: раньше PHP считал
 * улучшением time < previous - 0.005, а SQL обновлял при любом уменьшении.
 * На 40.004 → 39.999 сохранялось новое время, но старые звёзды и
 * improved=false (BE-04). Допуск 0.005 остался только на доске рекордов
 * (приоритет типа при равном времени), а не в факте рекорда.
 * @return array{best:float,previous:?float,improved:bool,attempts:int,stars:int}
 */
function flyResultsSoloUpsert(
    PDO $db,
    int $userId,
    string $name,
    string $className,
    string $track,
    string $mode,
    float $time,
    int $stars,
    int $now,
    string $model = '',
    string $motor = '',
    string $prop = '',
    string $battery = ''
): array {
    $model = flySanitizeDrone($model);
    $motor = flySanitizeMotor($motor);
    $prop = flySanitizeProp($prop);
    $battery = flySanitizeBattery($battery);
    $defaults = flyDefaultBuild();
    if ($model === '') {
        $model = $defaults['model'];
    }
    if ($motor === '') {
        $motor = $defaults['motor'];
    }
    if ($prop === '') {
        $prop = $defaults['prop'];
    }
    if ($battery === '') {
        $battery = $defaults['battery'];
    }
    /* SELECT + upsert + перечитка — одна транзакция: параллельные попытки
       одного пилота больше не дают неверный improved/previous в ответе (BE-09). */
    return FlyDb::immediateTxn($db, static function (PDO $db) use (
        $userId, $name, $className, $track, $mode, $time, $stars, $now,
        $model, $motor, $prop, $battery
    ): array {
    $stmt = $db->prepare(
        'SELECT time, stars, attempts FROM solo_records
         WHERE user_id = ? AND track = ? AND mode = ? AND model = ? AND motor = ? AND prop = ? AND battery = ?'
    );
    $stmt->execute([$userId, $track, $mode, $model, $motor, $prop, $battery]);
    $row = $stmt->fetch();
    $previous = $row ? (float) $row['time'] : null;
    $improved = $previous === null || $time < $previous;
    $bestStars = $row ? (int) $row['stars'] : 0;
    if ($improved) {
        $bestStars = $stars;
    }
    /* Все поля нового результата обновляются по одному и тому же условию
       excluded.time < solo_records.time: SQLite вычисляет SET-выражения по
       исходной строке, поэтому time/stars/best_at остаются согласованы. */
    $db->prepare(
        'INSERT INTO solo_records
            (user_id, name, name_norm, class_name, track, mode, model, motor, prop, battery,
             time, stars, attempts, best_at, last_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT(user_id, track, mode, model, motor, prop, battery) DO UPDATE SET
            name = CASE WHEN excluded.name <> \'\' THEN excluded.name ELSE solo_records.name END,
            name_norm = CASE WHEN excluded.name <> \'\' THEN excluded.name_norm ELSE solo_records.name_norm END,
            class_name = CASE WHEN excluded.class_name <> \'\' THEN excluded.class_name ELSE solo_records.class_name END,
            time = CASE WHEN excluded.time < solo_records.time THEN excluded.time ELSE solo_records.time END,
            stars = CASE WHEN excluded.time < solo_records.time THEN excluded.stars ELSE solo_records.stars END,
            best_at = CASE WHEN excluded.time < solo_records.time THEN excluded.best_at ELSE solo_records.best_at END,
            attempts = solo_records.attempts + 1,
            last_at = excluded.last_at'
    )->execute([
        $userId,
        $name,
        flyResultsNameNorm($name),
        $className,
        $track,
        $mode,
        $model,
        $motor,
        $prop,
        $battery,
        $time,
        $bestStars,
        $now,
        $now,
    ]);

    $chk = $db->prepare(
        'SELECT time, stars, attempts FROM solo_records
         WHERE user_id = ? AND track = ? AND mode = ? AND model = ? AND motor = ? AND prop = ? AND battery = ?'
    );
    $chk->execute([$userId, $track, $mode, $model, $motor, $prop, $battery]);
    $saved = $chk->fetch() ?: ['time' => $time, 'stars' => $bestStars, 'attempts' => ($row ? (int) $row['attempts'] : 0) + 1];
    return [
        'best' => (float) $saved['time'],
        'previous' => $previous,
        'improved' => $improved,
        'attempts' => (int) $saved['attempts'],
        'stars' => (int) $saved['stars'],
    ];
    });
}

/** Приоритет типа результата при равном времени (рейтинг важнее тренировки). */
function flyResultsKindPriority(string $kind): int
{
    return $kind === 'rated' ? 3 : ($kind === 'training' ? 2 : 1);
}

/**
 * Доска рекордов трасс. Без авторизации: данные уже публичны в истории.
 * @return array{groups:array,total:int,summary:array,facets:array}
 */
function flyResultsRecords(PDO $db, array $filters): array
{
    $kind = (string) ($filters['kind'] ?? '');
    if (!in_array($kind, ['solo', 'comp', 'training', 'rated'], true)) {
        $kind = '';
    }
    $track = (string) ($filters['track'] ?? '');
    if (!in_array($track, FLY_RACES, true)) {
        $track = '';
    }
    $mode = (string) ($filters['mode'] ?? '');
    if (!in_array($mode, ['angle', 'acro'], true)) {
        $mode = '';
    }
    $model = trim((string) ($filters['model'] ?? ''));
    $modelNone = $model === '__none__';
    if (!$modelNone && !in_array($model, FLY_DRONES, true)) {
        $model = '';
    }
    $class = trim((string) ($filters['class'] ?? ''));
    $q = trim((string) ($filters['q'] ?? ''));
    $per = (int) ($filters['per'] ?? 10);
    /* Как на релее: невалидное/большое значение зажимаем в 1…50, а не
       подменяем на 10 — иначе одна и та же доска выглядела по-разному. */
    $per = max(1, min(50, $per > 0 ? $per : 10));
    $from = trim((string) ($filters['from'] ?? ''));
    $to = trim((string) ($filters['to'] ?? ''));
    $fromTs = $from !== '' ? strtotime($from . ' 00:00:00') : false;
    $toTs = $to !== '' ? strtotime($to . ' 23:59:59') : false;

    $params = [];
    $soloWhere = ['time > 0'];
    $compWhere = ['r.done = 1', 'r.failed = 0', 'r.fin IS NOT NULL', 'r.fin > 0', "e.track <> ''"];

    if ($track !== '') {
        $soloWhere[] = 'track = :s_track';
        $compWhere[] = 'e.track = :c_track';
        $params[':s_track'] = $track;
        $params[':c_track'] = $track;
    }
    if ($mode !== '') {
        $soloWhere[] = 'mode = :s_mode';
        $compWhere[] = 'e.mode = :c_mode';
        $params[':s_mode'] = $mode;
        $params[':c_mode'] = $mode;
    }
    if ($modelNone) {
        $soloWhere[] = "model = ''";
        $compWhere[] = "COALESCE(NULLIF(r.model, ''), e.model) = ''";
    } elseif ($model !== '') {
        $soloWhere[] = 'model = :s_model';
        $compWhere[] = "COALESCE(NULLIF(r.model, ''), e.model) = :c_model";
        $params[':s_model'] = $model;
        $params[':c_model'] = $model;
    }
    if ($class !== '') {
        if ($class === '__none__') {
            $soloWhere[] = "class_name = ''";
            $compWhere[] = "COALESCE(NULLIF(r.class_name, ''), e.class_name) = ''";
        } else {
            $soloWhere[] = 'class_name = :s_class';
            $compWhere[] = "COALESCE(NULLIF(r.class_name, ''), e.class_name) = :c_class";
            $params[':s_class'] = $class;
            $params[':c_class'] = $class;
        }
    }
    if ($q !== '') {
        /* Unicode-поиск: по нормализованному имени (BE-08). COALESCE —
           совместимость со строками, у которых name_norm пуст. */
        $like = '%' . str_replace(['\\', '%', '_'], ['\\\\', '\\%', '\\_'], flyResultsNameNorm($q)) . '%';
        $soloWhere[] = "COALESCE(NULLIF(name_norm, ''), name) LIKE :s_q ESCAPE '\\'";
        $compWhere[] = "COALESCE(NULLIF(r.name_norm, ''), r.name) LIKE :c_q ESCAPE '\\'";
        $params[':s_q'] = $like;
        $params[':c_q'] = $like;
    }
    if ($fromTs !== false) {
        $soloWhere[] = 'best_at >= :s_from';
        $compWhere[] = 'e.finished_at >= :c_from';
        $params[':s_from'] = (int) $fromTs;
        $params[':c_from'] = (int) $fromTs;
    }
    if ($toTs !== false) {
        $soloWhere[] = 'best_at <= :s_to';
        $compWhere[] = 'e.finished_at <= :c_to';
        $params[':s_to'] = (int) $toTs;
        $params[':c_to'] = (int) $toTs;
    }

    /* Кандидаты: solo — по строке на (user,track,mode), comp — лучшая строка
       на пилота/трассу/режим (ROW_NUMBER), чтобы не тащить весь архив в PHP.
       Попытки comp — COUNT(*) по группе, solo — из attempts. */
    $bind = static function (PDOStatement $stmt, string $sql, array $params): void {
        foreach ($params as $key => $value) {
            /* В зависимости от фильтра типа в запросе может не быть части
               плейсхолдеров (solo/comp) — привязываем только присутствующие. */
            if (strpos($sql, $key) === false) {
                continue;
            }
            $stmt->bindValue($key, $value, is_int($value) ? PDO::PARAM_INT : PDO::PARAM_STR);
        }
    };
    $candidates = [];
    $summary = ['runs' => 0, 'solo' => 0, 'training' => 0, 'rated' => 0];
    $replayIndex = [];

    if ($kind === '' || $kind === 'solo') {
        $sql = "SELECT user_id, name, class_name, track, mode, model, motor, prop, battery,
                       time, stars, best_at AS ts, attempts, 'solo' AS kind
                FROM solo_records WHERE " . implode(' AND ', $soloWhere);
        $stmt = $db->prepare($sql);
        $bind($stmt, $sql, $params);
        $stmt->execute();
        foreach ($stmt->fetchAll() as $row) {
            $time = (float) $row['time'];
            if ($time <= 0) {
                continue;
            }
            $attempts = max(1, (int) $row['attempts']);
            $summary['runs'] += $attempts;
            $summary['solo'] += $attempts;
            $candidates[] = [
                'user_id' => (int) $row['user_id'],
                'name' => trim((string) $row['name']),
                'class_name' => (string) $row['class_name'],
                'track' => (string) $row['track'],
                'mode' => (string) $row['mode'],
                'model' => (string) ($row['model'] ?? ''),
                'motor' => (string) ($row['motor'] ?? ''),
                'prop' => (string) ($row['prop'] ?? ''),
                'battery' => (string) ($row['battery'] ?? ''),
                'time' => $time,
                'stars' => (int) $row['stars'],
                'ts' => (int) $row['ts'],
                'kind' => 'solo',
                'attempts' => $attempts,
                'replayId' => '',
            ];
        }
    }

    if ($kind !== 'solo') {
        if ($kind === 'training') {
            $compWhere[] = 'e.rated = 0';
        } elseif ($kind === 'rated') {
            $compWhere[] = 'e.rated = 1';
        }
        $where = implode(' AND ', $compWhere);

        /* Сводка — по всем строкам (а не только лучшим): так «попытки» и
           тренировочные/рейтинговые считаются как раньше. */
        $sumSql = "SELECT COUNT(*) AS runs,
                          COALESCE(SUM(CASE WHEN e.rated = 1 THEN 1 ELSE 0 END), 0) AS rated,
                          COALESCE(SUM(CASE WHEN e.rated = 0 THEN 1 ELSE 0 END), 0) AS training
                   FROM race_rows r
                   JOIN race_events e ON e.id = r.event_id
                   WHERE {$where}";
        $stmt = $db->prepare($sumSql);
        $bind($stmt, $sumSql, $params);
        $stmt->execute();
        $sum = $stmt->fetch() ?: ['runs' => 0, 'rated' => 0, 'training' => 0];
        $summary['runs'] += (int) $sum['runs'];
        $summary['training'] += (int) $sum['training'];
        $summary['rated'] += (int) $sum['rated'];

        /* Лучшая строка на (track, mode, пилот). Пилот — user_id, а для
           гостей (LAN) — имя; регистр имени сведёт PHP-мерж ниже. */
        $compSql = "
            SELECT user_id, name, class_name, track, mode,
                   COALESCE(NULLIF(model, ''), '') AS model,
                   COALESCE(NULLIF(motor, ''), '') AS motor,
                   COALESCE(NULLIF(prop, ''), '') AS prop,
                   COALESCE(NULLIF(battery, ''), '') AS battery,
                   time, 0 AS stars, ts, attempts, kind, event_key
            FROM (
                SELECT r.user_id, r.name,
                       COALESCE(NULLIF(r.class_name, ''), e.class_name) AS class_name,
                       e.track, e.mode,
                       COALESCE(NULLIF(r.model, ''), e.model) AS model,
                       COALESCE(NULLIF(r.motor, ''), e.motor) AS motor,
                       COALESCE(NULLIF(r.prop, ''), e.prop) AS prop,
                       COALESCE(NULLIF(r.battery, ''), e.battery) AS battery,
                       r.fin AS time, e.finished_at AS ts,
                       e.record_key AS event_key,
                       CASE WHEN e.rated = 1 THEN 'rated' ELSE 'training' END AS kind,
                       COUNT(*) OVER (
                           PARTITION BY e.track, e.mode,
                               CASE WHEN r.user_id > 0 THEN 'u' || r.user_id ELSE 'n' || r.name END
                       ) AS attempts,
                       ROW_NUMBER() OVER (
                           PARTITION BY e.track, e.mode,
                               CASE WHEN r.user_id > 0 THEN 'u' || r.user_id ELSE 'n' || r.name END
                           ORDER BY r.fin ASC, e.rated DESC, e.finished_at ASC, r.id ASC
                       ) AS rn
                FROM race_rows r
                JOIN race_events e ON e.id = r.event_id
                WHERE {$where}
            ) WHERE rn = 1";
        $stmt = $db->prepare($compSql);
        $bind($stmt, $compSql, $params);
        $stmt->execute();
        $compRows = $stmt->fetchAll();
        $compKeys = [];
        foreach ($compRows as $row) {
            $compKeys[] = (string) ($row['event_key'] ?? '');
        }
        $replayIndex = flyReplaysEventIndex($db, $compKeys);
        foreach ($compRows as $row) {
            $time = (float) $row['time'];
            if ($time <= 0) {
                continue;
            }
            $candidates[] = [
                'user_id' => (int) $row['user_id'],
                'name' => trim((string) $row['name']),
                'class_name' => (string) $row['class_name'],
                'track' => (string) $row['track'],
                'mode' => (string) $row['mode'],
                'model' => (string) ($row['model'] ?? ''),
                'motor' => (string) ($row['motor'] ?? ''),
                'prop' => (string) ($row['prop'] ?? ''),
                'battery' => (string) ($row['battery'] ?? ''),
                'time' => $time,
                'stars' => 0,
                'ts' => (int) $row['ts'],
                'kind' => (string) $row['kind'],
                'attempts' => max(1, (int) $row['attempts']),
                'replayId' => $replayIndex[(string) ($row['event_key'] ?? '')] ?? '',
            ];
        }
    }

    $best = [];
    foreach ($candidates as $candidate) {
        $uid = (int) $candidate['user_id'];
        $name = $candidate['name'];
        $who = $uid > 0 ? ('u' . $uid) : ('n' . flyResultsNameNorm($name));
        $groupKey = $candidate['track'] . '|' . $candidate['mode'];
        $entryKey = $groupKey . '|' . $who;
        if ($name === '') {
            $candidate['name'] = 'Участник ' . $uid;
        }
        if (!isset($best[$entryKey])) {
            $best[$entryKey] = $candidate;
            continue;
        }
        $cur = $best[$entryKey];
        $cur['attempts'] += $candidate['attempts'];
        $better = $candidate['time'] < $cur['time'] - 0.005
            || (abs($candidate['time'] - $cur['time']) <= 0.005
                && flyResultsKindPriority($candidate['kind']) > flyResultsKindPriority($cur['kind']));
        if ($better) {
            $candidate['attempts'] = $cur['attempts'];
            if ($candidate['class_name'] === '' && $cur['class_name'] !== '') {
                $candidate['class_name'] = $cur['class_name'];
            }
            $best[$entryKey] = $candidate;
        } else {
            if ($cur['class_name'] === '' && $candidate['class_name'] !== '') {
                $cur['class_name'] = $candidate['class_name'];
            }
            if (($cur['replayId'] ?? '') === '' && ($candidate['replayId'] ?? '') !== '') {
                $cur['replayId'] = $candidate['replayId'];
            }
            $best[$entryKey] = $cur;
        }
    }

    $grouped = [];
    foreach ($best as $rec) {
        $grouped[$rec['track'] . '|' . $rec['mode']][] = $rec;
    }
    $trackOrder = array_flip(FLY_RACES);
    $groups = [];
    foreach ($grouped as $list) {
        usort($list, static function (array $a, array $b): int {
            return ($a['time'] <=> $b['time'])
                ?: strcmp((string) $a['name'], (string) $b['name']);
        });
        $total = count($list);
        $slice = array_slice($list, 0, $per);
        foreach ($slice as $i => &$rec) {
            $rec['rank'] = $i + 1;
        }
        unset($rec);
        $groups[] = [
            'track' => (string) $slice[0]['track'],
            'mode' => (string) $slice[0]['mode'],
            'record' => (float) $slice[0]['time'],
            'total' => $total,
            'rows' => $slice,
        ];
    }
    usort($groups, static function (array $a, array $b) use ($trackOrder): int {
        $ta = $trackOrder[$a['track']] ?? 999;
        $tb = $trackOrder[$b['track']] ?? 999;
        if ($ta !== $tb) {
            return $ta <=> $tb;
        }
        return ($a['mode'] === 'angle' ? 0 : 1) <=> ($b['mode'] === 'angle' ? 0 : 1);
    });

    $classes = [];
    foreach ($db->query(
        "SELECT class_name FROM solo_records WHERE class_name <> ''
         UNION
         SELECT COALESCE(NULLIF(r.class_name, ''), e.class_name)
         FROM race_rows r JOIN race_events e ON e.id = r.event_id
         WHERE COALESCE(NULLIF(r.class_name, ''), e.class_name) <> ''"
    )->fetchAll(PDO::FETCH_COLUMN) as $c) {
        $classes[] = (string) $c;
    }
    usort($classes, 'strnatcasecmp');

    return [
        'groups' => $groups,
        'total' => count($best),
        'summary' => $summary,
        'facets' => [
            'classes' => $classes,
            'tracks' => FLY_RACES,
            'modes' => ['angle', 'acro'],
            'models' => FLY_DRONES,
            'motors' => FLY_MOTORS,
            'props' => FLY_PROPS,
            'batteries' => FLY_BATTERIES,
            'kinds' => ['solo', 'comp', 'training', 'rated'],
        ],
    ];
}

/**
 * Дополнить строки рейтинга ссылкой на повтор последнего рейтингового заезда
 * с этим участником (если такой повтор есть в архиве).
 * @param array<int,array<string,mixed>> $rows
 * @return array<int,array<string,mixed>>
 */
function flyResultsAttachLastReplays(PDO $db, array $rows): array
{
    if (!$rows) {
        return $rows;
    }
    $ids = [];
    foreach ($rows as $row) {
        $uid = (int) ($row['user_id'] ?? 0);
        if ($uid > 0) {
            $ids[$uid] = true;
        }
    }
    $found = [];
    if ($ids) {
        $wanted = array_fill_keys(array_keys($ids), true);
        $ph = implode(',', array_fill(0, count($wanted), '?'));
        try {
            /* Последний по времени заезд с повтором: соединение с индексом
               ключей replay_event_keys вместо полного скана replays. */
            $stmt = $db->prepare(
                "SELECT r.user_id, k.replay_id
                 FROM race_rows r
                 JOIN race_events e ON e.id = r.event_id
                 JOIN replay_event_keys k ON k.event_key = e.record_key
                 JOIN replays rp ON rp.id = k.replay_id
                 WHERE r.user_id IN ($ph)
                 ORDER BY e.finished_at DESC, e.id DESC, rp.started_at DESC, rp.uploaded_at DESC"
            );
            $stmt->execute(array_keys($wanted));
            while ($hit = $stmt->fetch()) {
                $uid = (int) $hit['user_id'];
                if (isset($found[$uid])) {
                    continue;
                }
                $rid = (string) ($hit['replay_id'] ?? '');
                if ($rid === '') {
                    continue;
                }
                $found[$uid] = $rid;
                unset($wanted[$uid]);
                if (!$wanted) {
                    break;
                }
            }
        } catch (Throwable $e) {
            $found = [];
        }
    }
    foreach ($rows as &$row) {
        $uid = (int) ($row['user_id'] ?? 0);
        $row['lastReplayId'] = $found[$uid] ?? '';
    }
    unset($row);
    return $rows;
}

function flyResultsHistory(PDO $db, int $limit = 30): array
{
    $limit = max(1, min(100, $limit));
    $stmt = $db->prepare(
        'SELECT id, record_key, source, room_id, comp_id, title, class_id, class_name,
                track, mode, model, motor, prop, battery, format, rated, finished_at
         FROM race_events ORDER BY finished_at DESC, id DESC LIMIT ?'
    );
    $stmt->bindValue(1, $limit, PDO::PARAM_INT);
    $stmt->execute();
    $events = $stmt->fetchAll();
    $histKeys = [];
    foreach ($events as $e) {
        $histKeys[] = (string) ($e['record_key'] ?? '');
    }
    $replayIndex = flyReplaysEventIndex($db, $histKeys);
    $rowStmt = $db->prepare(
        'SELECT user_id, name, class_name, model, motor, prop, battery, place, fin, time, prog, done, failed,
                points, rating_before, rating_after, rating_delta
         FROM race_rows WHERE event_id = ? ORDER BY place ASC, id ASC'
    );
    $out = [];
    foreach ($events as $e) {
        $rowStmt->execute([(int) $e['id']]);
        $rows = [];
        foreach ($rowStmt->fetchAll() as $r) {
            $rows[] = [
                'user_id' => (int) $r['user_id'],
                'name' => (string) $r['name'],
                'class_name' => (string) $r['class_name'],
                'model' => (string) ($r['model'] ?? ''),
                'motor' => (string) ($r['motor'] ?? ''),
                'prop' => (string) ($r['prop'] ?? ''),
                'battery' => (string) ($r['battery'] ?? ''),
                'place' => (int) $r['place'],
                'fin' => $r['fin'] === null ? null : (float) $r['fin'],
                'time' => (float) $r['time'],
                'prog' => (int) $r['prog'],
                'done' => (bool) $r['done'],
                'failed' => (bool) $r['failed'],
                'points' => (int) $r['points'],
                'rating_before' => (float) $r['rating_before'],
                'rating_after' => (float) $r['rating_after'],
                'rating_delta' => (float) $r['rating_delta'],
            ];
        }
        $out[] = [
            'key' => (string) $e['record_key'],
            'source' => (string) $e['source'],
            'room_id' => (int) $e['room_id'],
            'comp_id' => (string) $e['comp_id'],
            'title' => (string) $e['title'],
            'class_id' => (string) $e['class_id'],
            'class_name' => (string) $e['class_name'],
            'track' => (string) $e['track'],
            'mode' => (string) $e['mode'],
            'model' => (string) ($e['model'] ?? ''),
            'motor' => (string) ($e['motor'] ?? ''),
            'prop' => (string) ($e['prop'] ?? ''),
            'battery' => (string) ($e['battery'] ?? ''),
            'format' => (string) $e['format'],
            'rated' => (bool) $e['rated'],
            'finished_at' => (int) $e['finished_at'],
            'replayId' => $replayIndex[(string) $e['record_key']] ?? '',
            'rows' => $rows,
        ];
    }
    return $out;
}
