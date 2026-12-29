<?php
declare(strict_types=1);

/**
 * Проверки серверной системы опыта/ранга/достижений:
 *
 *   php tools/test-progress.php
 *
 *  - миграция v16 (таблицы журнала, снимков ранга, достижений, статистики);
 *  - скользящее окно 30 дней (UTC+4) и замороженный суточный снимок ранга;
 *  - идемпотентность событий и достижений, валидация allow-list;
 *  - начисления из архива: одиночные рекорды (звёзды) и сетевые заезды (место);
 *  - подтверждаемые достижения проверяются по архиву, остальные принимаются;
 *  - прогноз на завтра и момент следующего обновления.
 */

$tmp = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'fly-progress-' . bin2hex(random_bytes(4));
@mkdir($tmp, 0777, true);
putenv('FLY_DATA_DIR=' . $tmp);
require_once __DIR__ . '/../server/lib/http.php';
require_once __DIR__ . '/../server/lib/Db.php';
require_once __DIR__ . '/../server/lib/results.php';
require_once __DIR__ . '/../server/lib/pilot.php';

$fail = 0;
$check = static function (string $name, $got, $want) use (&$fail): void {
    if ($got !== $want) {
        $fail++;
        fwrite(STDERR, "FAIL {$name}: got " . var_export($got, true) . ', want ' . var_export($want, true) . "\n");
    } else {
        echo "ok {$name}\n";
    }
};

$db = FlyDb::getInstance();
$check('schema v16', (int) $db->query('PRAGMA user_version')->fetchColumn(), 16);
foreach (['pilot_ledger', 'pilot_rank_snapshots', 'pilot_achievements', 'pilot_stats'] as $table) {
    $exists = $db->query("SELECT name FROM sqlite_master WHERE type='table' AND name='{$table}'")->fetchColumn();
    $check("table {$table}", (string) $exists, $table);
}

$t0 = gmmktime(12, 0, 0, 12, 20, 2026);   // 2026-12-20 12:00 UTC = 16:00 Самара
$utils = static function (array $state): array {
    return [
        'day' => $state['day'],
        'rankXp' => $state['rank']['windowXp'],
        'idx' => $state['rank']['index'],
        'total' => $state['xpTotal'],
        'daily' => $state['dailyXp'],
    ];
};

/* 1. Первый снимок дня фиксируется до событий и не меняется внутри суток. */
$s0 = flyPilotState($db, 101, $t0);
$check('state: день по Самаре', $s0['day'], '2026-12-20');
$check('state: старт с нуля', $s0['rank']['windowXp'], 0);
$check('state: первый ранг', $s0['rank']['index'], 0);
$check('state: следующее обновление — полночь UTC+4',
    $s0['nextUpdateAt'], gmmktime(20, 0, 0, 12, 20, 2026) * 1000);
$check('state: serverNow в мс', $s0['serverNow'], $t0 * 1000);

$res = flyPilotSync($db, 101, [
    'events' => [
        ['kind' => 'lesson', 'ref' => 'takeoff', 'day' => '2026-12-20'],
        ['kind' => 'lesson_clean', 'ref' => 'takeoff', 'day' => '2026-12-20'],
        ['kind' => 'map', 'ref' => 'meadow', 'day' => '2026-12-20'],
    ],
    'achievements' => [
        'first-lesson' => ['at' => $t0 * 1000],
        'soft-landing' => ['at' => $t0 * 1000],
    ],
], $t0);
$check('sync: дневная корзина 25+15+15+30+40', $res['dailyXp']['2026-12-20'] ?? 0, 125);
$check('sync: снимок дня не изменился', $res['rank']['windowXp'], 0);
$check('sync: ранг всё ещё первый', $res['rank']['index'], 0);
$check('sync: достижение first-lesson сохранено', isset($res['achievements']['first-lesson']), true);
$check('sync: soft-landing сохранено', isset($res['achievements']['soft-landing']), true);
$check('sync: first-lesson не verified', $res['achievements']['first-lesson']['verified'] ?? null, false);
$check('sync: xpTotal', $res['xpTotal'], 125);
$check('sync: прогноз на завтра учитывает сегодняшний XP', $res['forecast']['windowXp'], 125);
$check('sync: прогноз — ранг Пилот-стажёр', $res['forecast']['rankId'], 'trainee');

/* 2. Повторная отправка тех же событий/достижений не удваивает XP. */
$res2 = flyPilotSync($db, 101, [
    'events' => [
        ['kind' => 'lesson', 'ref' => 'takeoff', 'day' => '2026-12-20'],
        ['kind' => 'lesson_clean', 'ref' => 'takeoff', 'day' => '2026-12-20'],
        ['kind' => 'map', 'ref' => 'meadow', 'day' => '2026-12-20'],
    ],
    'achievements' => ['first-lesson' => ['at' => $t0 * 1000]],
], $t0 + 60);
$check('повтор: корзина не выросла', $res2['dailyXp']['2026-12-20'] ?? 0, 125);
$check('повтор: xpTotal не вырос', $res2['xpTotal'], 125);

/* 3. Новое событие в тот же день: корзина растёт, снимок дня — нет. */
$res3 = flyPilotSync($db, 101, [
    'events' => [['kind' => 'lesson', 'ref' => 'slalom', 'day' => '2026-12-20']],
], $t0 + 120);
$check('внутри дня: корзина выросла на 25', $res3['dailyXp']['2026-12-20'] ?? 0, 150);
$check('внутри дня: снимок ранга по-прежнему 0', $res3['rank']['windowXp'], 0);

/* 4. Новые сутки: снимок обновляется и включает вчерашний XP. */
$t1 = $t0 + 86400;
$s1 = flyPilotState($db, 101, $t1);
$check('новые сутки: день', $s1['day'], '2026-12-21');
$check('новые сутки: окно 150', $s1['rank']['windowXp'], 150);
$check('новые сутки: ранг Пилот-стажёр', $s1['rank']['index'], 1);
$check('новые сутки: название ранга', $s1['rank']['title'], 'Пилот-стажёр');
$check('новые сутки: dailyXp за вчера на месте', $s1['dailyXp']['2026-12-20'] ?? 0, 150);

/* 5. Окно 30 дней: снимок дня D = окно [D-30 … D-1], поэтому вчерашний
   XP ещё входит в снимок 30-го дня и выпадает на 31-й. */
$t30 = $t0 + 30 * 86400;   // 2027-01-19 по Самаре
$s30 = flyPilotState($db, 101, $t30);
$check('окно: день', $s30['day'], '2027-01-19');
$check('окно: 30-й день в снимке ещё входит (окно до вчера)', $s30['rank']['windowXp'], 150);
$check('окно: dailyXp без старого дня', isset($s30['dailyXp']['2026-12-20']), false);
$t29 = $t0 + 29 * 86400;   // 2027-01-18 — 30-й день включительно
$s29 = flyPilotState($db, 101, $t29);
$check('окно: 30-й день ещё входит', $s29['rank']['windowXp'], 150);
$check('окно: граница дат', $s29['day'], '2027-01-18');
$t31 = $t0 + 31 * 86400;
$s31 = flyPilotState($db, 101, $t31);
$check('окно: на 31-й день старые 150 XP выпали', $s31['rank']['windowXp'], 0);

/* 6. Валидация: неизвестные ID игнорируются, будущий день — сегодня. */
$res4 = flyPilotSync($db, 101, [
    'events' => [
        ['kind' => 'lesson', 'ref' => 'nope'],
        ['kind' => 'solo', 'ref' => 'utt1', 'mode' => 'turbo', 'level' => 3],
        ['kind' => 'solo', 'ref' => 'utt1', 'mode' => 'angle', 'level' => 9],
        ['kind' => 'map', 'ref' => 'moon'],
        ['kind' => 'hack', 'ref' => 'x', 'xp' => 99999],
        ['kind' => 'lesson', 'ref' => 'corridor', 'day' => '2099-01-01'],
    ],
], $t29);
$check('валидация: мусор не начислен', $res4['dailyXp']['2027-01-18'] ?? 0, 25);
$check('валидация: будущее событие пришлось на сегодня', $res4['day'], '2027-01-18');
$check('валидация: xpTotal +25', $res4['xpTotal'], 175);
$res5 = flyPilotSync($db, 101, ['events' => [], 'achievements' => ['unknown-ach' => ['at' => $t29 * 1000]]], $t29);
$check('валидация: неизвестное достижение отброшено', count($res5['achievements']), 2);

/* 7. Одиночный рекорд: сервер сам добавляет мастерство по звёздам. */
flyResultsSoloUpsert($db, 103, 'Пилот Тест', '', 'utt1', 'angle', 38.0, 3, $t1, 'mini2', '2306', '3', '4s');
$solo = flyPilotState($db, 103, $t1 + 60);
$check('solo: первое прохождение + 2★ + 3★ = 105', $solo['dailyXp']['2026-12-21'] ?? 0, 105);
$check('solo: снимок дня 21 смотрит на окно до 20-го — 0', $solo['rank']['windowXp'], 0);
$soloAch = flyPilotSync($db, 103, [
    'achievements' => [
        'first-track' => ['at' => $t1 * 1000],
        'first-three-star' => ['at' => $t1 * 1000],
        'utt-master' => ['at' => $t1 * 1000],
    ],
], $t1 + 120);
$check('solo: first-track подтверждён архивом', isset($soloAch['achievements']['first-track']), true);
$check('solo: first-three-star подтверждён', isset($soloAch['achievements']['first-three-star']), true);
$check('solo: utt-master не подтверждён (только 1 трасса)', isset($soloAch['achievements']['utt-master']), false);
$check('solo: XP достижений в корзине (30+50)', $soloAch['dailyXp']['2026-12-21'] ?? 0, 185);

/* 8. Неподтверждённое достижение из архива не принимается. */
$badAch = flyPilotSync($db, 104, [
    'achievements' => ['first-three-star' => ['at' => $t1 * 1000], 'win' => ['at' => $t1 * 1000]],
], $t1 + 60);
$check('архив: без рекордов достижения не приняты', count($badAch['achievements']), 0);
flyResultsSoloUpsert($db, 104, 'Второй', '', 'utt2', 'acro', 30.0, 2, $t1, 'mini2', '2306', '3', '4s');
$goodAch = flyPilotSync($db, 104, [
    'achievements' => ['first-three-star' => ['at' => $t1 * 1000]],
], $t1 + 120);
$check('архив: three-star всё ещё не подтверждён (2★)', isset($goodAch['achievements']['first-three-star']), false);
$goodAch2 = flyPilotSync($db, 104, [
    'achievements' => ['first-track' => ['at' => $t1 * 1000]],
], $t1 + 180);
$check('архив: first-track подтверждён', isset($goodAch2['achievements']['first-track']), true);
$check('архив: verified=true у подтверждённого', $goodAch2['achievements']['first-track']['verified'] ?? null, true);

/* 9. Сетевой заезд: участие 10 + бонус за место, считается из archive. */
$t2 = $t1 + 3600;
$db->exec("INSERT INTO race_events (record_key, source, track, mode, rated, finished_at, created_at)
           VALUES ('test:ev1', 'comp', 'utt1', 'angle', 0, {$t2}, {$t2})");
$evId = (int) $db->lastInsertId();
$db->exec("INSERT INTO race_rows (event_id, user_id, name, place, fin, time, prog, done, failed)
           VALUES ({$evId}, 105, 'Победитель', 1, 40.0, 40.0, 10, 1, 0),
                  ({$evId}, 106, 'Второй', 2, 45.0, 45.0, 10, 1, 0)");
$winner = flyPilotState($db, 105, $t2 + 60);
$second = flyPilotState($db, 106, $t2 + 60);
$check('race: победитель 10+40', $winner['dailyXp']['2026-12-21'] ?? 0, 50);
$check('race: второе место 10', $second['dailyXp']['2026-12-21'] ?? 0, 10);
$winAch = flyPilotSync($db, 105, [
    'achievements' => [
        'win' => ['at' => $t2 * 1000],
        'podium' => ['at' => $t2 * 1000],
        'full-grid' => ['at' => $t2 * 1000],
        'five-wins' => ['at' => $t2 * 1000],
    ],
], $t2 + 120);
$check('race: win подтверждён', isset($winAch['achievements']['win']), true);
$check('race: podium подтверждён', isset($winAch['achievements']['podium']), true);
$check('race: full-grid (2 участника) не подтверждён', isset($winAch['achievements']['full-grid']), false);
$check('race: five-wins (1 победа) не подтверждён', isset($winAch['achievements']['five-wins']), false);
$check('race: XP win+podium в корзине', $winAch['dailyXp']['2026-12-21'] ?? 0, 50 + 80 + 50);

/* 10. Идемпотентность архива: повторный state не удваивает race/solo. */
$again = flyPilotState($db, 105, $t2 + 180);
$check('архив: повторный state не удваивает', $again['dailyXp']['2026-12-21'] ?? 0, 50 + 130);
$check('архив: ключи журнала уникальны', (int) $db->query(
    'SELECT COUNT(*) FROM pilot_ledger WHERE user_id = 105')->fetchColumn() >= 3, true);

/* 11. Серия дней: streak/streak_week требуют реальной активности в журнале. */
flyResultsSoloUpsert($db, 107, 'Серийный', '', 'utt1', 'angle', 38.0, 3, $t2, 'mini2', '2306', '3', '4s');
$resStreak = flyPilotSync($db, 107, [
    'events' => [
        ['kind' => 'streak', 'ref' => '2026-12-21', 'day' => '2026-12-21'],
        ['kind' => 'streak_week', 'ref' => '2026-12-21', 'day' => '2026-12-21'],
        ['kind' => 'streak', 'ref' => 'not-a-day', 'day' => '2026-12-21'],
    ],
], $t2);
$check('серия: 10 XP поверх архива 105', $resStreak['dailyXp']['2026-12-21'] ?? 0, 115);
$check('серия: недельная серия принята только с 7 st:-днями (1 день -> отказ)',
    in_array('sw:2026-12-21', $resStreak['sync']['rejectedEvents'] ?? [], true), true);
$resStreak2 = flyPilotSync($db, 107, [
    'events' => [['kind' => 'streak', 'ref' => '2026-12-21', 'day' => '2026-12-21']],
], $t2);
$check('серия: повтор не дублирует', $resStreak2['xpTotal'], 115);
$resNoAct = flyPilotSync($db, 109, [
    'events' => [['kind' => 'streak', 'ref' => '2026-12-21', 'day' => '2026-12-21']],
], $t2);
$check('серия: без активности дня не начисляется', $resNoAct['dailyXp']['2026-12-21'] ?? 0, 0);

/* 12. Ранг меняется только раз в сутки (снимок смотрит на окно до вчера). */
$before = flyPilotState($db, 103, $t1 + 3600);
$check('сутки: снимок 21-го — окно до 20-го = 0', $before['rank']['windowXp'], 0);
flyResultsSoloUpsert($db, 103, 'Пилот Тест', '', 'utt2', 'angle', 28.0, 3, $t1 + 3700, 'mini2', '2306', '3', '4s');
$after = flyPilotState($db, 103, $t1 + 3800);
$check('сутки: после рекорда корзина выросла', $after['dailyXp']['2026-12-21'] ?? 0, 290);
$check('сутки: снимок дня заморожен на 0', $after['rank']['windowXp'], 0);
$check('сутки: прогноз уже 290', $after['forecast']['windowXp'], 290);
$nextDay = flyPilotState($db, 103, $t1 + 86400);
$check('сутки: на следующий день ранг 290', $nextDay['rank']['windowXp'], 290);

/* 13. Команда state через sync с пустым телом безопасна. */
$empty = flyPilotSync($db, 108, [], $t2);
$check('пустой sync: новый пользователь с нулём', $empty['rank']['windowXp'], 0);

/* 14. Анти-подделка: solo/streak/неверифицируемые ачивки без доказательств
   отклоняются, sync возвращает ack (accepted/rejected). */
$forge = flyPilotSync($db, 201, [
    'events' => [
        ['kind' => 'solo', 'ref' => 'utt1', 'mode' => 'angle', 'level' => 3, 'day' => '2026-12-21'],
        ['kind' => 'solo', 'ref' => 'city', 'mode' => 'acro', 'level' => 3, 'day' => '2026-12-21'],
        ['kind' => 'streak', 'ref' => '2026-12-21', 'day' => '2026-12-21'],
        ['kind' => 'streak_week', 'ref' => '2026-12-21', 'day' => '2026-12-21'],
    ],
    'achievements' => [
        'all-lessons' => ['at' => $t2 * 1000],
        'all-locations' => ['at' => $t2 * 1000],
        'first-track' => ['at' => $t2 * 1000],
    ],
], $t2 + 10);
$check('F-01: подделанный набор не дал XP', $forge['dailyXp']['2026-12-21'] ?? 0, 0);
$check('F-01: подделанные solo/streak отклонены',
    ($forge['sync']['acceptedEvents'] ?? []) === [], true);
$check('F-01: подделанные достижения отклонены',
    count($forge['achievements'] ?? []), 0);
$check('F-01: rejectedEvents содержит solo-ключи',
    in_array('sm:utt1:angle:3', $forge['sync']['rejectedEvents'] ?? [], true), true);
$check('F-01: rejectedAchievements содержит all-lessons',
    in_array('all-lessons', $forge['sync']['rejectedAchievements'] ?? [], true), true);

$t3 = $t2 + 86400; // 2026-12-22 по Самаре
$day3 = '2026-12-22';

/* 15. F-16: подтверждённые события/ачивки приходят в ack, отклонённые — нет. */
$ack = flyPilotSync($db, 203, [
    'events' => [
        ['kind' => 'lesson', 'ref' => 'takeoff', 'day' => '2026-12-22'],
        ['kind' => 'map', 'ref' => 'meadow', 'day' => '2026-12-22'],
        ['kind' => 'solo', 'ref' => 'utt1', 'mode' => 'angle', 'level' => 3, 'day' => '2026-12-22'],
    ],
    'achievements' => [
        'first-map' => ['at' => $t3 * 1000],
        'first-track' => ['at' => $t3 * 1000],
    ],
], $t3 + 120);
$check('F-16: принятые события в ack',
    in_array('ls:takeoff', $ack['sync']['acceptedEvents'] ?? [], true)
    && in_array('mp:meadow', $ack['sync']['acceptedEvents'] ?? [], true), true);
$check('F-16: поддельное solo в rejected',
    in_array('sm:utt1:angle:3', $ack['sync']['rejectedEvents'] ?? [], true), true);
$check('F-16: first-map принят по журналу, first-track без архива отклонён',
    in_array('first-map', $ack['sync']['acceptedAchievements'] ?? [], true)
    && in_array('first-track', $ack['sync']['rejectedAchievements'] ?? [], true), true);

/* 16. F-03: дневной лимит соревновательного XP 150 применяется на сервере. */
for ($i = 0; $i < 10; $i++) {
    $db->exec("INSERT INTO race_events (record_key, source, track, mode, rated, finished_at, created_at)
               VALUES ('test:cap{$i}', 'comp', 'utt1', 'angle', 0, {$t3}, {$t3})");
    $evId = (int) $db->lastInsertId();
    $db->exec("INSERT INTO race_rows (event_id, user_id, name, place, fin, time, prog, done, failed)
               VALUES ({$evId}, 202, 'Кап', 1, 40.0, 40.0, 10, 1, 0),
                      ({$evId}, 203, 'Второй', 2, 45.0, 45.0, 10, 1, 0)");
}
$capState = flyPilotState($db, 202, $t3 + 60);
$check('F-03: 10 побед за день дают не больше 150 XP', $capState['dailyXp'][$day3] ?? 0, 150);
$raceLedger = (int) $db->query(
    "SELECT COALESCE(SUM(xp), 0) FROM pilot_ledger WHERE user_id = 202 AND day = '{$day3}' AND kind = 'race'"
)->fetchColumn();
$check('F-03: журнал race за день ограничен 150', $raceLedger, 150);

/* Уборка временной БД. */
$db = null;
FlyDb::close();
foreach (['signaling.db', 'signaling.db-wal', 'signaling.db-shm'] as $f) {
    @unlink($tmp . DIRECTORY_SEPARATOR . $f);
}
@rmdir($tmp);

if ($fail) {
    fwrite(STDERR, "\nFAILED: {$fail}\n");
    exit(1);
}
echo "\nOK: опыт/ранг/достижения (миграция v16, окно 30 дней UTC+4, суточный снимок, архив, идемпотентность)\n";
