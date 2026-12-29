<?php
declare(strict_types=1);

/**
 * Проверка миграций на РЕАЛЬНОЙ старой схеме:
 *
 *   php tools/test-migration.php
 *
 * Строит временную БД в схеме v6 (без finishes, без name_norm, без settings),
 * затем даёт FlyDb прогнать миграции и проверяет:
 *   1) finishes/place_sum/races после миграции совпадают с полным пересчётом
 *      Elo (BE-03);
 *   2) противоречивые строки done=1/failed=1 вычищены и рейтинг пересчитан,
 *      а место/среднее место считаются по финишам (BE-06);
 *   3) name_norm заполнен для существующего архива и рекордов (BE-08);
 *   4) БД, уже стоящая на v8 (finishes добавлен, но не заполнен), получает
 *      бэкфилл finishes БЕЗ изменения самих рейтингов (BE-03).
 */

$tmp = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'fly-migration-' . bin2hex(random_bytes(4));
putenv('FLY_DATA_DIR=' . $tmp);
require_once __DIR__ . '/../server/lib/http.php';
require_once __DIR__ . '/../server/lib/Db.php';
require_once __DIR__ . '/../server/lib/rating.php';
require_once __DIR__ . '/../server/lib/results.php';

$fail = 0;
$check = static function (string $name, $got, $want) use (&$fail): void {
    if ($got !== $want) {
        $fail++;
        fwrite(STDERR, "FAIL {$name}: got " . var_export($got, true) . ', want ' . var_export($want, true) . "\n");
    } else {
        echo "ok {$name}\n";
    }
};

/** Сбросить кэш соединения, чтобы getInstance() открыл новую БД. */
$resetDb = static function (): void {
    $prop = new ReflectionProperty(FlyDb::class, 'pdo');
    $prop->setAccessible(true);
    $prop->setValue(null, null);
};

/**
 * Схема старой БД. $version=6 — как до v7; $version=8 — поздняя схема с
 * finishes/delivered_at, но без name_norm/settings и без бэкфилла.
 */
$legacyPdo = static function (string $file, int $version): PDO {
    $pdo = new PDO('sqlite:' . $file, null, null, [
        PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
    ]);
    $finishes = $version >= 7 ? ",\n            finishes INTEGER NOT NULL DEFAULT 0" : '';
    $delivered = $version >= 8 ? ",\n            delivered_at INTEGER NOT NULL DEFAULT 0" : '';
    $pdo->exec("
        CREATE TABLE race_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            record_key TEXT NOT NULL UNIQUE,
            source TEXT NOT NULL DEFAULT 'comp',
            room_id INTEGER NOT NULL DEFAULT 0,
            comp_id TEXT NOT NULL DEFAULT '',
            title TEXT NOT NULL DEFAULT '',
            class_id TEXT NOT NULL DEFAULT '',
            class_name TEXT NOT NULL DEFAULT '',
            track TEXT NOT NULL DEFAULT '',
            mode TEXT NOT NULL DEFAULT 'angle',
            format TEXT NOT NULL DEFAULT 'heats',
            rated INTEGER NOT NULL DEFAULT 0,
            finished_at INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE race_rows (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            event_id INTEGER NOT NULL,
            user_id INTEGER NOT NULL,
            name TEXT NOT NULL DEFAULT '',
            class_name TEXT NOT NULL DEFAULT '',
            place INTEGER NOT NULL DEFAULT 0,
            fin REAL,
            time REAL NOT NULL DEFAULT 0,
            prog INTEGER NOT NULL DEFAULT 0,
            done INTEGER NOT NULL DEFAULT 0,
            failed INTEGER NOT NULL DEFAULT 0,
            points INTEGER NOT NULL DEFAULT 0,
            rating_before REAL NOT NULL DEFAULT 0,
            rating_after REAL NOT NULL DEFAULT 0,
            rating_delta REAL NOT NULL DEFAULT 0,
            UNIQUE(event_id, user_id)
        );
        CREATE TABLE ratings (
            user_id INTEGER PRIMARY KEY,
            name TEXT NOT NULL DEFAULT '',
            class_name TEXT NOT NULL DEFAULT '',
            rating REAL NOT NULL DEFAULT 1200,
            races INTEGER NOT NULL DEFAULT 0,
            wins INTEGER NOT NULL DEFAULT 0,
            podiums INTEGER NOT NULL DEFAULT 0,
            place_sum INTEGER NOT NULL DEFAULT 0{$finishes},
            last_event_at INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE solo_records (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            name TEXT NOT NULL DEFAULT '',
            class_name TEXT NOT NULL DEFAULT '',
            track TEXT NOT NULL,
            mode TEXT NOT NULL DEFAULT 'angle',
            time REAL NOT NULL,
            stars INTEGER NOT NULL DEFAULT 0,
            attempts INTEGER NOT NULL DEFAULT 1,
            best_at INTEGER NOT NULL DEFAULT 0,
            last_at INTEGER NOT NULL DEFAULT 0,
            UNIQUE(user_id, track, mode)
        );
        CREATE TABLE signals (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            room_id INTEGER NOT NULL,
            from_user_id INTEGER NOT NULL,
            to_user_id INTEGER NOT NULL,
            sdp_type TEXT NOT NULL,
            sdp TEXT NOT NULL,
            created_at INTEGER NOT NULL{$delivered}
        );
    ");
    $pdo->exec('PRAGMA user_version = ' . $version);
    return $pdo;
};

$uidA = 701;
$uidB = 702;
$now = time();
$seedEvents = static function (PDO $pdo, bool $contradiction) use ($uidA, $uidB, $now): void {
    $ev = $pdo->prepare(
        'INSERT INTO race_events (record_key, source, track, mode, format, rated, finished_at, created_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?)'
    );
    $row = $pdo->prepare(
        'INSERT INTO race_rows (event_id, user_id, name, place, fin, time, prog, done, failed)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    );
    $ev->execute(['legacy:1', 'comp', 'utt1', 'angle', 'heats', $now - 300, $now - 300]);
    $e1 = (int) $pdo->lastInsertId();
    $row->execute([$e1, $uidA, 'A', 1, 45.0, 45.0, 40, 1, 0]);
    $row->execute([$e1, $uidB, 'B', 2, 50.0, 50.0, 40, 1, 0]);

    $ev->execute(['legacy:2', 'comp', 'utt1', 'angle', 'heats', $now - 200, $now - 200]);
    $e2 = (int) $pdo->lastInsertId();
    /* Противоречие: доехал и «сход» одновременно (BE-06). */
    $row->execute([$e2, $uidA, 'A', 1, 44.0, 44.0, 40, 1, $contradiction ? 1 : 0]);
    $row->execute([$e2, $uidB, 'B', 2, 49.0, 49.0, 40, 1, 0]);

    $solo = $pdo->prepare(
        'INSERT INTO solo_records (user_id, name, class_name, track, mode, time, stars, attempts, best_at, last_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    );
    $solo->execute([$uidA, 'Иван', '', 'utt1', 'angle', 40.0, 3, 2, $now - 300, $now - 300]);

    /* «Испорченный» снимок рейтинга: finishes нет, счётчики не совпадают. */
    $rating = $pdo->prepare(
        'INSERT INTO ratings (user_id, name, rating, races, wins, podiums, place_sum, last_event_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    );
    $rating->execute([$uidA, 'A', 1250.0, 99, 99, 99, 0, $now - 200, $now - 200]);
    $rating->execute([$uidB, 'B', 1150.0, 99, 0, 0, 0, $now - 200, $now - 200]);
};

/* ── 1. v6 → миграции: полный пересчёт + чистка противоречий ────────── */
@mkdir($tmp, 0755, true);
$legacyPdo($tmp . DIRECTORY_SEPARATOR . 'signaling.db', 6);
$raw = new PDO('sqlite:' . $tmp . DIRECTORY_SEPARATOR . 'signaling.db');
$raw->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
$seedEvents($raw, true);
$raw = null;

$resetDb();
$db = FlyDb::getInstance();
$check('v6: user_version -> 16', (int) $db->query('PRAGMA user_version')->fetchColumn(), 16);
$check('v16: pilot_stats table created', (int) $db->query(
    "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'pilot_stats'"
)->fetchColumn(), 1);
$check('v13: replays table created', (int) $db->query(
    "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'replays'"
)->fetchColumn(), 1);
$check('v14: replay_event_keys table created', (int) $db->query(
    "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'replay_event_keys'"
)->fetchColumn(), 1);
$check('v6: contradiction cleaned', (int) $db->query(
    "SELECT r.failed FROM race_rows r JOIN race_events e ON e.id = r.event_id
     WHERE e.record_key = 'legacy:2' AND r.user_id = {$uidA}"
)->fetchColumn(), 0);
$rA = $db->query('SELECT * FROM ratings WHERE user_id = ' . $uidA)->fetch();
$rB = $db->query('SELECT * FROM ratings WHERE user_id = ' . $uidB)->fetch();
$check('v6: A finishes = 2', (int) $rA['finishes'], 2);
$check('v6: A races = 2', (int) $rA['races'], 2);
$check('v6: A place_sum = 2', (int) $rA['place_sum'], 2);
$check('v6: B finishes = 2', (int) $rB['finishes'], 2);
$check('v6: B place_sum = 4', (int) $rB['place_sum'], 4);

$snapshot = static function (PDO $db): array {
    $out = [];
    foreach ($db->query('SELECT user_id, rating, races, wins, podiums, place_sum, finishes FROM ratings ORDER BY user_id') as $row) {
        $out[(int) $row['user_id']] = [
            round((float) $row['rating'], 2),
            (int) $row['races'],
            (int) $row['wins'],
            (int) $row['podiums'],
            (int) $row['place_sum'],
            (int) $row['finishes'],
        ];
    }
    return $out;
};
$migrated = $snapshot($db);
flyRatingRebuild($db);
$check('v6: snapshot equals full rebuild', $migrated, $snapshot($db));

$board = [];
foreach (flyRatingLeaderboard($db, 10) as $row) {
    $board[(string) $row['name']] = $row;
}
$check('v6: avg_place A = 1.0', (float) $board['A']['avg_place'], 1.0);
$check('v6: avg_place B = 2.0', (float) $board['B']['avg_place'], 2.0);

$check('v6: race_rows name_norm backfilled', (string) $db->query(
    'SELECT name_norm FROM race_rows WHERE user_id = ' . $uidA . ' LIMIT 1'
)->fetchColumn(), 'a');
$check('v6: solo name_norm backfilled', (string) $db->query(
    'SELECT name_norm FROM solo_records WHERE user_id = ' . $uidA
)->fetchColumn(), 'иван');
$check('v6: settings table created', (int) $db->query(
    "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'settings'"
)->fetchColumn(), 1);
$signalCols = $db->query('PRAGMA table_info(signals)')->fetchAll(PDO::FETCH_COLUMN, 1);
$check('v6: signals.delivered_at added', in_array('delivered_at', $signalCols, true), true);
$check('v10: race_events.model added',
    in_array('model', $db->query('PRAGMA table_info(race_events)')->fetchAll(PDO::FETCH_COLUMN, 1), true), true);
$check('v10: race_rows.model added',
    in_array('model', $db->query('PRAGMA table_info(race_rows)')->fetchAll(PDO::FETCH_COLUMN, 1), true), true);
$check('v12: old solo model defaults to relay', (string) $db->query(
    'SELECT model FROM solo_records WHERE user_id = ' . $uidA
)->fetchColumn(), 'mini2');
$check('v12: old events build defaults to relay', (string) $db->query(
    "SELECT DISTINCT model || '/' || motor || '/' || prop || '/' || battery FROM race_events"
)->fetchColumn(), 'mini2/2306/3/4s');
$check('v12: old race rows build defaults to relay', (string) $db->query(
    "SELECT DISTINCT model || '/' || motor || '/' || prop || '/' || battery FROM race_rows"
)->fetchColumn(), 'mini2/2306/3/4s');
$migrated0 = flyResultsSoloUpsert($db, $uidA, 'Иван', '', 'utt1', 'angle', 39.0, 3, $now, 'racing');
$check('v10: solo model racing separate', (int) $db->query(
    "SELECT COUNT(*) FROM solo_records WHERE user_id = {$uidA} AND track = 'utt1' AND mode = 'angle'"
)->fetchColumn(), 2);
$check('v10: solo racing best saved', round((float) $db->query(
    "SELECT time FROM solo_records WHERE user_id = {$uidA} AND track = 'utt1' AND mode = 'angle' AND model = 'racing'"
)->fetchColumn(), 2), 39.0);
$check('v10: solo legacy row preserved', round((float) $db->query(
    "SELECT time FROM solo_records WHERE user_id = {$uidA} AND track = 'utt1' AND mode = 'angle' AND model = 'mini2'"
)->fetchColumn(), 2), 40.0);
$eventCols = $db->query('PRAGMA table_info(race_events)')->fetchAll(PDO::FETCH_COLUMN, 1);
$rowCols = $db->query('PRAGMA table_info(race_rows)')->fetchAll(PDO::FETCH_COLUMN, 1);
$check('v11: race_events build columns', array_values(array_intersect(['motor', 'prop', 'battery'], $eventCols)), ['motor', 'prop', 'battery']);
$check('v11: race_rows build columns', array_values(array_intersect(['motor', 'prop', 'battery'], $rowCols)), ['motor', 'prop', 'battery']);
$check('v11: old solo build defaults to relay', implode('/', [
    (string) $db->query("SELECT motor FROM solo_records WHERE user_id = {$uidA} AND model = 'mini2'")->fetchColumn(),
    (string) $db->query("SELECT prop FROM solo_records WHERE user_id = {$uidA} AND model = 'mini2'")->fetchColumn(),
    (string) $db->query("SELECT battery FROM solo_records WHERE user_id = {$uidA} AND model = 'mini2'")->fetchColumn(),
]), '2306/3/4s');
flyResultsSoloUpsert($db, $uidA, 'Иван', '', 'utt1', 'angle', 38.0, 3, $now, 'racing', '2807', '5', '6s');
$check('v11: solo build separate from blank equip', (int) $db->query(
    "SELECT COUNT(*) FROM solo_records WHERE user_id = {$uidA} AND track = 'utt1' AND mode = 'angle' AND model = 'racing'"
)->fetchColumn(), 2);
$check('v11: solo full build saved', implode('/', [
    (string) $db->query("SELECT motor FROM solo_records WHERE user_id = {$uidA} AND model = 'racing' AND time = 38.0")->fetchColumn(),
    (string) $db->query("SELECT prop FROM solo_records WHERE user_id = {$uidA} AND model = 'racing' AND time = 38.0")->fetchColumn(),
    (string) $db->query("SELECT battery FROM solo_records WHERE user_id = {$uidA} AND model = 'racing' AND time = 38.0")->fetchColumn(),
]), '2807/5/6s');

/* ── 2. v8 → v9: finishes бэкфиллится, рейтинги не пересчитываются ──── */
$tmp2 = $tmp . '-v8';
putenv('FLY_DATA_DIR=' . $tmp2);
@mkdir($tmp2, 0755, true);
$legacyPdo($tmp2 . DIRECTORY_SEPARATOR . 'signaling.db', 8);
$raw = new PDO('sqlite:' . $tmp2 . DIRECTORY_SEPARATOR . 'signaling.db');
$raw->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
$seedEvents($raw, false);
/* Ставим «правильный» рейтинг: его пересчёт не должен измениться. */
$raw->exec('UPDATE ratings SET rating = 1300.5, races = 2, wins = 2, podiums = 2, place_sum = 2, finishes = 0 WHERE user_id = ' . $uidA);
$raw->exec('UPDATE ratings SET rating = 1100.5, races = 2, wins = 0, podiums = 2, place_sum = 4, finishes = 0 WHERE user_id = ' . $uidB);
$raw = null;

$resetDb();
$db2 = FlyDb::getInstance();
$check('v8: user_version -> 16', (int) $db2->query('PRAGMA user_version')->fetchColumn(), 16);
$rA2 = $db2->query('SELECT * FROM ratings WHERE user_id = ' . $uidA)->fetch();
$rB2 = $db2->query('SELECT * FROM ratings WHERE user_id = ' . $uidB)->fetch();
$check('v8: A finishes backfilled', (int) $rA2['finishes'], 2);
$check('v8: B finishes backfilled', (int) $rB2['finishes'], 2);
$check('v8: A rating untouched', (float) $rA2['rating'], 1300.5);
$check('v8: B rating untouched', (float) $rB2['rating'], 1100.5);
$check('v8: A races untouched', (int) $rA2['races'], 2);
$check('v8: race_rows name_norm backfilled', (string) $db2->query(
    'SELECT name_norm FROM race_rows WHERE user_id = ' . $uidB . ' LIMIT 1'
)->fetchColumn(), 'b');
$check('v8: old event build defaults to relay', (string) $db2->query(
    "SELECT model || '/' || motor || '/' || prop || '/' || battery FROM race_events WHERE record_key = 'legacy:1'"
)->fetchColumn(), 'mini2/2306/3/4s');

/* Уборка временных каталогов. */
$db = null;
$db2 = null;
$raw = null;
FlyDb::close();
foreach ([$tmp, $tmp2] as $dir) {
    foreach (['signaling.db', 'signaling.db-wal', 'signaling.db-shm'] as $f) {
        @unlink($dir . DIRECTORY_SEPARATOR . $f);
    }
    @rmdir($dir);
}

if ($fail) {
    fwrite(STDERR, "\nFAILED: {$fail}\n");
    exit(1);
}
echo "\nOK: миграции v6→v14 пересчитывают/бэкфиллят рейтинг, чистят done/failed,"
    . " заполняют name_norm и параметры сборки по умолчанию релея, создают таблицы повторов и их ключей, не трогают рейтинг на поздней схеме.\n";
