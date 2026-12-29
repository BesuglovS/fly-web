<?php
declare(strict_types=1);

require_once __DIR__ . '/results.php';

/**
 * Опыт пилота, скользящий ранг за 30 дней и достижения (серверная часть).
 *
 * Источник истины для ранга — журнал начислений pilot_ledger:
 *  - клиент присылает события активности (уроки, трассы, карты, серия дней)
 *    в POST /api/results/progress.php; XP считается здесь по фиксированным
 *    правилам, ключ события защищает от повторов;
 *  - начисления по одиночным рекордам и сетевым заездам сервер дополняет
 *    из архива (solo_records, race_events/race_rows) — ключи те же;
 *  - опыт достижений приходит из таблицы достижений (ID и XP — FLY_PILOT_ACH).
 *
 * Ранг = сумма XP за 30 календарных дней по UTC+4 (Самара). Снимок дня
 * пишется в pilot_rank_snapshots при первом обращении в эти сутки и дальше
 * не меняется: заработанное сегодня идёт в зачёт следующего обновления.
 */

const FLY_PILOT_TZ_OFFSET = 14400;          // UTC+4, Самара
const FLY_PILOT_WINDOW_DAYS = 30;
const FLY_PILOT_EVENT_MAX = 200;
const FLY_PILOT_ACH_MAX = 200;

/* Зеркало public/achievements.js — сверяется tools/test-achievements.mjs. */
const FLY_PILOT_RANKS = [
    ['id' => 'cadet',       'title' => 'Курсант',           'xp' => 0],
    ['id' => 'trainee',     'title' => 'Пилот-стажёр',      'xp' => 100],
    ['id' => 'pilot',       'title' => 'Пилот',             'xp' => 250],
    ['id' => 'skilled',     'title' => 'Опытный пилот',     'xp' => 450],
    ['id' => 'racer',       'title' => 'Гонщик',            'xp' => 700],
    ['id' => 'track-master','title' => 'Мастер трассы',     'xp' => 1000],
    ['id' => 'aerobat',     'title' => 'Ас пилотажа',       'xp' => 1350],
    ['id' => 'instructor',  'title' => 'Инструктор',        'xp' => 1750],
    ['id' => 'champion',    'title' => 'Чемпион',           'xp' => 2200],
    ['id' => 'legend',      'title' => 'Легенда академии',  'xp' => 2800],
];

const FLY_PILOT_XP = [
    'lesson' => 25,
    'lesson_clean' => 15,
    'solo' => [1 => 30, 2 => 25, 3 => 50],
    'map' => 15,
    'streak' => 10,
    'streak_week' => 50,
    'race_base' => 10,
    'race_place_max' => 40,
    'race_daily_cap' => 150,
];

const FLY_PILOT_TRACKS = [
    'utt1', 'utt2', 'utt5', 'utt4', 'forest', 'city', 'village', 'quarry', 'port',
    'alpine', 'metro', 'skyport', 'foundry', 'city17', 'ravenholm',
];
const FLY_PILOT_UTT = ['utt1', 'utt2', 'utt5', 'utt4'];
const FLY_PILOT_LONG_TRACKS = [
    'forest', 'city', 'village', 'quarry', 'port', 'alpine',
    'metro', 'skyport', 'foundry', 'city17', 'ravenholm',
];
const FLY_PILOT_LESSONS = [
    'takeoff', 'yaw-turn', 'hover-zone', 'straight-line', 'slalom', 'turn-route',
    'precision-landing', 'obstacle-course', 'figure-eight', 'corridor', 'time-trial',
    'diagonals', 'narrow-gates', 'motor-failure', 'free-flight',
];
const FLY_PILOT_LOCATIONS = [
    'meadow', 'city', 'canyon', 'stadium', 'forest', 'village', 'quarry', 'port',
    'alpine', 'metro', 'skyport', 'foundry', 'city17', 'ravenholm',
];

/** ID достижений → [xp, verified]. verified — сервер проверяет по архиву. */
const FLY_PILOT_ACH = [
    'first-lesson' => ['xp' => 30, 'verified' => false],
    'all-lessons' => ['xp' => 120, 'verified' => false],
    'clean-lessons' => ['xp' => 80, 'verified' => false],
    'acro-basics' => ['xp' => 60, 'verified' => false],
    'first-track' => ['xp' => 30, 'verified' => true],
    'five-tracks' => ['xp' => 70, 'verified' => true],
    'ten-tracks' => ['xp' => 100, 'verified' => true],
    'all-tracks' => ['xp' => 150, 'verified' => true],
    'first-three-star' => ['xp' => 50, 'verified' => true],
    'ten-three-star' => ['xp' => 110, 'verified' => true],
    'all-angle-three' => ['xp' => 180, 'verified' => true],
    'all-acro-three' => ['xp' => 220, 'verified' => true],
    'utt-master' => ['xp' => 90, 'verified' => true],
    'long-haul' => ['xp' => 60, 'verified' => true],
    'soft-landing' => ['xp' => 40, 'verified' => false],
    'low-battery' => ['xp' => 50, 'verified' => false],
    'motor-fail' => ['xp' => 70, 'verified' => false],
    'clean-run' => ['xp' => 80, 'verified' => false],
    'acro-track' => ['xp' => 50, 'verified' => false],
    'five-clean' => ['xp' => 120, 'verified' => false],
    'first-map' => ['xp' => 20, 'verified' => false],
    'all-free-maps' => ['xp' => 50, 'verified' => false],
    'ten-locations' => ['xp' => 80, 'verified' => false],
    'all-locations' => ['xp' => 130, 'verified' => false],
    'night-full' => ['xp' => 80, 'verified' => false],
    'first-net' => ['xp' => 30, 'verified' => true],
    'podium' => ['xp' => 50, 'verified' => true],
    'win' => ['xp' => 80, 'verified' => true],
    'five-races' => ['xp' => 60, 'verified' => true],
    'five-wins' => ['xp' => 140, 'verified' => true],
    'full-grid' => ['xp' => 70, 'verified' => true],
    'tournament' => ['xp' => 50, 'verified' => false],
    'pair-race' => ['xp' => 40, 'verified' => false],
    'comp-heat' => ['xp' => 60, 'verified' => false],
    'flights-10' => ['xp' => 40, 'verified' => false],
    'flights-50' => ['xp' => 80, 'verified' => false],
    'flights-100' => ['xp' => 130, 'verified' => false],
    'gates-500' => ['xp' => 70, 'verified' => false],
    'streak-7' => ['xp' => 90, 'verified' => false],
    'night-acro' => ['xp' => 60, 'verified' => false],
    'stubborn' => ['xp' => 20, 'verified' => false],
    'all-modes' => ['xp' => 40, 'verified' => false],
    'marathon-day' => ['xp' => 50, 'verified' => false],
];

const FLY_PILOT_ONLINE_KEYS = [
    'races', 'wins', 'podiums', 'tournaments', 'tournamentWins',
    'pair', 'fullGrid', 'compHeats', 'ratedRaces',
];

/** Пустая статистика пилота — зеркало emptyPilotStats() из achievements.js. */
function flyPilotEmptyStats(): array
{
    return [
        'flights' => 0,
        'gates' => 0,
        'flightSec' => 0.0,
        'distanceKm' => 0.0,
        'restarts' => 0,
        'levels' => [],
        'tracks' => [],
        'style' => [
            'softLanding' => false,
            'lowBattery' => false,
            'motorFail' => false,
            'cleanRun' => false,
            'cleanRuns' => 0,
            'acroTrack' => false,
        ],
        'maps' => [],
        'online' => [
            'races' => 0,
            'wins' => 0,
            'podiums' => 0,
            'tournaments' => 0,
            'tournamentWins' => 0,
            'pair' => 0,
            'fullGrid' => 0,
            'compHeats' => 0,
            'ratedRaces' => 0,
        ],
        'streak' => ['days' => 0, 'best' => 0, 'lastDay' => ''],
        'freeSec' => 0.0,
    ];
}

function flyPilotFiniteNum($v, float $default = 0.0): float
{
    if (is_bool($v) || is_array($v) || is_object($v) || !is_numeric($v)) {
        return $default;
    }
    $n = (float) $v;
    return is_finite($n) ? $n : $default;
}

function flyPilotClampInt($v, int $min, int $max, int $default = 0): int
{
    if (is_bool($v) || is_array($v) || is_object($v) || !is_numeric($v)) {
        return $default;
    }
    $n = (float) $v;
    if (!is_finite($n)) {
        return $default;
    }
    /* Сравниваем до приведения к int: (int) 1e99 в PHP даёт предупреждение
       и непредсказуемый результат на разных платформах. */
    if ($n <= $min) {
        return $min;
    }
    if ($n >= $max) {
        return $max;
    }
    return (int) $n;
}

/**
 * Строгая нормализация присланной клиентом статистики: только известные
 * уроки/трассы/локации, конечные числа в разумных пределах. Мусор
 * отбрасывается, форма совпадает с emptyPilotStats() в achievements.js.
 */
function flyPilotStatsNormalize($raw): array
{
    $out = flyPilotEmptyStats();
    if (!is_array($raw)) {
        return $out;
    }
    $out['flights'] = flyPilotClampInt($raw['flights'] ?? 0, 0, 10000000);
    $out['gates'] = flyPilotClampInt($raw['gates'] ?? 0, 0, 10000000);
    $out['flightSec'] = max(0.0, min(1.0e8, flyPilotFiniteNum($raw['flightSec'] ?? 0)));
    $out['distanceKm'] = max(0.0, min(1.0e7, flyPilotFiniteNum($raw['distanceKm'] ?? 0)));
    $out['restarts'] = flyPilotClampInt($raw['restarts'] ?? 0, 0, 1000000);
    $out['freeSec'] = max(0.0, min(1.0e8, flyPilotFiniteNum($raw['freeSec'] ?? 0)));

    $levels = is_array($raw['levels'] ?? null) ? $raw['levels'] : [];
    $n = 0;
    foreach ($levels as $id => $lv) {
        if ($n >= 200) {
            break;
        }
        $id = (string) $id;
        if (!in_array($id, FLY_PILOT_LESSONS, true) || !is_array($lv) || empty($lv['done'])) {
            continue;
        }
        $out['levels'][$id] = [
            'done' => true,
            'stars' => flyPilotClampInt($lv['stars'] ?? 0, 0, 3),
            'best' => max(0.0, min(1.0e7, flyPilotFiniteNum($lv['best'] ?? 0))),
            'runs' => flyPilotClampInt($lv['runs'] ?? 1, 1, 1000000, 1),
            'clean' => !empty($lv['clean']),
            'acro' => !empty($lv['acro']),
        ];
        $n++;
    }

    $tracks = is_array($raw['tracks'] ?? null) ? $raw['tracks'] : [];
    $n = 0;
    foreach ($tracks as $key => $tr) {
        if ($n >= 200) {
            break;
        }
        $key = (string) $key;
        $pos = strpos($key, '|');
        if ($pos === false || $pos <= 0) {
            continue;
        }
        $track = substr($key, 0, $pos);
        $mode = substr($key, $pos + 1);
        if (!in_array($track, FLY_PILOT_TRACKS, true) || !in_array($mode, ['angle', 'acro'], true)) {
            continue;
        }
        if (!is_array($tr) || empty($tr['done'])) {
            continue;
        }
        $out['tracks'][$key] = [
            'done' => true,
            'stars' => flyPilotClampInt($tr['stars'] ?? 0, 0, 3),
            'best' => max(0.0, min(1.0e7, flyPilotFiniteNum($tr['best'] ?? 0))),
            'runs' => flyPilotClampInt($tr['runs'] ?? 1, 1, 1000000, 1),
            'clean' => !empty($tr['clean']),
        ];
        $n++;
    }

    $style = is_array($raw['style'] ?? null) ? $raw['style'] : [];
    $out['style'] = [
        'softLanding' => !empty($style['softLanding']),
        'lowBattery' => !empty($style['lowBattery']),
        'motorFail' => !empty($style['motorFail']),
        'cleanRun' => !empty($style['cleanRun']),
        'cleanRuns' => flyPilotClampInt($style['cleanRuns'] ?? 0, 0, 100000),
        'acroTrack' => !empty($style['acroTrack']),
    ];

    $maps = is_array($raw['maps'] ?? null) ? $raw['maps'] : [];
    $n = 0;
    foreach ($maps as $id => $value) {
        if ($n >= 100) {
            break;
        }
        $id = (string) $id;
        if (in_array($id, FLY_PILOT_LOCATIONS, true) && !empty($value)) {
            $out['maps'][$id] = true;
            $n++;
        }
    }

    $online = is_array($raw['online'] ?? null) ? $raw['online'] : [];
    foreach (FLY_PILOT_ONLINE_KEYS as $key) {
        $out['online'][$key] = flyPilotClampInt($online[$key] ?? 0, 0, 1000000);
    }

    $streak = is_array($raw['streak'] ?? null) ? $raw['streak'] : [];
    $lastDay = (string) ($streak['lastDay'] ?? '');
    $out['streak'] = [
        'days' => flyPilotClampInt($streak['days'] ?? 0, 0, 100000),
        'best' => flyPilotClampInt($streak['best'] ?? 0, 0, 100000),
        'lastDay' => flyPilotValidDay($lastDay) ? $lastDay : '',
    ];
    return $out;
}

/**
 * Мононное слияние статистики (как pilotMergeLocal в achievements.js):
 * счётчики только растут, лучшее время — минимум, отметки/карты — union.
 */
function flyPilotStatsMerge(array $base, array $incoming): array
{
    $a = flyPilotStatsNormalize($base);
    $b = flyPilotStatsNormalize($incoming);
    foreach (['flights', 'gates', 'flightSec', 'distanceKm', 'restarts', 'freeSec'] as $k) {
        $a[$k] = max($a[$k], $b[$k]);
    }
    foreach (['softLanding', 'lowBattery', 'motorFail', 'cleanRun', 'acroTrack'] as $k) {
        $a['style'][$k] = !empty($a['style'][$k]) || !empty($b['style'][$k]);
    }
    $a['style']['cleanRuns'] = max((int) $a['style']['cleanRuns'], (int) $b['style']['cleanRuns']);
    foreach ($b['levels'] as $id => $bl) {
        if (!isset($a['levels'][$id])) {
            $a['levels'][$id] = $bl;
            continue;
        }
        $al = $a['levels'][$id];
        $al['stars'] = max((int) $al['stars'], (int) $bl['stars']);
        $al['best'] = ($al['best'] > 0 && $bl['best'] > 0)
            ? min((float) $al['best'], (float) $bl['best'])
            : max((float) $al['best'], (float) $bl['best']);
        $al['runs'] = max((int) $al['runs'], (int) $bl['runs']);
        $al['clean'] = !empty($al['clean']) || !empty($bl['clean']);
        $al['acro'] = !empty($al['acro']) || !empty($bl['acro']);
        $a['levels'][$id] = $al;
    }
    foreach ($b['tracks'] as $key => $bt) {
        if (!isset($a['tracks'][$key])) {
            $a['tracks'][$key] = $bt;
            continue;
        }
        $at = $a['tracks'][$key];
        $at['stars'] = max((int) $at['stars'], (int) $bt['stars']);
        $at['best'] = ($at['best'] > 0 && $bt['best'] > 0)
            ? min((float) $at['best'], (float) $bt['best'])
            : max((float) $at['best'], (float) $bt['best']);
        $at['runs'] = max((int) $at['runs'], (int) $bt['runs']);
        $at['clean'] = !empty($at['clean']) || !empty($bt['clean']);
        $a['tracks'][$key] = $at;
    }
    foreach ($b['maps'] as $id => $value) {
        if (!empty($value)) {
            $a['maps'][$id] = true;
        }
    }
    foreach (FLY_PILOT_ONLINE_KEYS as $key) {
        $a['online'][$key] = max((int) $a['online'][$key], (int) $b['online'][$key]);
    }
    $sa = $a['streak'];
    $sb = $b['streak'];
    if ($sb['lastDay'] !== '' && ($sa['lastDay'] === '' || $sb['lastDay'] > $sa['lastDay'])) {
        $sa['lastDay'] = $sb['lastDay'];
        $sa['days'] = max(0, (int) $sb['days']);
    } elseif ($sb['lastDay'] !== '' && $sb['lastDay'] === $sa['lastDay']) {
        $sa['days'] = max((int) $sa['days'], (int) $sb['days']);
    }
    $sa['best'] = max((int) $sa['best'], (int) $sb['best']);
    $a['streak'] = $sa;
    return $a;
}

/** Сохранённая статистика пилота или null, если она ещё не синхронизирована. */
function flyPilotStatsLoad(PDO $db, int $userId): ?array
{
    $st = $db->prepare('SELECT stats_json, updated_at FROM pilot_stats WHERE user_id = ?');
    $st->execute([$userId]);
    $row = $st->fetch();
    if (!$row) {
        return null;
    }
    $decoded = json_decode((string) $row['stats_json'], true);
    return [
        'stats' => flyPilotStatsNormalize($decoded),
        'updatedAt' => (int) $row['updated_at'],
    ];
}

/** Принять присланную статистику, монотонно слить с прежней и сохранить. */
function flyPilotStatsSave(PDO $db, int $userId, $incoming, ?int $now = null): array
{
    $cur = flyPilotStatsLoad($db, $userId);
    $merged = flyPilotStatsMerge($cur ? $cur['stats'] : flyPilotEmptyStats(), is_array($incoming) ? $incoming : []);
    $now = $now ?? time();
    $db->prepare(
        'INSERT INTO pilot_stats (user_id, stats_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET stats_json = excluded.stats_json, updated_at = excluded.updated_at'
    )->execute([$userId, json_encode($merged, JSON_UNESCAPED_UNICODE), $now]);
    return $merged;
}

function flyPilotDayKey(int $ts): string
{
    return gmdate('Y-m-d', $ts + FLY_PILOT_TZ_OFFSET);
}

function flyPilotDayAdd(string $day, int $delta): string
{
    $d = DateTimeImmutable::createFromFormat('!Y-m-d', $day, new DateTimeZone('UTC'));
    if (!$d) {
        return gmdate('Y-m-d', time() + FLY_PILOT_TZ_OFFSET);
    }
    if ($delta !== 0) {
        $d = $d->modify(($delta > 0 ? '+' : '') . $delta . ' days');
    }
    return $d->format('Y-m-d');
}

function flyPilotValidDay($day): bool
{
    $s = (string) $day;
    if (!preg_match('/^\d{4}-\d{2}-\d{2}$/', $s)) {
        return false;
    }
    $d = DateTimeImmutable::createFromFormat('!Y-m-d', $s, new DateTimeZone('UTC'));
    return $d !== false && $d->format('Y-m-d') === $s;
}

function flyPilotRankIndex(int $xp): int
{
    $idx = 0;
    foreach (FLY_PILOT_RANKS as $i => $r) {
        if ($xp >= (int) $r['xp']) {
            $idx = $i;
        } else {
            break;
        }
    }
    return $idx;
}

function flyPilotRankInfo(int $xp): array
{
    $idx = flyPilotRankIndex($xp);
    $r = FLY_PILOT_RANKS[$idx];
    return ['index' => $idx, 'rankId' => (string) $r['id'], 'title' => (string) $r['title'], 'xp' => $xp];
}

function flyPilotWindowXp(PDO $db, int $userId, string $day): int
{
    $from = flyPilotDayAdd($day, -(FLY_PILOT_WINDOW_DAYS - 1));
    $stmt = $db->prepare('SELECT COALESCE(SUM(xp), 0) FROM pilot_ledger WHERE user_id = ? AND day BETWEEN ? AND ?');
    $stmt->execute([$userId, $from, $day]);
    return max(0, (int) $stmt->fetchColumn());
}

function flyPilotLedgerInsert(PDO $db, int $userId, string $key, string $kind, string $day, int $xp): bool
{
    if ($xp <= 0) {
        return false;
    }
    $stmt = $db->prepare(
        'INSERT OR IGNORE INTO pilot_ledger (user_id, day, key, xp, kind, created_at)
         VALUES (?, ?, ?, ?, ?, ?)'
    );
    $stmt->execute([$userId, $day, $key, $xp, $kind, time()]);
    return $stmt->rowCount() > 0;
}

/**
 * Дополнить журнал начислениями из архива: одиночные рекорды (звёзды по
 * трассе/режиму) и сетевые/соревновательные заезды (участие + место).
 * Ключи совпадают с клиентскими (solo) либо уникальны для архива (race).
 */
function flyPilotSyncArchive(PDO $db, int $userId): void
{
    $stmt = $db->prepare('SELECT track, mode, stars, best_at FROM solo_records WHERE user_id = ? AND stars >= 1');
    $stmt->execute([$userId]);
    foreach ($stmt->fetchAll() as $row) {
        $track = (string) $row['track'];
        if (!in_array($track, FLY_PILOT_TRACKS, true)) {
            continue;
        }
        $mode = (string) $row['mode'] === 'acro' ? 'acro' : 'angle';
        $stars = max(0, min(3, (int) $row['stars']));
        $at = (int) $row['best_at'] > 0 ? (int) $row['best_at'] : time();
        $day = flyPilotDayKey($at);
        for ($lv = 1; $lv <= $stars; $lv++) {
            flyPilotLedgerInsert(
                $db, $userId,
                'sm:' . $track . ':' . $mode . ':' . $lv,
                'solo', $day, (int) FLY_PILOT_XP['solo'][$lv]
            );
        }
    }
    /* Участник заезда: финишировал, сошёл или успел пройти хотя бы ворота.
       DNS-строки без прогресса участием не считаются (как и на клиенте). */
    $part = '(r2.done = 1 OR r2.failed = 1 OR r2.prog > 0)';
    /* Один агрегированный JOIN вместо коррелированного COUNT(*) на каждую
       строку архива (F-07: меньше работы под write-транзакцией). */
    $stmt = $db->prepare(
        "SELECT r.event_id, r.place, r.done, r.failed, r.prog, e.finished_at, t.total
         FROM race_rows r
         JOIN race_events e ON e.id = r.event_id
         JOIN (
             SELECT event_id, COUNT(*) AS total FROM race_rows r2
              WHERE r2.user_id > 0 AND {$part}
              GROUP BY event_id
         ) t ON t.event_id = r.event_id
         WHERE r.user_id = ? AND r.event_id > 0 AND (r.done = 1 OR r.failed = 1 OR r.prog > 0)
         ORDER BY r.event_id ASC"
    );
    $stmt->execute([$userId]);
    $raceCap = (int) (FLY_PILOT_XP['race_daily_cap'] ?? 150);
    $usedByDay = [];
    $sumStmt = $db->prepare(
        "SELECT COALESCE(SUM(xp), 0) FROM pilot_ledger
          WHERE user_id = ? AND day = ? AND kind = 'race'"
    );
    foreach ($stmt->fetchAll() as $row) {
        $total = (int) $row['total'];
        if ($total < 1) {
            continue;
        }
        $place = (int) $row['place'];
        $done = (int) $row['done'] === 1;
        $xp = (int) FLY_PILOT_XP['race_base'];
        if ($done && $place >= 1 && $place <= $total && $total >= 2) {
            $xp += (int) round((int) FLY_PILOT_XP['race_place_max'] * ($total - $place) / max(1, $total - 1));
        }
        $at = (int) $row['finished_at'] > 0 ? (int) $row['finished_at'] : time();
        $day = flyPilotDayKey($at);
        $key = 'ra:' . (int) $row['event_id'] . ':' . $userId;
        if (!array_key_exists($day, $usedByDay)) {
            $sumStmt->execute([$userId, $day]);
            $usedByDay[$day] = max(0, (int) $sumStmt->fetchColumn());
        }
        $left = max(0, $raceCap - $usedByDay[$day]);
        $grant = min($xp, $left);
        if ($grant <= 0) {
            continue;
        }
        if (flyPilotLedgerInsert($db, $userId, $key, 'race', $day, $grant)) {
            $usedByDay[$day] += $grant;
        }
    }
}

/** Есть ли запись журнала с данным ключом (или префиксом) у пользователя. */
function flyPilotLedgerCount(PDO $db, int $userId, string $prefix): int
{
    $stmt = $db->prepare(
        'SELECT COUNT(*) FROM pilot_ledger
          WHERE user_id = ? AND substr(key, 1, length(?)) = ?'
    );
    $stmt->execute([$userId, $prefix, $prefix]);
    return max(0, (int) $stmt->fetchColumn());
}

function flyPilotLedgerHas(PDO $db, int $userId, string $key): bool
{
    $stmt = $db->prepare('SELECT 1 FROM pilot_ledger WHERE user_id = ? AND key = ? LIMIT 1');
    $stmt->execute([$userId, $key]);
    return (bool) $stmt->fetchColumn();
}

/** Снимок ранга на сегодня (создаётся один раз в сутки и не меняется). */
function flyPilotEnsureRank(PDO $db, int $userId, ?int $now = null, bool $syncArchive = true): array
{
    $now = $now ?? time();
    $today = flyPilotDayKey($now);
    if ($syncArchive) {
        flyPilotSyncArchive($db, $userId);
    }
    $st = $db->prepare('SELECT window_xp, rank_index, created_at FROM pilot_rank_snapshots WHERE user_id = ? AND day = ?');
    $st->execute([$userId, $today]);
    $row = $st->fetch();
    if (!$row) {
        /* Ранг дня фиксирует окно, закончившееся ВЧЕРА: заработанное сегодня
           попадёт в ранг только завтра, независимо от порядка запросов. */
        $windowXp = flyPilotWindowXp($db, $userId, flyPilotDayAdd($today, -1));
        $idx = flyPilotRankIndex($windowXp);
        $db->prepare(
            'INSERT OR IGNORE INTO pilot_rank_snapshots (user_id, day, window_xp, rank_index, created_at)
             VALUES (?, ?, ?, ?, ?)'
        )->execute([$userId, $today, $windowXp, $idx, $now]);
        $st->execute([$userId, $today]);
        $row = $st->fetch();
    }
    $windowXp = max(0, (int) ($row['window_xp'] ?? 0));
    $info = flyPilotRankInfo($windowXp);
    return [
        'day' => $today,
        'windowXp' => $windowXp,
        'index' => $info['index'],
        'rankId' => $info['rankId'],
        'title' => $info['title'],
    ];
}

function flyPilotState(PDO $db, int $userId, ?int $now = null, bool $syncArchive = true): array
{
    $now = $now ?? time();
    $rank = flyPilotEnsureRank($db, $userId, $now, $syncArchive);
    $today = $rank['day'];
    $from = flyPilotDayAdd($today, -(FLY_PILOT_WINDOW_DAYS - 1));
    $daily = [];
    $st = $db->prepare(
        'SELECT day, SUM(xp) AS xp FROM pilot_ledger
         WHERE user_id = ? AND day BETWEEN ? AND ? GROUP BY day'
    );
    $st->execute([$userId, $from, $today]);
    foreach ($st->fetchAll() as $row) {
        $daily[(string) $row['day']] = max(0, (int) $row['xp']);
    }
    $st = $db->prepare('SELECT COALESCE(SUM(xp), 0) FROM pilot_ledger WHERE user_id = ?');
    $st->execute([$userId]);
    $xpTotal = max(0, (int) $st->fetchColumn());

    $ach = [];
    $st = $db->prepare('SELECT achievement_id, unlocked_at, verified FROM pilot_achievements WHERE user_id = ?');
    $st->execute([$userId]);
    foreach ($st->fetchAll() as $row) {
        $ach[(string) $row['achievement_id']] = [
            'at' => ((int) $row['unlocked_at']) * 1000,
            'verified' => (int) $row['verified'] === 1,
        ];
    }

    $tomorrow = flyPilotDayAdd($today, 1);
    $forecastXp = flyPilotWindowXp($db, $userId, $tomorrow);
    $forecastInfo = flyPilotRankInfo($forecastXp);

    $midnight = (int) (intdiv($now + FLY_PILOT_TZ_OFFSET, 86400) + 1) * 86400 - FLY_PILOT_TZ_OFFSET;
    return [
        'day' => $today,
        'serverNow' => $now * 1000,
        'rank' => $rank,
        'forecast' => [
            'day' => $tomorrow,
            'windowXp' => $forecastXp,
            'index' => $forecastInfo['index'],
            'rankId' => $forecastInfo['rankId'],
            'title' => $forecastInfo['title'],
        ],
        'dailyXp' => $daily,
        'xpTotal' => $xpTotal,
        'achievements' => $ach,
        'nextUpdateAt' => $midnight * 1000,
    ];
}

/* ─── Администраторский просмотр «Лётных книжек» участников ─────────────
   Справочник участников = пользователи auth-web + все, у кого есть данные
   пилота или архива. Класс — актуальный из auth-web (основной класс).
   Список строится агрегатными запросами (без N+1), карточка — тем же
   flyPilotState(), что видит сам участник. */

/** Все user_id, встречающиеся в таблицах пилота и архива. */
function flyPilotAdminDbUserIds(PDO $db): array
{
    $ids = [];
    $sql = 'SELECT user_id FROM pilot_ledger WHERE user_id > 0
            UNION SELECT user_id FROM pilot_rank_snapshots WHERE user_id > 0
            UNION SELECT user_id FROM pilot_achievements WHERE user_id > 0
            UNION SELECT user_id FROM pilot_stats WHERE user_id > 0
            UNION SELECT user_id FROM solo_records WHERE user_id > 0
            UNION SELECT user_id FROM race_rows WHERE user_id > 0';
    foreach ($db->query($sql)->fetchAll(PDO::FETCH_COLUMN) as $id) {
        $id = (int) $id;
        if ($id > 0) {
            $ids[$id] = true;
        }
    }
    return array_keys($ids);
}

/** Имена из архива (последнее непустое) — запасной вариант для не-auth-web id. */
function flyPilotAdminArchiveNames(PDO $db): array
{
    $names = [];
    $st = $db->query("SELECT user_id, name FROM race_rows WHERE user_id > 0 AND name <> '' ORDER BY id ASC");
    foreach ($st->fetchAll() as $row) {
        $names[(int) $row['user_id']] = (string) $row['name'];
    }
    $st = $db->query("SELECT user_id, name FROM solo_records WHERE user_id > 0 AND name <> '' ORDER BY id ASC");
    foreach ($st->fetchAll() as $row) {
        $names[(int) $row['user_id']] = (string) $row['name'];
    }
    return $names;
}

/**
 * Справочник участников для страницы администратора.
 * $authUsers/$classMap можно передать заранее (тесты, повторное использование);
 * null — загрузить из auth-web (getUsers/группы+членство) с кэшем сессии.
 * @return array{authOk:bool,users:array<int,array{user_id:int,name:string,class_name:string,in_auth:bool}>}
 */
function flyPilotAdminDirectory(PDO $db, ?array $authUsers = null, ?array $classMap = null, bool $force = false): array
{
    $authOk = true;
    if ($authUsers === null) {
        $list = AuthClient::getUsers($force);
        $authOk = is_array($list);
        $authUsers = $authOk ? $list : [];
    }
    $users = [];
    foreach ($authUsers as $u) {
        if (!is_array($u)) {
            continue;
        }
        $uid = (int) ($u['id'] ?? 0);
        if ($uid <= 0) {
            continue;
        }
        $name = trim((string) ($u['display_name'] ?? ''));
        if ($name === '') {
            $name = trim((string) ($u['login'] ?? ''));
        }
        if ($name === '') {
            $name = 'Участник ' . $uid;
        }
        $users[$uid] = [
            'user_id' => $uid,
            'name' => mb_substr($name, 0, FLY_NAME_MAX),
            'class_name' => '',
            'in_auth' => true,
        ];
    }
    $dbIds = flyPilotAdminDbUserIds($db);
    $archiveNames = null;
    foreach ($dbIds as $uid) {
        if (isset($users[$uid])) {
            continue;
        }
        if ($archiveNames === null) {
            $archiveNames = flyPilotAdminArchiveNames($db);
        }
        $name = trim((string) ($archiveNames[$uid] ?? ''));
        if ($name === '') {
            $name = 'Участник ' . $uid;
        }
        $users[$uid] = [
            'user_id' => $uid,
            'name' => mb_substr($name, 0, FLY_NAME_MAX),
            'class_name' => '',
            'in_auth' => false,
        ];
    }
    if ($classMap === null) {
        $classMap = flyResultsClassNamesLive(array_keys($users), $force);
        if (!is_array($classMap)) {
            $classMap = [];
        }
    }
    foreach ($classMap as $uid => $className) {
        $uid = (int) $uid;
        if (isset($users[$uid])) {
            $users[$uid]['class_name'] = (string) $className;
        }
    }
    return ['authOk' => $authOk, 'users' => $users];
}

/**
 * Список участников с краткой сводкой для администратора.
 * Фильтры: class (точный класс или '__none__'), q (поиск по имени/классу),
 * sort (xp|total|class|name; по умолчанию xp — по убыванию опыта за 30 дней),
 * page, per (25/50/100).
 */
function flyPilotAdminBuildList(PDO $db, array $directory, array $filters, ?int $now = null): array
{
    $now = $now ?? time();
    $today = flyPilotDayKey($now);
    /* Окно сегодняшнего ранга — 30 дней, заканчивающихся вчера. */
    $windowFrom = flyPilotDayAdd($today, -FLY_PILOT_WINDOW_DAYS);
    $windowTo = flyPilotDayAdd($today, -1);

    $ledger = [];
    $st = $db->prepare(
        'SELECT user_id,
                COALESCE(SUM(xp), 0) AS xp_total,
                COALESCE(SUM(CASE WHEN day = ? THEN xp ELSE 0 END), 0) AS today_xp,
                COALESCE(SUM(CASE WHEN day BETWEEN ? AND ? THEN xp ELSE 0 END), 0) AS window_xp,
                MAX(day) AS last_day
           FROM pilot_ledger GROUP BY user_id'
    );
    $st->execute([$today, $windowFrom, $windowTo]);
    foreach ($st->fetchAll() as $r) {
        $ledger[(int) $r['user_id']] = $r;
    }
    $snap = [];
    $st = $db->prepare('SELECT user_id, window_xp FROM pilot_rank_snapshots WHERE day = ?');
    $st->execute([$today]);
    foreach ($st->fetchAll() as $r) {
        $snap[(int) $r['user_id']] = (int) $r['window_xp'];
    }
    $achCount = [];
    foreach ($db->query('SELECT user_id, COUNT(*) AS c FROM pilot_achievements GROUP BY user_id')->fetchAll() as $r) {
        $achCount[(int) $r['user_id']] = (int) $r['c'];
    }
    $statsRows = [];
    foreach ($db->query('SELECT user_id, stats_json, updated_at FROM pilot_stats')->fetchAll() as $r) {
        $decoded = json_decode((string) $r['stats_json'], true);
        $statsRows[(int) $r['user_id']] = [
            'stats' => flyPilotStatsNormalize($decoded),
            'updatedAt' => (int) $r['updated_at'],
        ];
    }

    $rows = [];
    foreach (($directory['users'] ?? []) as $uid => $u) {
        $uid = (int) $uid;
        if ($uid <= 0) {
            continue;
        }
        $l = $ledger[$uid] ?? null;
        $windowXp = array_key_exists($uid, $snap)
            ? $snap[$uid]
            : max(0, (int) ($l['window_xp'] ?? 0));
        $rankInfo = flyPilotRankInfo($windowXp);
        $stat = $statsRows[$uid] ?? null;
        $s = $stat ? $stat['stats'] : flyPilotEmptyStats();
        $rows[] = [
            'user_id' => $uid,
            'name' => (string) ($u['name'] ?? ('Участник ' . $uid)),
            'class_name' => (string) ($u['class_name'] ?? ''),
            'rank' => [
                'day' => $today,
                'windowXp' => $windowXp,
                'index' => $rankInfo['index'],
                'rankId' => $rankInfo['rankId'],
                'title' => $rankInfo['title'],
            ],
            'xpTotal' => max(0, (int) ($l['xp_total'] ?? 0)),
            'todayXp' => max(0, (int) ($l['today_xp'] ?? 0)),
            'achievements' => $achCount[$uid] ?? 0,
            'flights' => (int) $s['flights'],
            'flightSec' => (float) $s['flightSec'],
            'gates' => (int) $s['gates'],
            'hasStats' => $stat !== null,
            'statsUpdatedAt' => $stat ? $stat['updatedAt'] : 0,
            'lastActiveDay' => (string) ($l['last_day'] ?? ''),
        ];
    }

    $class = trim((string) ($filters['class'] ?? ''));
    $q = trim((string) ($filters['q'] ?? ''));
    $qNorm = $q !== ''
        ? mb_strtolower(preg_replace('/\s+/u', ' ', $q) ?? $q, 'UTF-8')
        : '';
    if ($class !== '' || $qNorm !== '') {
        $rows = array_values(array_filter($rows, static function (array $r) use ($class, $qNorm): bool {
            if ($class !== '') {
                if ($class === '__none__') {
                    if ($r['class_name'] !== '') {
                        return false;
                    }
                } elseif ($r['class_name'] !== $class) {
                    return false;
                }
            }
            if ($qNorm !== '') {
                $hay = mb_strtolower($r['name'] . ' ' . $r['class_name'], 'UTF-8');
                if (mb_strpos($hay, $qNorm) === false) {
                    return false;
                }
            }
            return true;
        }));
    }

    $sort = (string) ($filters['sort'] ?? 'xp');
    usort($rows, static function (array $a, array $b) use ($sort): int {
        $byClass = strnatcasecmp($a['class_name'], $b['class_name']);
        $byName = strnatcasecmp($a['name'], $b['name']);
        if ($sort === 'xp' || $sort === 'total') {
            $ka = $sort === 'xp' ? $a['rank']['windowXp'] : $a['xpTotal'];
            $kb = $sort === 'xp' ? $b['rank']['windowXp'] : $b['xpTotal'];
            if ($ka !== $kb) {
                return $kb <=> $ka;
            }
            if ($a['xpTotal'] !== $b['xpTotal']) {
                return $b['xpTotal'] <=> $a['xpTotal'];
            }
            return $byClass ?: $byName;
        }
        if ($sort === 'name') {
            return $byName ?: $byClass;
        }
        return $byClass ?: $byName;
    });

    $classSet = [];
    foreach (($directory['users'] ?? []) as $u) {
        $c = (string) ($u['class_name'] ?? '');
        if ($c !== '') {
            $classSet[$c] = true;
        }
    }
    $classes = array_keys($classSet);
    usort($classes, static fn($a, $b): int => strnatcasecmp((string) $a, (string) $b));

    $per = (int) ($filters['per'] ?? 25);
    if (!in_array($per, [25, 50, 100], true)) {
        $per = 25;
    }
    $total = count($rows);
    $pages = max(1, (int) ceil($total / $per));
    $page = max(1, min($pages, (int) ($filters['page'] ?? 1)));
    $offset = ($page - 1) * $per;

    return [
        'total' => $total,
        'page' => $page,
        'per' => $per,
        'pages' => $pages,
        'participants' => array_slice($rows, $offset, $per),
        'facets' => ['classes' => array_map('strval', $classes)],
    ];
}

/** Подробная «Лётная книжка» одного участника для администратора. */
function flyPilotAdminBuildView(PDO $db, array $directory, int $userId, ?int $now = null): ?array
{
    $uid = (int) $userId;
    $u = $directory['users'][$uid] ?? null;
    if (!$u) {
        return null;
    }
    $now = $now ?? time();
    $state = flyPilotState($db, $uid, $now);
    $stat = flyPilotStatsLoad($db, $uid);
    return [
        'participant' => [
            'user_id' => $uid,
            'name' => (string) ($u['name'] ?? ('Участник ' . $uid)),
            'class_name' => (string) ($u['class_name'] ?? ''),
        ],
        'state' => $state,
        'stats' => $stat ? $stat['stats'] : flyPilotEmptyStats(),
        'hasStats' => $stat !== null,
        'statsUpdatedAt' => $stat ? $stat['updatedAt'] : 0,
    ];
}

/** Проверка «подтверждаемого» достижения по архиву. */
function flyPilotVerifyAchievement(PDO $db, int $userId, string $id): bool
{
    $one = static function (PDO $db, string $sql, array $params) {
        $st = $db->prepare($sql);
        $st->execute($params);
        return $st->fetchColumn();
    };
    $tracksDone = static function (PDO $db, int $userId, array $only = []): int {
        $st = $db->prepare('SELECT DISTINCT track FROM solo_records WHERE user_id = ? AND stars >= 1');
        $st->execute([$userId]);
        $n = 0;
        foreach ($st->fetchAll(PDO::FETCH_COLUMN) as $t) {
            if (!$only || in_array((string) $t, $only, true)) {
                $n++;
            }
        }
        return $n;
    };
    $eventTotal = '(SELECT COUNT(*) FROM race_rows r2 WHERE r2.event_id = r.event_id AND r2.user_id > 0 AND (r2.done = 1 OR r2.failed = 1 OR r2.prog > 0))';
    $part = '(done = 1 OR failed = 1 OR prog > 0)';
    switch ($id) {
        case 'first-track': return $tracksDone($db, $userId) >= 1;
        case 'five-tracks': return $tracksDone($db, $userId) >= 5;
        case 'ten-tracks': return $tracksDone($db, $userId) >= 10;
        case 'all-tracks': return $tracksDone($db, $userId) >= count(FLY_PILOT_TRACKS);
        case 'utt-master': return $tracksDone($db, $userId, FLY_PILOT_UTT) >= 4;
        case 'long-haul': return $tracksDone($db, $userId, FLY_PILOT_LONG_TRACKS) >= 1;
        case 'first-three-star':
            return (int) $one($db, 'SELECT COUNT(*) FROM solo_records WHERE user_id = ? AND stars >= 3', [$userId]) >= 1;
        case 'ten-three-star':
            return (int) $one(
                $db,
                "SELECT COUNT(*) FROM (SELECT DISTINCT track || '|' || mode FROM solo_records WHERE user_id = ? AND stars >= 3)",
                [$userId]
            ) >= 10;
        case 'all-angle-three':
            return (int) $one($db, "SELECT COUNT(DISTINCT track) FROM solo_records WHERE user_id = ? AND mode = 'angle' AND stars >= 3", [$userId]) >= count(FLY_PILOT_TRACKS);
        case 'all-acro-three':
            return (int) $one($db, "SELECT COUNT(DISTINCT track) FROM solo_records WHERE user_id = ? AND mode = 'acro' AND stars >= 3", [$userId]) >= count(FLY_PILOT_TRACKS);
        case 'first-net':
            return (int) $one($db, "SELECT COUNT(*) FROM race_rows WHERE user_id = ? AND {$part}", [$userId]) >= 1;
        case 'podium':
            return (int) $one(
                $db,
                'SELECT COUNT(*) FROM race_rows r WHERE r.user_id = ? AND r.done = 1 AND r.place BETWEEN 1 AND 3 AND ' . $eventTotal . ' >= 2',
                [$userId]
            ) >= 1;
        case 'win':
            return (int) $one(
                $db,
                'SELECT COUNT(*) FROM race_rows r WHERE r.user_id = ? AND r.done = 1 AND r.place = 1 AND ' . $eventTotal . ' >= 2',
                [$userId]
            ) >= 1;
        case 'five-races':
            return (int) $one($db, "SELECT COUNT(DISTINCT event_id) FROM race_rows WHERE user_id = ? AND {$part}", [$userId]) >= 5;
        case 'five-wins':
            return (int) $one(
                $db,
                'SELECT COUNT(DISTINCT r.event_id) FROM race_rows r WHERE r.user_id = ? AND r.done = 1 AND r.place = 1 AND ' . $eventTotal . ' >= 2',
                [$userId]
            ) >= 5;
        case 'full-grid':
            return (int) $one(
                $db,
                'SELECT COUNT(*) FROM race_rows r WHERE r.user_id = ? AND ' . $part . ' AND ' . $eventTotal . ' >= 6',
                [$userId]
            ) >= 1;
        default:
            return empty(FLY_PILOT_ACH[$id]['verified']);
    }
}

/** Ключ события в формате клиентской очереди pending (для ack). */
function flyPilotClientEventKey(array $ev): string
{
    $kind = (string) ($ev['kind'] ?? '');
    $ref = trim((string) ($ev['ref'] ?? ''));
    $mode = (string) ($ev['mode'] ?? 'angle');
    $level = max(1, min(3, (int) ($ev['level'] ?? 1)));
    switch ($kind) {
        case 'lesson': return 'ls:' . $ref;
        case 'lesson_clean': return 'lc:' . $ref;
        case 'solo': return 'sm:' . $ref . ':' . $mode . ':' . $level;
        case 'map': return 'mp:' . $ref;
        case 'streak': return 'st:' . $ref;
        case 'streak_week': return 'sw:' . $ref;
        default: return $kind . ':' . $ref . (!empty($ev['mode']) ? ':' . $ev['mode'] : '')
            . (!empty($ev['level']) ? ':' . $ev['level'] : '');
    }
}

/** Есть ли в журнале подтверждённая активность (не серия/ачивка) за день. */
function flyPilotDayHasActivity(PDO $db, int $userId, string $day): bool
{
    $stmt = $db->prepare(
        "SELECT 1 FROM pilot_ledger
          WHERE user_id = ? AND day = ? AND kind IN ('lesson','lesson_clean','solo','race')
          LIMIT 1"
    );
    $stmt->execute([$userId, $day]);
    return (bool) $stmt->fetchColumn();
}

/** Разобрать клиентское событие в запись журнала; null — отбросить. */
function flyPilotNormalizeClientEvent(array $ev, string $today, PDO $db, int $userId): ?array
{
    $kind = (string) ($ev['kind'] ?? '');
    $ref = trim((string) ($ev['ref'] ?? ''));
    $day = (string) ($ev['day'] ?? '');
    if (!flyPilotValidDay($day)) {
        $day = $today;
    }
    if ($day > $today) {
        $day = $today;
    }
    $oldest = flyPilotDayAdd($today, -400);
    if ($day < $oldest) {
        return null;
    }
    switch ($kind) {
        case 'lesson':
            if (!in_array($ref, FLY_PILOT_LESSONS, true)) {
                return null;
            }
            return ['kind' => $kind, 'key' => 'ls:' . $ref, 'day' => $day, 'xp' => (int) FLY_PILOT_XP['lesson']];
        case 'lesson_clean':
            if (!in_array($ref, FLY_PILOT_LESSONS, true)) {
                return null;
            }
            if (!flyPilotLedgerHas($db, $userId, 'ls:' . $ref)) {
                return null;
            }
            return ['kind' => $kind, 'key' => 'lc:' . $ref, 'day' => $day, 'xp' => (int) FLY_PILOT_XP['lesson_clean']];
        case 'solo':
            $mode = (string) ($ev['mode'] ?? '');
            $level = (int) ($ev['level'] ?? 0);
            if (!in_array($ref, FLY_PILOT_TRACKS, true) || !in_array($mode, ['angle', 'acro'], true)
                || $level < 1 || $level > 3) {
                return null;
            }
            /* Звезда должна быть подтверждена архивом одиночных рекордов. */
            $st = $db->prepare('SELECT stars FROM solo_records WHERE user_id = ? AND track = ? AND mode = ?');
            $st->execute([$userId, $ref, $mode]);
            if ((int) $st->fetchColumn() < $level) {
                return null;
            }
            return [
                'kind' => $kind, 'key' => 'sm:' . $ref . ':' . $mode . ':' . $level, 'day' => $day,
                'xp' => (int) FLY_PILOT_XP['solo'][$level],
            ];
        case 'map':
            if (!in_array($ref, FLY_PILOT_LOCATIONS, true)) {
                return null;
            }
            return ['kind' => $kind, 'key' => 'mp:' . $ref, 'day' => $day, 'xp' => (int) FLY_PILOT_XP['map']];
        case 'streak':
            if (!flyPilotValidDay($ref)) {
                return null;
            }
            $d = min($ref, $today);
            if ($d < $oldest) {
                return null;
            }
            if (!flyPilotDayHasActivity($db, $userId, $d)) {
                return null;
            }
            return ['kind' => $kind, 'key' => 'st:' . $d, 'day' => $d, 'xp' => (int) FLY_PILOT_XP['streak']];
        case 'streak_week':
            if (!flyPilotValidDay($ref)) {
                return null;
            }
            $d = min($ref, $today);
            if ($d < $oldest) {
                return null;
            }
            /* Недельная серия — только если в журнале есть 7 подряд дней st:. */
            for ($i = 0; $i < 7; $i++) {
                if (!flyPilotLedgerHas($db, $userId, 'st:' . flyPilotDayAdd($d, -$i))) {
                    return null;
                }
            }
            return ['kind' => $kind, 'key' => 'sw:' . $d, 'day' => $d, 'xp' => (int) FLY_PILOT_XP['streak_week']];
        default:
            return null;
    }
}

/** Предпосылки неверифицируемых достижений по журналу (анти-подделка XP). */
function flyPilotAchievementPrereq(PDO $db, int $userId, string $id, array $counts): bool
{
    $ls = (int) ($counts['ls'] ?? 0);
    $lc = (int) ($counts['lc'] ?? 0);
    $mp = (int) ($counts['mp'] ?? 0);
    $sm = (int) ($counts['sm'] ?? 0);
    $ra = (int) ($counts['ra'] ?? 0);
    $st = (int) ($counts['st'] ?? 0);
    $one = static function (PDO $db, string $sql, array $params): int {
        $st = $db->prepare($sql);
        $st->execute($params);
        return (int) $st->fetchColumn();
    };
    switch ($id) {
        case 'first-lesson': return $ls >= 1;
        case 'all-lessons': return $ls >= count(FLY_PILOT_LESSONS);
        case 'clean-lessons': return $lc >= 10;
        case 'acro-basics': return $ls >= 5;
        case 'soft-landing': return $ls >= 1;
        case 'low-battery': return ($ls + $sm + $ra) >= 1;
        case 'motor-fail': return $ls >= 1;
        case 'clean-run': return $sm >= 1;
        case 'acro-track': return $one($db, "SELECT COUNT(*) FROM pilot_ledger WHERE user_id = ? AND key LIKE 'sm:%:acro:%'", [$userId]) >= 1;
        case 'five-clean': return $sm >= 5;
        case 'first-map': return $mp >= 1;
        case 'all-free-maps':
            return flyPilotLedgerHas($db, $userId, 'mp:meadow')
                && flyPilotLedgerHas($db, $userId, 'mp:city')
                && flyPilotLedgerHas($db, $userId, 'mp:canyon');
        case 'ten-locations': return $mp >= 10;
        case 'all-locations': return $mp >= count(FLY_PILOT_LOCATIONS);
        case 'night-full':
            foreach (['metro', 'skyport', 'foundry', 'city17', 'ravenholm'] as $t) {
                if (!flyPilotLedgerHas($db, $userId, 'mp:' . $t)) {
                    return false;
                }
            }
            return true;
        case 'tournament':
        case 'pair-race':
        case 'comp-heat': return $ra >= 1;
        case 'flights-10': return ($ls + $lc + $sm + $ra) >= 10;
        case 'flights-50': return ($ls + $lc + $sm + $ra) >= 50;
        case 'flights-100': return ($ls + $lc + $sm + $ra) >= 100;
        case 'gates-500': return ($sm + $ra) >= 10;
        case 'streak-7': return $st >= 7;
        case 'night-acro':
            foreach (['metro', 'skyport', 'foundry', 'city17', 'ravenholm'] as $t) {
                if ($one($db, "SELECT COUNT(*) FROM pilot_ledger WHERE user_id = ? AND key LIKE ?", [$userId, 'sm:' . $t . ':acro:%']) < 1) {
                    return false;
                }
            }
            return true;
        case 'stubborn': return ($ls + $lc + $sm + $ra) >= 10;
        case 'marathon-day': return ($ls + $lc + $sm + $ra) >= 1;
        case 'all-modes': {
            $rows = $db->prepare("SELECT DISTINCT key FROM pilot_ledger WHERE user_id = ? AND key LIKE 'sm:%'");
            $rows->execute([$userId]);
            $seen = [];
            foreach ($rows->fetchAll(PDO::FETCH_COLUMN) as $key) {
                $parts = explode(':', (string) $key);
                if (count($parts) >= 4) {
                    $seen[$parts[1]][$parts[2]] = true;
                }
            }
            foreach ($seen as $modes) {
                if (!empty($modes['angle']) && !empty($modes['acro'])) {
                    return true;
                }
            }
            return false;
        }
        default:
            /* Прочие неверифицируемые достижения требуют хотя бы какой-то
               подтверждённой активности, а не пустого профиля. */
            return ($ls + $lc + $sm + $ra) >= 1;
    }
}

/** Приём очереди событий и достижений, затем канонический снимок. */
function flyPilotSync(PDO $db, int $userId, array $body, ?int $now = null): array
{
    $now = $now ?? time();
    $today = flyPilotDayKey($now);
    return FlyDb::immediateTxn($db, static function (PDO $db) use ($userId, $body, $now, $today): array {
        flyPilotSyncArchive($db, $userId);
        if (isset($body['stats']) && is_array($body['stats'])) {
            flyPilotStatsSave($db, $userId, $body['stats'], $now);
        }
        $events = is_array($body['events'] ?? null) ? array_slice($body['events'], 0, FLY_PILOT_EVENT_MAX) : [];
        $acceptedEvents = [];
        $rejectedEvents = [];
        /* Сначала обычные события (в т.ч. уроки/серии), затем streak_week:
           недельный бонус проверяет уже вставленные st:-ключи. */
        $ordered = [];
        foreach ($events as $raw) {
            if (!is_array($raw)) continue;
            $ordered[] = $raw;
        }
        usort($ordered, static function (array $a, array $b): int {
            $aw = (($a['kind'] ?? '') === 'streak_week') ? 1 : 0;
            $bw = (($b['kind'] ?? '') === 'streak_week') ? 1 : 0;
            return $aw <=> $bw;
        });
        foreach ($ordered as $raw) {
            $clientKey = flyPilotClientEventKey($raw);
            $ev = flyPilotNormalizeClientEvent($raw, $today, $db, $userId);
            if ($ev === null) {
                $rejectedEvents[] = $clientKey;
                continue;
            }
            flyPilotLedgerInsert($db, $userId, $ev['key'], $ev['kind'], $ev['day'], $ev['xp']);
            $acceptedEvents[] = $clientKey;
        }
        $counts = [
            'ls' => flyPilotLedgerCount($db, $userId, 'ls:'),
            'lc' => flyPilotLedgerCount($db, $userId, 'lc:'),
            'mp' => flyPilotLedgerCount($db, $userId, 'mp:'),
            'sm' => flyPilotLedgerCount($db, $userId, 'sm:'),
            'ra' => flyPilotLedgerCount($db, $userId, 'ra:'),
            'st' => flyPilotLedgerCount($db, $userId, 'st:'),
        ];
        $acceptedAchievements = [];
        $rejectedAchievements = [];
        $ach = is_array($body['achievements'] ?? null) ? array_slice($body['achievements'], 0, FLY_PILOT_ACH_MAX, true) : [];
        foreach ($ach as $id => $meta) {
            $id = (string) $id;
            if (!isset(FLY_PILOT_ACH[$id])) {
                $rejectedAchievements[] = $id;
                continue;
            }
            $verified = (bool) (FLY_PILOT_ACH[$id]['verified'] ?? false);
            if ($verified && !flyPilotVerifyAchievement($db, $userId, $id)) {
                $rejectedAchievements[] = $id;
                continue;
            }
            if (!$verified && !flyPilotAchievementPrereq($db, $userId, $id, $counts)) {
                $rejectedAchievements[] = $id;
                continue;
            }
            $at = is_array($meta) ? (int) (($meta['at'] ?? 0) / 1000) : 0;
            if ($at <= 0 || $at > $now + 300) {
                $at = $now;
            }
            $day = flyPilotDayKey($at);
            if ($day < flyPilotDayAdd($today, -400)) {
                $day = flyPilotDayAdd($today, -400);
            }
            if ($day > $today) {
                $day = $today;
            }
            $db->prepare(
                'INSERT OR IGNORE INTO pilot_achievements (user_id, achievement_id, unlocked_at, verified)
                 VALUES (?, ?, ?, ?)'
            )->execute([$userId, $id, $at, $verified ? 1 : 0]);
            flyPilotLedgerInsert(
                $db, $userId, 'ach:' . $id, 'achievement', $day, (int) FLY_PILOT_ACH[$id]['xp']
            );
            $acceptedAchievements[] = $id;
        }
        $state = flyPilotState($db, $userId, $now, false);
        $state['sync'] = [
            'acceptedEvents' => array_values(array_unique($acceptedEvents)),
            'rejectedEvents' => array_values(array_unique($rejectedEvents)),
            'acceptedAchievements' => array_values(array_unique($acceptedAchievements)),
            'rejectedAchievements' => array_values(array_unique($rejectedAchievements)),
        ];
        return $state;
    });
}
