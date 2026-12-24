<?php
declare(strict_types=1);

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
    $stmt = $db->prepare(
        'SELECT r.event_id, r.place, r.done, r.failed, e.finished_at,
                (SELECT COUNT(*) FROM race_rows r2 WHERE r2.event_id = r.event_id AND r2.user_id > 0) AS total
         FROM race_rows r JOIN race_events e ON e.id = r.event_id
         WHERE r.user_id = ? AND r.event_id > 0'
    );
    $stmt->execute([$userId]);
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
        flyPilotLedgerInsert(
            $db, $userId,
            'ra:' . (int) $row['event_id'] . ':' . $userId,
            'race', flyPilotDayKey($at), $xp
        );
    }
}

/** Снимок ранга на сегодня (создаётся один раз в сутки и не меняется). */
function flyPilotEnsureRank(PDO $db, int $userId, ?int $now = null): array
{
    $now = $now ?? time();
    $today = flyPilotDayKey($now);
    flyPilotSyncArchive($db, $userId);
    $st = $db->prepare('SELECT window_xp, rank_index, created_at FROM pilot_rank_snapshots WHERE user_id = ? AND day = ?');
    $st->execute([$userId, $today]);
    $row = $st->fetch();
    if (!$row) {
        $windowXp = flyPilotWindowXp($db, $userId, $today);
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

function flyPilotState(PDO $db, int $userId, ?int $now = null): array
{
    $now = $now ?? time();
    $rank = flyPilotEnsureRank($db, $userId, $now);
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
    $eventTotal = '(SELECT COUNT(*) FROM race_rows r2 WHERE r2.event_id = r.event_id AND r2.user_id > 0)';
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
            return (int) $one($db, 'SELECT COUNT(*) FROM race_rows WHERE user_id = ?', [$userId]) >= 1;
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
            return (int) $one($db, 'SELECT COUNT(DISTINCT event_id) FROM race_rows WHERE user_id = ?', [$userId]) >= 5;
        case 'five-wins':
            return (int) $one(
                $db,
                'SELECT COUNT(DISTINCT r.event_id) FROM race_rows r WHERE r.user_id = ? AND r.done = 1 AND r.place = 1 AND ' . $eventTotal . ' >= 2',
                [$userId]
            ) >= 5;
        case 'full-grid':
            return (int) $one(
                $db,
                'SELECT COUNT(*) FROM race_rows r WHERE r.user_id = ? AND ' . $eventTotal . ' >= 6',
                [$userId]
            ) >= 1;
        default:
            return empty(FLY_PILOT_ACH[$id]['verified']);
    }
}

/** Разобрать клиентское событие в запись журнала; null — отбросить. */
function flyPilotNormalizeClientEvent(array $ev, string $today): ?array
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
            return ['kind' => $kind, 'key' => 'lc:' . $ref, 'day' => $day, 'xp' => (int) FLY_PILOT_XP['lesson_clean']];
        case 'solo':
            $mode = (string) ($ev['mode'] ?? '');
            $level = (int) ($ev['level'] ?? 0);
            if (!in_array($ref, FLY_PILOT_TRACKS, true) || !in_array($mode, ['angle', 'acro'], true)
                || $level < 1 || $level > 3) {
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
            return ['kind' => $kind, 'key' => 'st:' . $d, 'day' => $d, 'xp' => (int) FLY_PILOT_XP['streak']];
        case 'streak_week':
            if (!flyPilotValidDay($ref)) {
                return null;
            }
            $d = min($ref, $today);
            if ($d < $oldest) {
                return null;
            }
            return ['kind' => $kind, 'key' => 'sw:' . $d, 'day' => $d, 'xp' => (int) FLY_PILOT_XP['streak_week']];
        default:
            return null;
    }
}

/** Приём очереди событий и достижений, затем канонический снимок. */
function flyPilotSync(PDO $db, int $userId, array $body, ?int $now = null): array
{
    $now = $now ?? time();
    $today = flyPilotDayKey($now);
    return FlyDb::immediateTxn($db, static function (PDO $db) use ($userId, $body, $now, $today): array {
        $events = is_array($body['events'] ?? null) ? array_slice($body['events'], 0, FLY_PILOT_EVENT_MAX) : [];
        foreach ($events as $raw) {
            if (!is_array($raw)) {
                continue;
            }
            $ev = flyPilotNormalizeClientEvent($raw, $today);
            if ($ev === null) {
                continue;
            }
            flyPilotLedgerInsert($db, $userId, $ev['key'], $ev['kind'], $ev['day'], $ev['xp']);
        }
        $ach = is_array($body['achievements'] ?? null) ? array_slice($body['achievements'], 0, FLY_PILOT_ACH_MAX, true) : [];
        foreach ($ach as $id => $meta) {
            $id = (string) $id;
            if (!isset(FLY_PILOT_ACH[$id])) {
                continue;
            }
            $verified = (bool) (FLY_PILOT_ACH[$id]['verified'] ?? false);
            if ($verified && !flyPilotVerifyAchievement($db, $userId, $id)) {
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
        }
        return flyPilotState($db, $userId, $now);
    });
}
