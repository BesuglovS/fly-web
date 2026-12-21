<?php
declare(strict_types=1);

/**
 * Серверное хранилище 3D-повторов заездов, синхронизированных с LAN-релея.
 *
 * Файлы лежат вне webroot: data/replays/<id>.json.gz (рядом с signaling.db).
 * Лимит по умолчанию — 500 МБ; при заполнении загрузка отклоняется (507
 * quota_exceeded), старые записи НЕ удаляются автоматически. Освобождение
 * места — только вручную администратором (скачивание/удаление на сайте).
 */

const FLY_REPLAYS_DEFAULT_LIMIT = 500 * 1024 * 1024;
const FLY_REPLAYS_UPLOAD_MAX = 6 * 1024 * 1024;
const FLY_REPLAYS_MAX_PILOTS = 12;
const FLY_REPLAYS_MAX_SAMPLES = 60000;
const FLY_REPLAYS_MAX_DURATION_MS = 20 * 60 * 1000;
const FLY_REPLAYS_MAX_TIMELINE = 12000;
const FLY_REPLAYS_MAX_GATE_TIMES = 1000;
const FLY_REPLAYS_MAX_RACE_MS = 3600 * 1000;
const FLY_REPLAYS_MAX_EVENTS = 2000;
const FLY_REPLAYS_TRACKS = [
    'utt1', 'utt2', 'utt5', 'utt4', 'forest', 'city', 'village',
    'quarry', 'port', 'alpine', 'metro', 'skyport', 'foundry',
    'city17', 'ravenholm',
];
const FLY_REPLAYS_MAPS = ['meadow', 'city', 'canyon', 'forest'];
const FLY_REPLAYS_MODELS = ['mini2', 'base', 'racing', 'hexa'];
const FLY_REPLAYS_MOTORS = ['0802', '2306', '2807'];
const FLY_REPLAYS_PROPS = ['2', '3', '5'];
const FLY_REPLAYS_BATTERIES = ['2s', '3s', '4s', '6s'];
const FLY_REPLAYS_KINDS = ['comp', 'pair', 'director', 'room'];

function flyReplaysLimitBytes(): int
{
    $env = getenv('FLY_REPLAYS_MAX_BYTES');
    if (is_string($env) && preg_match('/^\d+$/', trim($env))) {
        $n = (int) trim($env);
        if ($n > 0) {
            return min(2 * 1024 * 1024 * 1024, $n);
        }
    }
    return FLY_REPLAYS_DEFAULT_LIMIT;
}

function flyReplaysWarnBytes(int $limit): int
{
    $env = getenv('FLY_REPLAYS_WARN_BYTES');
    if (is_string($env) && preg_match('/^\d+$/', trim($env))) {
        $n = (int) trim($env);
        if ($n > 0 && $n <= $limit) {
            return $n;
        }
    }
    return max(1, (int) floor($limit * 0.9));
}

function flyReplaysStatus(PDO $db): array
{
    try {
        $row = $db->query('SELECT COALESCE(SUM(size_bytes), 0) AS used_bytes, COUNT(*) AS cnt FROM replays')->fetch();
    } catch (Throwable $e) {
        $row = ['used_bytes' => 0, 'cnt' => 0];
    }
    $used = max(0, (int) ($row['used_bytes'] ?? 0));
    $count = max(0, (int) ($row['cnt'] ?? 0));
    $limit = flyReplaysLimitBytes();
    $free = max(0, $limit - $used);
    $warn = flyReplaysWarnBytes($limit);
    return [
        'limitBytes' => $limit,
        'usedBytes' => $used,
        'freeBytes' => $free,
        'warnBytes' => $warn,
        'count' => $count,
        'near' => $limit > 0 && $used >= $warn,
        'full' => $free <= 0,
    ];
}

function flyReplaysDir(): string
{
    $dir = FlyDb::dataDir() . DIRECTORY_SEPARATOR . 'replays';
    if (!is_dir($dir)) {
        if (!@mkdir($dir, 0775, true) && !is_dir($dir)) {
            throw new RuntimeException('Не удалось создать каталог повторов: ' . $dir);
        }
    }
    return $dir;
}

function flyReplaysValidId(string $id): bool
{
    return preg_match('/^[a-z0-9_-]{4,80}$/i', $id) === 1;
}

/** Ключ события архива результатов (как в results.js): только допустимые символы. */
function flyReplaysKey($value): string
{
    $key = preg_replace('/[^A-Za-z0-9:_\-.]/', '', (string) $value) ?? '';
    return mb_substr($key, 0, 80);
}

function flyReplaysFilePath(string $id): string
{
    return flyReplaysDir() . DIRECTORY_SEPARATOR . $id . '.json.gz';
}

function flyReplaysText($value, int $max): string
{
    $text = preg_replace('/[\x00-\x1F\x7F]/u', '', (string) $value) ?? '';
    $text = trim($text);
    return mb_substr($text, 0, $max);
}

function flyReplaysChoice($value, array $allowed, string $default = ''): string
{
    $v = strtolower(trim((string) $value));
    return in_array($v, $allowed, true) ? $v : $default;
}

function flyReplaysStation($value): string
{
    $s = strtoupper(trim((string) $value));
    return preg_match('/^R(109|110|114)-\d{1,2}$/', $s) === 1 ? $s : '';
}

/**
 * Проверить gzip-JSON записи и вернуть нормализованные метаданные (без
 * выборок — для списка/БД) и полный объект (с выборками — для 3D-повтора).
 *
 * @return array{meta: array<string,mixed>, full: array<string,mixed>}
 */
function flyReplaysNormalize(array $raw): array
{
    $id = strtolower(trim((string) ($raw['id'] ?? '')));
    if (!flyReplaysValidId($id)) {
        throw new InvalidArgumentException('bad replay id');
    }
    $pilotsRaw = $raw['pilots'] ?? null;
    if (!is_array($pilotsRaw) || !$pilotsRaw || count($pilotsRaw) > FLY_REPLAYS_MAX_PILOTS) {
        throw new InvalidArgumentException('pilots required');
    }
    $pilots = [];
    $fullPilots = [];
    $totalSamples = 0;
    $maxT = 0;
    $seenPilotIds = [];
    foreach (array_values($pilotsRaw) as $i => $p) {
        if (!is_array($p)) {
            throw new InvalidArgumentException('bad pilot');
        }
        $pid = (int) ($p['id'] ?? 0);
        if ($pid <= 0 || $pid > 99) {
            $pid = $i + 1;
        }
        if (isset($seenPilotIds[$pid])) {
            throw new InvalidArgumentException('duplicate pilot id');
        }
        $seenPilotIds[$pid] = true;
        $name = flyReplaysText($p['name'] ?? '', 60);
        if ($name === '') {
            $name = 'Пилот ' . $pid;
        }
        $station = flyReplaysStation($p['station'] ?? '');
        $color = max(0, min(11, (int) ($p['color'] ?? $i)));
        $samplesRaw = $p['samples'] ?? null;
        if (!is_array($samplesRaw) || !$samplesRaw || count($samplesRaw) > FLY_REPLAYS_MAX_SAMPLES) {
            throw new InvalidArgumentException('bad pilot samples');
        }
        $samples = [];
        $prevT = -1;
        foreach ($samplesRaw as $s) {
            if (!is_array($s) || count($s) < 8) {
                throw new InvalidArgumentException('bad sample');
            }
            $s = array_values($s);
            $row = [];
            for ($j = 0; $j < 8; $j++) {
                $v = $s[$j];
                if (!is_int($v) && !is_float($v) && !(is_string($v) && is_numeric($v))) {
                    throw new InvalidArgumentException('bad sample value');
                }
                $num = (float) $v;
                if (!is_finite($num)) {
                    throw new InvalidArgumentException('bad sample value');
                }
                if ($j === 0) {
                    if ($num < 0 || $num > FLY_REPLAYS_MAX_DURATION_MS) {
                        throw new InvalidArgumentException('bad sample time');
                    }
                    $ti = (int) round($num);
                    /* Время выборок обязано не убывать (REP-03): бинарный поиск
                       плеера (sampleAt) требует сортированного массива. */
                    if ($ti < $prevT) {
                        throw new InvalidArgumentException('sample time order');
                    }
                    $prevT = $ti;
                    $row[] = $ti;
                    if ($ti > $maxT) {
                        $maxT = $ti;
                    }
                } elseif ($j <= 3) {
                    if (abs($num) > 1000000) {
                        throw new InvalidArgumentException('bad sample position');
                    }
                    $row[] = round($num, 3);
                } else {
                    if (abs($num) > 10) {
                        throw new InvalidArgumentException('bad sample rotation');
                    }
                    $row[] = round($num, 4);
                }
            }
            /* BD-13: аддитивный хвост [vx,vy,vz,ct] (арность 12), плюс стики
               [lx,ly,rx,ry] (арность 16). Старые 8- и 12-элементные выборки
               читаются без изменений. */
            if (count($s) >= 12) {
                $extraVals = [];
                for ($j = 8; $j < 12; $j++) {
                    $v = $s[$j];
                    if (!is_int($v) && !is_float($v) && !(is_string($v) && is_numeric($v))) {
                        throw new InvalidArgumentException('bad sample tail');
                    }
                    $num = (float) $v;
                    if (!is_finite($num)) {
                        throw new InvalidArgumentException('bad sample tail');
                    }
                    if ($j <= 10 && abs($num) > 100) {
                        throw new InvalidArgumentException('bad sample velocity');
                    }
                    if ($j === 11 && abs($num) > 2) {
                        throw new InvalidArgumentException('bad sample camtilt');
                    }
                    $extraVals[] = $j <= 10 ? round($num, 2) : round($num, 3);
                }
                if (count($s) >= 16) {
                    for ($j = 12; $j < 16; $j++) {
                        $v = $s[$j];
                        if (!is_int($v) && !is_float($v) && !(is_string($v) && is_numeric($v))) {
                            throw new InvalidArgumentException('bad sample sticks');
                        }
                        $num = (float) $v;
                        if (!is_finite($num) || abs($num) > 2) {
                            throw new InvalidArgumentException('bad sample sticks');
                        }
                        $extraVals[] = round($num, 2);
                    }
                }
                foreach ($extraVals as $ev) {
                    $row[] = $ev;
                }
            }
            $samples[] = $row;
        }
        /* BD-13/v2: timeline race-состояния и времена ворот gt. */
        $timelineOut = [];
        $timelineRaw = $p['timeline'] ?? null;
        if (is_array($timelineRaw) && $timelineRaw) {
            if (count($timelineRaw) > FLY_REPLAYS_MAX_TIMELINE) {
                throw new InvalidArgumentException('too many timeline rows');
            }
            $prevTimelineT = -1;
            foreach ($timelineRaw as $rec) {
                if (!is_array($rec) || count($rec) < 4) {
                    throw new InvalidArgumentException('bad timeline row');
                }
                $rec = array_values($rec);
                foreach ([0, 1, 2, 3] as $j) {
                    if (!is_numeric($rec[$j])) {
                        throw new InvalidArgumentException('bad timeline value');
                    }
                }
                $rt = (int) round((float) $rec[0]);
                $rprog = max(0, min(1000, (int) round((float) $rec[1])));
                $rtime = max(0, min(FLY_REPLAYS_MAX_RACE_MS, (int) round((float) $rec[2])));
                $rflags = max(0, min(3, (int) round((float) $rec[3])));
                if ($rt < 0 || $rt > FLY_REPLAYS_MAX_DURATION_MS || $rt < $prevTimelineT) {
                    throw new InvalidArgumentException('bad timeline time');
                }
                $prevTimelineT = $rt;
                $rowT = [$rt, $rprog, $rtime, $rflags];
                if (array_key_exists(4, $rec) && $rec[4] !== null) {
                    if (!is_numeric($rec[4])) {
                        throw new InvalidArgumentException('bad timeline fin');
                    }
                    $rowT[] = max(0, min(FLY_REPLAYS_MAX_RACE_MS, (int) round((float) $rec[4])));
                }
                $timelineOut[] = $rowT;
            }
        }
        $gtOut = [];
        $gtRaw = $p['gt'] ?? null;
        if (is_array($gtRaw) && $gtRaw) {
            if (count($gtRaw) > FLY_REPLAYS_MAX_GATE_TIMES) {
                throw new InvalidArgumentException('too many gate times');
            }
            $prevGate = -1;
            foreach ($gtRaw as $g) {
                if (!is_numeric($g)) {
                    throw new InvalidArgumentException('bad gate time');
                }
                $gv = (float) $g;
                if (!is_finite($gv) || $gv < 0 || $gv > FLY_REPLAYS_MAX_RACE_MS) {
                    throw new InvalidArgumentException('bad gate time');
                }
                $gi = (int) round($gv);
                if ($gi < $prevGate) {
                    throw new InvalidArgumentException('gate time order');
                }
                $prevGate = $gi;
                $gtOut[] = $gi;
            }
        }
        $totalSamples += count($samples);
        if ($totalSamples > FLY_REPLAYS_MAX_PILOTS * FLY_REPLAYS_MAX_SAMPLES) {
            throw new InvalidArgumentException('too many samples');
        }
        $pilots[] = [
            'id' => $pid,
            'name' => $name,
            'station' => $station,
            'color' => $color,
            'sampleCount' => count($samples),
        ];
        $fullPilot = [
            'id' => $pid,
            'name' => $name,
            'station' => $station,
            'color' => $color,
            'samples' => $samples,
        ];
        if ($timelineOut) {
            $fullPilot['timeline'] = $timelineOut;
        }
        if ($gtOut) {
            $fullPilot['gt'] = $gtOut;
        }
        $fullPilots[] = $fullPilot;
    }

    $resultsRaw = is_array($raw['results'] ?? null) ? $raw['results'] : [];
    $results = [];
    foreach (array_slice(array_values($resultsRaw), 0, FLY_REPLAYS_MAX_PILOTS) as $r) {
        if (!is_array($r)) {
            continue;
        }
        $fin = $r['fin'] ?? null;
        if ($fin !== null && (!is_numeric($fin) || !is_finite((float) $fin))) {
            $fin = null;
        }
        $results[] = [
            'pilotId' => (int) ($r['pilotId'] ?? 0),
            'name' => flyReplaysText($r['name'] ?? '', 60) ?: 'Участник',
            'place' => max(0, (int) ($r['place'] ?? 0)),
            'fin' => $fin === null ? null : round((float) $fin, 3),
            'time' => max(0.0, (float) ($r['time'] ?? 0)),
            'prog' => max(0, min(1000, (int) ($r['prog'] ?? 0))),
            'done' => !empty($r['done']),
            'failed' => !empty($r['failed']),
            'dns' => !empty($r['dns']),
        ];
    }

    $eventsOut = [];
    $eventsRaw = $raw['events'] ?? null;
    if (is_array($eventsRaw) && $eventsRaw) {
        if (count($eventsRaw) > FLY_REPLAYS_MAX_EVENTS) {
            throw new InvalidArgumentException('too many replay events');
        }
        foreach ($eventsRaw as $ev) {
            if (!is_array($ev) || count($ev) < 3) continue;
            $ev = array_values($ev);
            if (!is_numeric($ev[0]) || !is_numeric($ev[2])) continue;
            $et = max(0, min(FLY_REPLAYS_MAX_DURATION_MS, (int) round((float) $ev[0])));
            $ekind = flyReplaysText((string) $ev[1], 24);
            $eprio = max(0, min(20, (int) round((float) $ev[2])));
            $eids = flyReplaysText((string) ($ev[3] ?? ''), 200);
            $eventsOut[] = [$et, $ekind, $eprio, $eids];
        }
    }

    $startedAt = (int) ($raw['startedAt'] ?? 0);
    if ($startedAt <= 0) {
        throw new InvalidArgumentException('startedAt required');
    }
    $finishedAt = max($startedAt, (int) ($raw['finishedAt'] ?? $startedAt));
    $durationMs = max(0, min(FLY_REPLAYS_MAX_DURATION_MS, (int) ($raw['durationMs'] ?? $maxT)));
    $meta = [
        'id' => $id,
        'kind' => flyReplaysChoice($raw['kind'] ?? '', FLY_REPLAYS_KINDS, 'room'),
        'title' => flyReplaysText($raw['title'] ?? '', 80) ?: 'Сетевая гонка',
        'startedAt' => $startedAt,
        'finishedAt' => $finishedAt,
        'durationMs' => max($durationMs, $maxT > FLY_REPLAYS_MAX_DURATION_MS ? FLY_REPLAYS_MAX_DURATION_MS : $maxT),
        'track' => flyReplaysChoice($raw['track'] ?? '', FLY_REPLAYS_TRACKS, ''),
        'map' => flyReplaysChoice($raw['map'] ?? '', FLY_REPLAYS_MAPS, ''),
        'mode' => (string) ($raw['mode'] ?? '') === 'acro' ? 'acro' : 'angle',
        'model' => flyReplaysChoice($raw['model'] ?? '', FLY_REPLAYS_MODELS, ''),
        'motor' => flyReplaysChoice($raw['motor'] ?? '', FLY_REPLAYS_MOTORS, ''),
        'prop' => flyReplaysChoice($raw['prop'] ?? '', FLY_REPLAYS_PROPS, ''),
        'battery' => flyReplaysChoice($raw['battery'] ?? '', FLY_REPLAYS_BATTERIES, ''),
        'compId' => flyReplaysText($raw['compId'] ?? '', 80),
        'heatId' => max(0, (int) ($raw['heatId'] ?? 0)),
        'heatLabel' => flyReplaysText($raw['heatLabel'] ?? '', 40),
        'round' => max(0, (int) ($raw['round'] ?? 0)),
        'className' => flyReplaysText($raw['className'] ?? '', 60),
        'roomId' => max(0, min(1000000000, (int) ($raw['roomId'] ?? 0))),
        'raceKey' => flyReplaysKey($raw['raceKey'] ?? ''),
        'interrupted' => !empty($raw['interrupted']),
        'reason' => flyReplaysText($raw['reason'] ?? '', 40),
        'pilots' => $pilots,
        'results' => $results,
    ];
    $full = $meta;
    $vIn = (int) ($raw['v'] ?? 1);
    $hasExtras = false;
    foreach ($fullPilots as $fp) {
        if (!empty($fp['timeline']) || !empty($fp['gt'])) { $hasExtras = true; break; }
    }
    $full['v'] = max($vIn, $hasExtras ? 2 : 1) >= 2 ? 2 : 1;
    $full['pilots'] = $fullPilots;
    if ($eventsOut) {
        $full['events'] = $eventsOut;
    }
    return ['meta' => $meta, 'full' => $full];
}

function flyReplaysList(PDO $db, int $limit = 200): array
{
    $limit = max(1, min(500, $limit));
    $rows = $db->query(
        "SELECT id, size_bytes, sha256, meta_json, uploaded_at
         FROM replays ORDER BY started_at DESC, uploaded_at DESC LIMIT {$limit}"
    )->fetchAll();
    $out = [];
    foreach ($rows as $row) {
        $meta = json_decode((string) $row['meta_json'], true);
        if (!is_array($meta)) {
            $meta = ['id' => (string) $row['id'], 'title' => 'Сетевая гонка'];
        }
        $meta['id'] = (string) $row['id'];
        $meta['sizeBytes'] = (int) $row['size_bytes'];
        $meta['sha256'] = (string) $row['sha256'];
        $meta['uploadedAt'] = (int) $row['uploaded_at'];
        $out[] = $meta;
    }
    return $out;
}

function flyReplaysRow(PDO $db, string $id): ?array
{
    if (!flyReplaysValidId($id)) {
        return null;
    }
    $stmt = $db->prepare('SELECT id, size_bytes, sha256, meta_json, uploaded_at FROM replays WHERE id = ?');
    $stmt->execute([$id]);
    $row = $stmt->fetch();
    return $row ?: null;
}

/**
 * Ключи заездов архива, которые относятся к повтору. Сейчас это соревнования
 * с релея: ключ события совпадает с 'comp:<compId>:<heatId>'.
 *
 * @return list<string>
 */
function flyReplaysEventKeys(array $meta): array
{
    $keys = [];
    $compId = trim((string) ($meta['compId'] ?? ''));
    $heatId = (int) ($meta['heatId'] ?? 0);
    if ($compId !== '' && $heatId > 0) {
        $keys[] = 'comp:' . $compId . ':' . $heatId;
    }
    return $keys;
}

/**
 * Карта «ключ заезда → id повтора». При нескольких записях одного заезда
 * берём самый свежий повтор.
 *
 * $keys — ключи заездов текущей страницы/выборки: выбираются по индексу
 * replay_event_keys, без полного скана и JSON-декода таблицы replays.
 * Без $keys — совместимый полный скан метаданных (если таблицы ключей ещё нет).
 *
 * @param list<string>|null $keys
 * @return array<string,string>
 */
function flyReplaysEventIndex(PDO $db, ?array $keys = null): array
{
    $out = [];
    if ($keys !== null) {
        $clean = [];
        foreach ($keys as $k) {
            $k = flyReplaysKey($k);
            if ($k !== '' && !isset($clean[$k])) {
                $clean[$k] = true;
            }
        }
        if (!$clean) {
            return [];
        }
        try {
            $ph = implode(',', array_fill(0, count($clean), '?'));
            $stmt = $db->prepare(
                "SELECT k.event_key, k.replay_id
                 FROM replay_event_keys k
                 JOIN replays r ON r.id = k.replay_id
                 WHERE k.event_key IN ($ph)
                 ORDER BY r.started_at DESC, r.uploaded_at DESC"
            );
            $stmt->execute(array_keys($clean));
            foreach ($stmt->fetchAll() as $row) {
                $key = (string) $row['event_key'];
                if (!isset($out[$key])) {
                    $out[$key] = (string) $row['replay_id'];
                }
            }
            return $out;
        } catch (Throwable $e) {
            /* Таблицы ключей нет (старая БД) — падаем на полный скан. */
            $full = flyReplaysEventIndex($db, null);
            foreach (array_keys($clean) as $k) {
                if (isset($full[$k])) {
                    $out[$k] = $full[$k];
                }
            }
            return $out;
        }
    }
    try {
        $rows = $db->query(
            'SELECT id, meta_json FROM replays ORDER BY started_at DESC, uploaded_at DESC'
        )->fetchAll();
    } catch (Throwable $e) {
        return $out;
    }
    foreach ($rows as $row) {
        $meta = json_decode((string) ($row['meta_json'] ?? ''), true);
        if (!is_array($meta)) {
            continue;
        }
        foreach (flyReplaysEventKeys($meta) as $key) {
            if (!isset($out[$key])) {
                $out[$key] = (string) $row['id'];
            }
        }
    }
    return $out;
}

function flyReplaysGet(PDO $db, string $id): ?array
{
    $row = flyReplaysRow($db, $id);
    if (!$row) {
        return null;
    }
    $file = flyReplaysFilePath($id);
    if (!is_file($file)) {
        return null;
    }
    $gz = @file_get_contents($file);
    if (!is_string($gz) || $gz === '') {
        return null;
    }
    $json = @gzdecode($gz, 32 * 1024 * 1024);
    if (!is_string($json)) {
        return null;
    }
    $data = json_decode($json, true);
    if (!is_array($data) || !isset($data['pilots']) || !is_array($data['pilots'])) {
        return null;
    }
    $data['id'] = (string) $row['id'];
    $data['sizeBytes'] = (int) $row['size_bytes'];
    $data['sha256'] = (string) $row['sha256'];
    $data['uploadedAt'] = (int) $row['uploaded_at'];
    return $data;
}

/**
 * Принять gzip-JSON записи. При заполнении лимита бросает FlyHttpError
 * quota_exceeded (507) и НЕ удаляет старые записи.
 *
 * @return array<string,mixed>
 */
function flyReplaysUpload(PDO $db, string $rawGz): array
{
    $len = strlen($rawGz);
    if ($len <= 0) {
        throw new FlyHttpError('empty body', 400);
    }
    if ($len > FLY_REPLAYS_UPLOAD_MAX) {
        throw new FlyHttpError('payload too large', 413);
    }
    $json = @gzdecode($rawGz, 32 * 1024 * 1024);
    if (!is_string($json) || $json === '') {
        throw new FlyHttpError('invalid gzip', 400);
    }
    $raw = json_decode($json, true);
    if (!is_array($raw)) {
        throw new FlyHttpError('invalid json', 400);
    }
    try {
        $norm = flyReplaysNormalize($raw);
    } catch (InvalidArgumentException $e) {
        throw new FlyHttpError('invalid replay: ' . $e->getMessage(), 400);
    }
    $meta = $norm['meta'];
    $id = (string) $meta['id'];
    $metaJson = json_encode($meta, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    if (!is_string($metaJson)) {
        throw new FlyHttpError('metadata encode failed', 500);
    }
    $sha = hash('sha256', $rawGz);
    $file = flyReplaysFilePath($id);
    $written = false;
    try {
        $result = FlyDb::immediateTxn($db, function (PDO $db) use ($id, $meta, $metaJson, $len, $sha, $rawGz, $file, &$written): array {
            $stmt = $db->prepare('SELECT sha256 FROM replays WHERE id = ?');
            $stmt->execute([$id]);
            $existing = $stmt->fetchColumn();
            if ($existing !== false) {
                if (hash_equals((string) $existing, $sha)) {
                    return ['status' => 'duplicate'];
                }
                throw new FlyHttpError('replay_id_conflict', 409);
            }
            $used = (int) $db->query('SELECT COALESCE(SUM(size_bytes), 0) FROM replays')->fetchColumn();
            $limit = flyReplaysLimitBytes();
            if ($used + $len > $limit) {
                throw new FlyHttpError('quota_exceeded', 507);
            }
            $dir = flyReplaysDir();
            $tmp = $file . '.' . bin2hex(random_bytes(4)) . '.tmp';
            if (@file_put_contents($tmp, $rawGz) !== $len) {
                @unlink($tmp);
                throw new FlyHttpError('storage_write_failed', 500);
            }
            if (!@rename($tmp, $file)) {
                @unlink($tmp);
                throw new FlyHttpError('storage_write_failed', 500);
            }
            $written = true;
            $ins = $db->prepare(
                'INSERT INTO replays
                    (id, kind, title, started_at, finished_at, duration_ms, size_bytes, sha256, meta_json, uploaded_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
            );
            $ins->execute([
                $id, (string) $meta['kind'], (string) $meta['title'],
                (int) $meta['startedAt'], (int) $meta['finishedAt'], (int) $meta['durationMs'],
                $len, $sha, $metaJson, time(),
            ]);
            $insKey = $db->prepare(
                'INSERT OR IGNORE INTO replay_event_keys (replay_id, event_key) VALUES (?, ?)'
            );
            foreach (flyReplaysEventKeys($meta) as $eventKey) {
                $insKey->execute([$id, $eventKey]);
            }
            return ['status' => 'accepted'];
        });
    } catch (Throwable $e) {
        if ($written) {
            @unlink($file);
        }
        throw $e;
    }
    return array_merge($result, [
        'ok' => true,
        'id' => $id,
        'sha256' => $sha,
        'sizeBytes' => $len,
    ], flyReplaysStatus($db));
}

function flyReplaysDelete(PDO $db, array $ids): array
{
    $clean = [];
    foreach ($ids as $raw) {
        $id = strtolower(trim((string) $raw));
        if (flyReplaysValidId($id) && !in_array($id, $clean, true)) {
            $clean[] = $id;
        }
        if (count($clean) >= 200) {
            break;
        }
    }
    $removed = ['count' => 0, 'bytes' => 0, 'ids' => []];
    $files = [];
    if ($clean) {
        /* В транзакции — только строки БД; файлы удаляем ПОСЛЕ коммита
           (REP-02): сбой unlink больше не откатывает метаданные, оставляя
           «удалённые» записи без файлов. Осиротевший файл — лишь место. */
        FlyDb::immediateTxn($db, function (PDO $db) use ($clean, &$removed, &$files): void {
            $sel = $db->prepare('SELECT id, size_bytes FROM replays WHERE id = ?');
            $del = $db->prepare('DELETE FROM replays WHERE id = ?');
            $delKeys = $db->prepare('DELETE FROM replay_event_keys WHERE replay_id = ?');
            foreach ($clean as $id) {
                $sel->execute([$id]);
                $row = $sel->fetch();
                if (!$row) {
                    continue;
                }
                $del->execute([$id]);
                $delKeys->execute([$id]);
                $removed['count']++;
                $removed['bytes'] += (int) $row['size_bytes'];
                $removed['ids'][] = $id;
                $files[] = flyReplaysFilePath($id);
            }
        });
    }
    foreach ($files as $file) {
        foreach ([$file, $file . '.tmp'] as $f) {
            if (is_file($f) && !@unlink($f)) {
                error_log('[replays] failed to unlink ' . $f);
            }
        }
    }
    return array_merge([
        'ok' => true,
        'removedCount' => $removed['count'],
        'removedBytes' => $removed['bytes'],
        'removedIds' => $removed['ids'],
    ], flyReplaysStatus($db));
}

/** План ZIP-выгрузки: только существующие записи из БД. */
function flyReplaysZipPlan(PDO $db, array $ids): array
{
    $out = [];
    foreach ($ids as $raw) {
        $id = strtolower(trim((string) $raw));
        if (!flyReplaysValidId($id)) {
            continue;
        }
        $row = flyReplaysRow($db, $id);
        if (!$row) {
            continue;
        }
        $path = flyReplaysFilePath($id);
        if (!is_file($path)) {
            continue;
        }
        $size = filesize($path);
        $crcHex = hash_file('crc32b', $path);
        $out[] = [
            'id' => $id,
            'path' => $path,
            'name' => 'fly-replay-' . $id . '.json.gz',
            'size' => $size === false ? 0 : (int) $size,
            'crc' => $crcHex === false ? 0 : (int) hexdec($crcHex),
        ];
        if (count($out) >= 200) {
            break;
        }
    }
    return $out;
}

/**
 * Потоковый ZIP (метод store — файлы уже gzip): не держит весь архив в
 * памяти и не требует расширения zip.
 *
 * @param list<array{path:string,name:string,size:int,crc:int}> $entries
 */
function flyReplaysZipStream(array $entries): void
{
    $dt = getdate();
    $dosTime = (($dt['hours'] & 0x1F) << 11) | (($dt['minutes'] & 0x3F) << 5) | ((int) floor($dt['seconds'] / 2) & 0x1F);
    $dosDate = ((($dt['year'] - 1980) & 0x7F) << 9) | (($dt['mon'] & 0x0F) << 5) | ($dt['mday'] & 0x1F);
    $offset = 0;
    $central = '';
    foreach ($entries as $e) {
        $name = (string) $e['name'];
        $size = (int) $e['size'];
        $crc = (int) $e['crc'];
        $local = pack(
            'VvvvvvVVVvv',
            0x04034b50, 20, 0, 0, $dosTime, $dosDate,
            $crc, $size, $size, strlen($name), 0
        ) . $name;
        echo $local;
        $in = @fopen((string) $e['path'], 'rb');
        if ($in) {
            while (!feof($in)) {
                $chunk = fread($in, 65536);
                if ($chunk === false || $chunk === '') {
                    break;
                }
                echo $chunk;
            }
            fclose($in);
        }
        $central .= pack(
            'VvvvvvvVVVvvvvvVV',
            0x02014b50, 20, 20, 0, 0, $dosTime, $dosDate,
            $crc, $size, $size, strlen($name), 0, 0, 0, 0, 0, $offset
        ) . $name;
        $offset += strlen($local) + $size;
    }
    echo $central;
    echo pack('VvvvvVVv', 0x06054b50, 0, 0, count($entries), count($entries), strlen($central), $offset, 0);
}
