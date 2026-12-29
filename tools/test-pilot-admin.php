<?php
declare(strict_types=1);

/**
 * Проверки «Лётных книжек» администратора (server/lib/pilot.php, миграция v16):
 *
 *   php tools/test-pilot-admin.php
 *
 *  - синхронизация статистики в progress.php sync (нормализация, клампы,
 *    отбрасывание мусора, монотонное слияние, отсутствие stats не затирает);
 *  - справочник участников: auth-web + архивные/локальные пользователи,
 *    классы, запасные имена, фильтры, сортировка, пагинация;
 *  - карточка участника: тот же снимок ранга/опыта/достижений, что у него,
 *    плюс статистика и признак hasStats.
 */

$tmp = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'fly-pilot-admin-' . bin2hex(random_bytes(4));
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
$check('pilot_stats table', (string) $db->query(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='pilot_stats'"
)->fetchColumn(), 'pilot_stats');

$t0 = gmmktime(12, 0, 0, 12, 20, 2026);   // 2026-12-20 16:00 Самара

/* 1. Синхронизация статистики: нормализация и отбрасывание мусора. */
$statsIn = [
    'flights' => 3,
    'gates' => 12,
    'flightSec' => 123.5,
    'distanceKm' => 1.25,
    'restarts' => 2,
    'freeSec' => 45.5,
    'levels' => [
        'takeoff' => ['done' => true, 'stars' => 2, 'best' => 12.5, 'runs' => 2, 'clean' => true, 'acro' => false],
        'nope' => ['done' => true, 'stars' => 3],
        'slalom' => ['done' => false, 'stars' => 3],
    ],
    'tracks' => [
        'utt1|angle' => ['done' => true, 'stars' => 3, 'best' => 38.2, 'runs' => 4, 'clean' => true],
        'utt1|turbo' => ['done' => true, 'stars' => 3],
        'bad|angle' => ['done' => true, 'stars' => 3],
        'city|acro' => ['done' => false, 'stars' => 2],
    ],
    'style' => [
        'softLanding' => true, 'lowBattery' => false, 'motorFail' => false,
        'cleanRun' => true, 'cleanRuns' => 2, 'acroTrack' => false,
    ],
    'maps' => ['meadow' => true, 'city' => false, 'moon' => true],
    'online' => [
        'races' => 3, 'wins' => 1, 'podiums' => 2, 'tournaments' => 1,
        'pair' => 0, 'fullGrid' => 1, 'compHeats' => 2, 'ratedRaces' => 1, 'junk' => 9,
    ],
    'streak' => ['days' => 3, 'best' => 5, 'lastDay' => '2026-12-20'],
    'junk' => 'ignored',
];
$res = flyPilotSync($db, 301, [
    'events' => [['kind' => 'lesson', 'ref' => 'takeoff', 'day' => '2026-12-20']],
    'stats' => $statsIn,
], $t0);
$check('sync: событие урока по-прежнему начислено', $res['xpTotal'], 25);
$st = flyPilotStatsLoad($db, 301);
$check('stats: сохранены', $st !== null, true);
$s = $st['stats'];
$check('stats: flights', $s['flights'], 3);
$check('stats: gates', $s['gates'], 12);
$check('stats: flightSec', $s['flightSec'], 123.5);
$check('stats: distanceKm', $s['distanceKm'], 1.25);
$check('stats: restarts', $s['restarts'], 2);
$check('stats: freeSec', $s['freeSec'], 45.5);
$check('stats: только известный урок', array_keys($s['levels']), ['takeoff']);
$check('stats: урок stars/best/clean', [
    $s['levels']['takeoff']['stars'], $s['levels']['takeoff']['best'],
    $s['levels']['takeoff']['runs'], $s['levels']['takeoff']['clean'],
], [2, 12.5, 2, true]);
$check('stats: только валидная трасса/режим', array_keys($s['tracks']), ['utt1|angle']);
$check('stats: трасса stars/best', [$s['tracks']['utt1|angle']['stars'], $s['tracks']['utt1|angle']['best']], [3, 38.2]);
$check('stats: карты только known true', array_keys($s['maps']), ['meadow']);
$check('stats: style', [$s['style']['softLanding'], $s['style']['cleanRuns'], $s['style']['acroTrack']], [true, 2, false]);
$check('stats: online без мусора', [!isset($s['online']['junk']), $s['online']['races'], $s['online']['ratedRaces']], [true, 3, 1]);
$check('stats: streak', $s['streak'], ['days' => 3, 'best' => 5, 'lastDay' => '2026-12-20']);
$check('stats: updatedAt', $st['updatedAt'], $t0);

/* 2. Монотонное слияние: устаревший клиент не уменьшает счётчики,
   лучшее время/звёзды берутся максимумом/минимумом, карты union. */
flyPilotSync($db, 301, [
    'stats' => [
        'flights' => 1,
        'gates' => 4,
        'flightSec' => 200.0,
        'restarts' => 0,
        'levels' => [
            'takeoff' => ['done' => true, 'stars' => 3, 'best' => 10.2, 'runs' => 1, 'clean' => false, 'acro' => true],
            'hover-zone' => ['done' => true, 'stars' => 1, 'best' => 20, 'runs' => 1],
        ],
        'tracks' => [
            'utt1|angle' => ['done' => true, 'stars' => 2, 'best' => 40.0, 'runs' => 1, 'clean' => false],
            'city|acro' => ['done' => true, 'stars' => 2, 'best' => 100.0, 'runs' => 1, 'clean' => false],
        ],
        'style' => ['cleanRuns' => 1, 'acroTrack' => true],
        'maps' => ['city' => true, 'canyon' => true],
        'online' => ['races' => 1, 'wins' => 0, 'podiums' => 0, 'tournaments' => 0],
        'streak' => ['days' => 1, 'best' => 2, 'lastDay' => '2026-12-18'],
        'freeSec' => 10,
    ],
], $t0 + 60);
$s2 = flyPilotStatsLoad($db, 301)['stats'];
$check('merge: flights/gates не уменьшились', [$s2['flights'], $s2['gates']], [3, 12]);
$check('merge: flightSec/freeSec по максимуму', [$s2['flightSec'], $s2['freeSec']], [200.0, 45.5]);
$check('merge: distanceKm/restarts сохранены', [$s2['distanceKm'], $s2['restarts']], [1.25, 2]);
$check('merge: уровни union', count($s2['levels']), 2);
$check('merge: лучший результат и звёзды', [
    $s2['levels']['takeoff']['stars'], $s2['levels']['takeoff']['best'],
    $s2['levels']['takeoff']['runs'], $s2['levels']['takeoff']['clean'], $s2['levels']['takeoff']['acro'],
], [3, 10.2, 2, true, true]);
$check('merge: трассы union', count($s2['tracks']), 2);
$check('merge: трасса best — минимум', [$s2['tracks']['utt1|angle']['stars'], $s2['tracks']['utt1|angle']['best']], [3, 38.2]);
$check('merge: style флаги OR, cleanRuns max', [$s2['style']['cleanRuns'], $s2['style']['acroTrack']], [2, true]);
$check('merge: карты union', array_keys($s2['maps']), ['meadow', 'city', 'canyon']);
$check('merge: online max', [$s2['online']['races'], $s2['online']['wins']], [3, 1]);
$check('merge: старая серия не откатывает свежую', $s2['streak'], ['days' => 3, 'best' => 5, 'lastDay' => '2026-12-20']);

/* 3. Sync без stats не трогает сохранённую статистику. */
$rowBefore = $db->query('SELECT stats_json, updated_at FROM pilot_stats WHERE user_id = 301')->fetch();
flyPilotSync($db, 301, [
    'events' => [['kind' => 'map', 'ref' => 'meadow', 'day' => '2026-12-20']],
], $t0 + 120);
$rowAfter = $db->query('SELECT stats_json, updated_at FROM pilot_stats WHERE user_id = 301')->fetch();
$check('без stats: json не изменился', $rowAfter['stats_json'], $rowBefore['stats_json']);
$check('без stats: updated_at не изменился', (int) $rowAfter['updated_at'], $t0 + 60);

/* 4. Анти-мусор: отрицательные/огромные/нечисловые значения. */
$junk = flyPilotStatsNormalize([
    'flights' => -5,
    'gates' => 1e99,
    'flightSec' => 'abc',
    'distanceKm' => INF,
    'levels' => 'x',
    'tracks' => null,
    'maps' => [],
    'style' => ['cleanRuns' => -10, 'softLanding' => '0'],
    'online' => ['races' => -1, 'wins' => 1e99],
    'streak' => ['days' => -2, 'best' => 'x', 'lastDay' => '2026-02-31'],
]);
$check('нормализация: flights/races не отрицательны', [$junk['flights'], $junk['online']['races']], [0, 0]);
$check('нормализация: gates/wins клампятся', [$junk['gates'], $junk['online']['wins']], [10000000, 1000000]);
$check('нормализация: нечисловые секунды → 0', [$junk['flightSec'], $junk['distanceKm'], $junk['freeSec']], [0.0, 0.0, 0.0]);
$check('нормализация: пустые коллекции', [$junk['levels'], $junk['tracks'], $junk['maps']], [[], [], []]);
$check('нормализация: style/streak', [$junk['style']['cleanRuns'], $junk['streak']['days'], $junk['streak']['lastDay']], [0, 0, '']);
$check('нормализация: не-массив → пустая форма', array_keys(flyPilotStatsNormalize(null)), array_keys(flyPilotEmptyStats()));

/* 5. Справочник: auth-web + пользователи из архива. */
flyResultsSoloUpsert($db, 302, 'Пётр Архив', '', 'utt1', 'angle', 38.0, 3, $t0, 'mini2', '2306', '3', '4s');
$db->exec("INSERT INTO race_events (record_key, source, track, mode, rated, finished_at, created_at)
           VALUES ('admin:ev1', 'comp', 'utt1', 'angle', 0, {$t0}, {$t0})");
$evId = (int) $db->lastInsertId();
$db->exec("INSERT INTO race_rows (event_id, user_id, name, place, fin, time, prog, done, failed)
           VALUES ({$evId}, 302, 'Пётр Архив', 0, NULL, 0, 0, 0, 1),
                  ({$evId}, 303, 'Сидор Гонщик', 1, 40.0, 40.0, 10, 1, 0)");
$authUsers = [
    ['id' => 301, 'display_name' => 'Анна Пилот', 'login' => 'anna'],
    ['id' => 304, 'display_name' => '', 'login' => 'guest304'],
    ['id' => 305, 'display_name' => 'Иван Новичок', 'login' => 'ivan'],
];
$classMap = [301 => '7 В', 304 => '7 В', 305 => '8 А'];
$dir = flyPilotAdminDirectory($db, $authUsers, $classMap);
$check('справочник: authOk', $dir['authOk'], true);
$users = $dir['users'];
$check('справочник: все ids', count($users), 5);
$check('справочник: имя из auth-web', $users[301]['name'], 'Анна Пилот');
$check('справочник: login как запасное имя', $users[304]['name'], 'guest304');
$check('справочник: класс из auth-web', [$users[301]['class_name'], $users[305]['class_name']], ['7 В', '8 А']);
$check('справочник: имя из архива (solo)', $users[302]['name'], 'Пётр Архив');
$check('справочник: имя из архива (race)', $users[303]['name'], 'Сидор Гонщик');
$check('справочник: признак in_auth', [$users[302]['in_auth'], $users[301]['in_auth']], [false, true]);

/* 6. Карточка участника: снимок + статистика. */
$view301 = flyPilotAdminBuildView($db, $dir, 301, $t0 + 300);
$check('карточка: найдена', $view301 !== null, true);
$check('карточка: имя и класс', [$view301['participant']['name'], $view301['participant']['class_name']], ['Анна Пилот', '7 В']);
$check('карточка: день', $view301['state']['day'], '2026-12-20');
$check('карточка: XP за сегодня в корзине', $view301['state']['dailyXp']['2026-12-20'] ?? 0, 40);
$check('карточка: общий опыт', $view301['state']['xpTotal'], 40);
$check('карточка: ранг — окно до вчера = 0', $view301['state']['rank']['windowXp'], 0);
$check('карточка: статистика и hasStats', [$view301['hasStats'], $view301['stats']['flights'], $view301['statsUpdatedAt']], [true, 3, $t0 + 60]);

$view302 = flyPilotAdminBuildView($db, $dir, 302, $t0 + 310);
$check('карточка из архива: solo 3★ + race-участие = 115 XP', $view302['state']['xpTotal'], 115);
$check('карточка из архива: дневная корзина заполнена', $view302['state']['dailyXp']['2026-12-20'] ?? 0, 115);
$check('карточка без статистики: hasStats=false, пустые счётчики',
    [$view302['hasStats'], $view302['stats']['flights']], [false, 0]);

$view305 = flyPilotAdminBuildView($db, $dir, 305, $t0 + 320);
$check('карточка новичка: нулевой опыт', $view305['state']['xpTotal'], 0);
$check('карточка новичка: первый ранг', $view305['state']['rank']['title'], 'Курсант');
$check('карточка несуществующего: null', flyPilotAdminBuildView($db, $dir, 999999, $t0 + 320), null);

/* 7. Список: агрегаты, фильтры, сортировка, пагинация. */
$list = flyPilotAdminBuildList($db, $dir, ['sort' => 'class'], $t0 + 400);
$byId = [];
foreach ($list['participants'] as $p) {
    $byId[(int) $p['user_id']] = $p;
}
$check('список: всего 5', $list['total'], 5);
$check('список: фасеты классов', $list['facets']['classes'], ['7 В', '8 А']);
$check('список: 301 агрегаты', [
    $byId[301]['name'], $byId[301]['class_name'], $byId[301]['rank']['title'],
    $byId[301]['xpTotal'], $byId[301]['flights'], $byId[301]['flightSec'],
    $byId[301]['hasStats'], $byId[301]['lastActiveDay'],
], ['Анна Пилот', '7 В', 'Курсант', 40, 3, 200.0, true, '2026-12-20']);
$check('список: 302 после карточки показывает архив', [$byId[302]['xpTotal'], $byId[302]['hasStats']], [115, false]);
$check('список: 305 пустой профиль', [$byId[305]['xpTotal'], $byId[305]['flights'], $byId[305]['hasStats']], [0, 0, false]);

$f7 = flyPilotAdminBuildList($db, $dir, ['class' => '7 В'], $t0 + 400);
$ids7 = array_map(static fn(array $p): int => (int) $p['user_id'], $f7['participants']);
sort($ids7);
$check('список: фильтр по классу 7 В', $ids7, [301, 304]);
$fNone = flyPilotAdminBuildList($db, $dir, ['class' => '__none__'], $t0 + 400);
$idsNone = array_map(static fn(array $p): int => (int) $p['user_id'], $fNone['participants']);
sort($idsNone);
$check('список: фильтр «без класса»', $idsNone, [302, 303]);
$fq = flyPilotAdminBuildList($db, $dir, ['q' => 'анн'], $t0 + 400);
$check('список: поиск по имени без учёта регистра', array_column($fq['participants'], 'user_id'), [301]);
$fq2 = flyPilotAdminBuildList($db, $dir, ['q' => '8 а'], $t0 + 400);
$check('список: поиск по классу', array_column($fq2['participants'], 'user_id'), [305]);
$fTotal = flyPilotAdminBuildList($db, $dir, ['sort' => 'total'], $t0 + 400);
$check('список: сортировка по общему опыту', $fTotal['participants'][0]['user_id'], 302);
$fXp = flyPilotAdminBuildList($db, $dir, ['sort' => 'xp'], $t0 + 400);
$check('список: сортировка по опыту за 30 дней (при равенстве — общий)', $fXp['participants'][0]['user_id'], 302);
$fDefault = flyPilotAdminBuildList($db, $dir, [], $t0 + 400);
$check('список: по умолчанию — как сортировка по XP', array_column($fDefault['participants'], 'user_id'), array_column($fXp['participants'], 'user_id'));

$manyUsers = [];
for ($i = 1; $i <= 30; $i++) {
    $manyUsers[] = ['id' => 1000 + $i, 'display_name' => sprintf('Тест %02d', $i), 'login' => 't' . $i];
}
$manyDir = flyPilotAdminDirectory($db, $manyUsers, []);
$manyTotal = count($manyDir['users']);
$p1 = flyPilotAdminBuildList($db, $manyDir, ['per' => 25, 'page' => 1], $t0 + 400);
$p2 = flyPilotAdminBuildList($db, $manyDir, ['per' => 25, 'page' => 2], $t0 + 400);
$check('список: пагинация total/pages', [$p1['total'], $p1['pages']], [$manyTotal, (int) ceil($manyTotal / 25)]);
$check('список: страница 1 — 25, страница 2 — остаток', [count($p1['participants']), count($p2['participants'])], [25, $manyTotal - 25]);
$check('список: per вне списка → 25', flyPilotAdminBuildList($db, $dir, ['per' => 7], $t0)['per'], 25);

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
echo "\nOK: лётные книжки администратора (миграция v16, синхронизация статистики, справочник, карточка, фильтры)\n";
