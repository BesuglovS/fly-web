<?php
declare(strict_types=1);

/**
 * Хранилище сигналинга сетевой игры (SQLite).
 *
 * Файл БД лежит ВНЕ webroot — в каталоге `data/` рядом с `public/`
 * (на проде `/var/www/fly.nayanovaacademy.ru/data/signaling.db`), поэтому
 * деплой, который пересоздаёт `public/`, его не трогает. Путь можно
 * переопределить переменной окружения FLY_DATA_DIR (локальный запуск/тесты).
 *
 * Схема развивается миграциями по маркеру PRAGMA user_version — как в auth-web.
 */
class FlyDb
{
    private static ?PDO $pdo = null;

    public static function dataDir(): string
    {
        $env = getenv('FLY_DATA_DIR');
        if (is_string($env) && $env !== '') {
            return rtrim($env, "/\\");
        }
        // server/lib -> server -> <корень проекта> -> data
        return dirname(__DIR__, 2) . DIRECTORY_SEPARATOR . 'data';
    }

    public static function getInstance(): PDO
    {
        if (self::$pdo === null) {
            $dir = self::dataDir();
            if (!is_dir($dir)) {
                if (!@mkdir($dir, 0755, true) && !is_dir($dir)) {
                    throw new RuntimeException('Не удалось создать каталог данных: ' . $dir);
                }
            }
            if (!is_writable($dir)) {
                throw new RuntimeException('Каталог данных недоступен для записи: ' . $dir);
            }

            $pdo = new PDO('sqlite:' . $dir . DIRECTORY_SEPARATOR . 'signaling.db', null, null, [
                PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
                PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
                PDO::ATTR_EMULATE_PREPARES => false,
            ]);
            /* busy_timeout — ДО journal_mode=WAL: включение WAL требует
               кратковременной эксклюзивной блокировки и при живом втором
               соединении падало SQLITE_BUSY мгновенно (без ожидания). */
            $pdo->exec('PRAGMA busy_timeout=5000');

            /* Инициализацию повторяем при временной блокировке: два воркера на
               свежей/обновлённой БД иначе получали «database is locked» 500. */
            $attempt = 0;
            while (true) {
                try {
                    $pdo->exec('PRAGMA journal_mode=WAL');
                    $pdo->exec('PRAGMA foreign_keys=ON');
                    /* Миграцию сериализуем: два воркера на свежей/обновлённой БД
                       иначе оба делают ALTER TABLE, и второй падает с «duplicate
                       column name» (необработанный 500). Внутри immediateTxn второй
                       прочитает уже поднятую user_version и пропустит миграции. */
                    if ((int) $pdo->query('PRAGMA user_version')->fetchColumn() < 16) {
                        self::immediateTxn($pdo, static function (PDO $db): void {
                            self::migrate($db);
                        });
                    }
                    break;
                } catch (PDOException $e) {
                    $attempt++;
                    $msg = strtolower($e->getMessage());
                    $busy = strpos($msg, 'locked') !== false || strpos($msg, 'busy') !== false;
                    if (!$busy || $attempt >= 4) {
                        throw $e;
                    }
                    usleep(100000 * $attempt);
                }
            }
            self::$pdo = $pdo;
        }
        return self::$pdo;
    }

    private static function migrate(PDO $db): void
    {
        // Схема сигналинга: комнаты до 4 игроков, присутствие игроков,
        // очередь SDP-сообщений (offer/answer) между парами участников.
        $version = (int) $db->query('PRAGMA user_version')->fetchColumn();
        if ($version < 1) {
            $db->exec("
                CREATE TABLE IF NOT EXISTS rooms (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    created_at INTEGER NOT NULL
                );

                CREATE TABLE IF NOT EXISTS players (
                    user_id INTEGER PRIMARY KEY,
                    name TEXT NOT NULL DEFAULT '',
                    room_id INTEGER NOT NULL,
                    joined_at INTEGER NOT NULL,
                    seen_at INTEGER NOT NULL,
                    FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
                );

                CREATE INDEX IF NOT EXISTS idx_players_room ON players(room_id);
                CREATE INDEX IF NOT EXISTS idx_players_seen ON players(seen_at);

                CREATE TABLE IF NOT EXISTS signals (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    room_id INTEGER NOT NULL,
                    from_user_id INTEGER NOT NULL,
                    to_user_id INTEGER NOT NULL,
                    sdp_type TEXT NOT NULL,
                    sdp TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
                );

                CREATE INDEX IF NOT EXISTS idx_signals_to ON signals(room_id, to_user_id);

                CREATE TABLE IF NOT EXISTS rate_limits (
                    name TEXT PRIMARY KEY,
                    window_started_at INTEGER NOT NULL,
                    hits INTEGER NOT NULL DEFAULT 0
                );
            ");
            $db->exec('PRAGMA user_version = 1');
        }
        if ($version < 2) {
            self::migrateV2($db);
            $db->exec('PRAGMA user_version = 2');
        }
        if ($version < 3) {
            self::migrateV3($db);
            $db->exec('PRAGMA user_version = 3');
        }
        if ($version < 4) {
            self::migrateV4($db);
            $db->exec('PRAGMA user_version = 4');
        }
        if ($version < 5) {
            self::migrateV5($db);
            $db->exec('PRAGMA user_version = 5');
        }
        if ($version < 6) {
            self::migrateV6($db);
            $db->exec('PRAGMA user_version = 6');
        }
        if ($version < 7) {
            self::migrateV7($db);
            $db->exec('PRAGMA user_version = 7');
        }
        if ($version < 8) {
            self::migrateV8($db);
            $db->exec('PRAGMA user_version = 8');
        }
        if ($version < 9) {
            self::migrateV9($db);
            $db->exec('PRAGMA user_version = 9');
        }
        if ($version < 10) {
            self::migrateV10($db);
            $db->exec('PRAGMA user_version = 10');
        }
        if ($version < 11) {
            self::migrateV11($db);
            $db->exec('PRAGMA user_version = 11');
        }
        if ($version < 12) {
            self::migrateV12($db);
            $db->exec('PRAGMA user_version = 12');
        }
        if ($version < 13) {
            self::migrateV13($db);
            $db->exec('PRAGMA user_version = 13');
        }
        if ($version < 14) {
            self::migrateV14($db);
            $db->exec('PRAGMA user_version = 14');
        }
        if ($version < 15) {
            self::migrateV15($db);
            $db->exec('PRAGMA user_version = 15');
        }
        if ($version < 16) {
            self::migrateV16($db);
            $db->exec('PRAGMA user_version = 16');
        }
    }

    /**
     * Миграция v16: синхронизированная статистика пилота для «Лётной книжки»
     * администратора. Клиент присылает снимок stats в progress.php sync;
     * сервер нормализует и монотонно сливает его с сохранённым.
     */
    private static function migrateV16(PDO $db): void
    {
        $db->exec("
            CREATE TABLE IF NOT EXISTS pilot_stats (
                user_id INTEGER PRIMARY KEY,
                stats_json TEXT NOT NULL DEFAULT '',
                updated_at INTEGER NOT NULL DEFAULT 0
            );
        ");
    }

    /**
     * Миграция v15: опыт пилота, ранги по скользящему окну 30 дней и
     * достижения. pilot_ledger — журнал начислений с идемпотентными ключами
     * (день по UTC+4), pilot_rank_snapshots — замороженный суточный снимок
     * ранга, pilot_achievements — постоянные достижения.
     */
    private static function migrateV15(PDO $db): void
    {
        $db->exec("
            CREATE TABLE IF NOT EXISTS pilot_ledger (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                day TEXT NOT NULL,
                key TEXT NOT NULL,
                xp INTEGER NOT NULL DEFAULT 0,
                kind TEXT NOT NULL DEFAULT '',
                created_at INTEGER NOT NULL DEFAULT 0,
                UNIQUE(user_id, key)
            );
            CREATE INDEX IF NOT EXISTS idx_pilot_ledger_user_day ON pilot_ledger(user_id, day);

            CREATE TABLE IF NOT EXISTS pilot_rank_snapshots (
                user_id INTEGER NOT NULL,
                day TEXT NOT NULL,
                window_xp INTEGER NOT NULL DEFAULT 0,
                rank_index INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (user_id, day)
            );

            CREATE TABLE IF NOT EXISTS pilot_achievements (
                user_id INTEGER NOT NULL,
                achievement_id TEXT NOT NULL,
                unlocked_at INTEGER NOT NULL DEFAULT 0,
                verified INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (user_id, achievement_id)
            );
        ");
    }

    /**
     * Миграция v14: индекс ключей заездов архива, относящихся к повторам.
     *
     * Раньше соответствие «запись архива -> повтор» вычислялось полным
     * сканом и JSON-декодом всех строк replays на каждый запрос истории,
     * рекордов и рейтинга. Теперь ключи хранятся отдельно и выбираются по
     * индексу; существующие записи заполняются один раз.
     */
    private static function migrateV14(PDO $db): void
    {
        $db->exec("
            CREATE TABLE IF NOT EXISTS replay_event_keys (
                replay_id TEXT NOT NULL,
                event_key TEXT NOT NULL,
                PRIMARY KEY (replay_id, event_key)
            );
        ");
        $db->exec('CREATE INDEX IF NOT EXISTS idx_replay_event_keys_key ON replay_event_keys(event_key)');
        require_once __DIR__ . '/replays.php';
        $ins = $db->prepare('INSERT OR IGNORE INTO replay_event_keys (replay_id, event_key) VALUES (?, ?)');
        $rows = $db->query('SELECT id, meta_json FROM replays')->fetchAll();
        foreach ($rows as $row) {
            $meta = json_decode((string) ($row['meta_json'] ?? ''), true);
            if (!is_array($meta)) {
                continue;
            }
            foreach (flyReplaysEventKeys($meta) as $key) {
                $ins->execute([(string) $row['id'], $key]);
            }
        }
    }

    /**
     * Миграция v13: метаданные загруженных с LAN-релея 3D-повторов заездов.
     * Сами gzip-JSON файлы лежат рядом с БД в data/replays/ и переживают
     * деплой; таблица хранит список, размеры и учёт лимита 500 МБ.
     */
    private static function migrateV13(PDO $db): void
    {
        $db->exec("
            CREATE TABLE IF NOT EXISTS replays (
                id TEXT PRIMARY KEY,
                kind TEXT NOT NULL DEFAULT 'room',
                title TEXT NOT NULL DEFAULT '',
                started_at INTEGER NOT NULL DEFAULT 0,
                finished_at INTEGER NOT NULL DEFAULT 0,
                duration_ms INTEGER NOT NULL DEFAULT 0,
                size_bytes INTEGER NOT NULL DEFAULT 0,
                sha256 TEXT NOT NULL DEFAULT '',
                meta_json TEXT NOT NULL DEFAULT '',
                uploaded_at INTEGER NOT NULL DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS idx_replays_started ON replays(started_at DESC, uploaded_at DESC);
        ");
    }

    /**
     * Миграция v2: комната как самостоятельная игра — название, карта,
     * параметры (JSON), хост и признак старта. Позволяет вести несколько
     * сетевых игр одновременно и подключаться к конкретной.
     */
    private static function migrateV2(PDO $db): void
    {
        $cols = [];
        foreach ($db->query('PRAGMA table_info(rooms)') as $row) {
            $cols[(string) $row['name']] = true;
        }
        $add = [
            'title'        => "ALTER TABLE rooms ADD COLUMN title TEXT NOT NULL DEFAULT ''",
            'map'          => "ALTER TABLE rooms ADD COLUMN map TEXT NOT NULL DEFAULT 'meadow'",
            'params'       => "ALTER TABLE rooms ADD COLUMN params TEXT NOT NULL DEFAULT '{}'",
            'host_user_id' => "ALTER TABLE rooms ADD COLUMN host_user_id INTEGER NOT NULL DEFAULT 0",
            'started'      => "ALTER TABLE rooms ADD COLUMN started INTEGER NOT NULL DEFAULT 0",
        ];
        foreach ($add as $col => $sql) {
            if (!isset($cols[$col])) {
                $db->exec($sql);
            }
        }
    }

    /**
     * Миграция v3: слот игрока в комнате (0..3) — стабильная точка спавна,
     * чтобы при старте участники не появлялись в одной точке. Существующим
     * игрокам слоты назначаются по порядку входа.
     */
    private static function migrateV3(PDO $db): void
    {
        $cols = [];
        foreach ($db->query('PRAGMA table_info(players)') as $row) {
            $cols[(string) $row['name']] = true;
        }
        if (!isset($cols['slot'])) {
            $db->exec('ALTER TABLE players ADD COLUMN slot INTEGER NOT NULL DEFAULT -1');
        }

        $roomIds = $db->query('SELECT id FROM rooms')->fetchAll(PDO::FETCH_COLUMN);
        $selectPlayers = $db->prepare(
            'SELECT user_id FROM players WHERE room_id = ? ORDER BY joined_at ASC, user_id ASC'
        );
        $setSlot = $db->prepare('UPDATE players SET slot = ? WHERE user_id = ?');
        foreach ($roomIds as $roomId) {
            $selectPlayers->execute([(int) $roomId]);
            $taken = [];
            foreach ($selectPlayers->fetchAll(PDO::FETCH_COLUMN) as $uid) {
                $slot = -1;
                for ($s = 0; $s < 4; $s++) { // слотов ровно столько, сколько мест в комнате
                    if (!isset($taken[$s])) {
                        $slot = $s;
                        break;
                    }
                }
                if ($slot >= 0) {
                    $taken[$slot] = true;
                }
                $setSlot->execute([$slot, (int) $uid]);
            }
        }
    }

    /**
     * Миграция v4: размер комнаты (`rooms.max`) — хост выбирает число
     * участников (например 2/4/6/8) для игры в локальной сети.
     */
    private static function migrateV4(PDO $db): void
    {
        $cols = [];
        foreach ($db->query('PRAGMA table_info(rooms)') as $row) {
            $cols[(string) $row['name']] = true;
        }
        if (!isset($cols['max'])) {
            $db->exec('ALTER TABLE rooms ADD COLUMN max INTEGER NOT NULL DEFAULT 4');
        }
    }

    /**
     * Миграция v5: архив результатов гонок и рейтинг Elo.
     *
     * race_events — один заезд/гонка; record_key защищает от повторной
     * синхронизации. race_rows — результаты участников. ratings —
     * пересчитываемый снимок Elo (источник истины — race_events/race_rows).
     */
    private static function migrateV5(PDO $db): void
    {
        $db->exec("
            CREATE TABLE IF NOT EXISTS race_events (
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

            CREATE TABLE IF NOT EXISTS race_rows (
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
                UNIQUE(event_id, user_id),
                FOREIGN KEY (event_id) REFERENCES race_events(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS ratings (
                user_id INTEGER PRIMARY KEY,
                name TEXT NOT NULL DEFAULT '',
                class_name TEXT NOT NULL DEFAULT '',
                rating REAL NOT NULL DEFAULT 1200,
                races INTEGER NOT NULL DEFAULT 0,
                wins INTEGER NOT NULL DEFAULT 0,
                podiums INTEGER NOT NULL DEFAULT 0,
                place_sum INTEGER NOT NULL DEFAULT 0,
                last_event_at INTEGER NOT NULL DEFAULT 0,
                updated_at INTEGER NOT NULL DEFAULT 0
            );

            CREATE INDEX IF NOT EXISTS idx_race_events_rated ON race_events(rated, finished_at);
            CREATE INDEX IF NOT EXISTS idx_race_events_finished ON race_events(finished_at);
            CREATE INDEX IF NOT EXISTS idx_race_rows_user ON race_rows(user_id);
        ");
    }

    /**
     * Миграция v6: личные рекорды одиночных полётов по трассам.
     *
     * Одна строка на пользователя/трассу/режим: best_time, лучшие звёзды и
     * число попыток. Для доски рекордов важны лучшие результаты, поэтому
     * каждая новая попытка обновляет только минимум времени, но увеличивает
     * счётчик попыток. Личные рекорды не участвуют в Elo.
     */
    private static function migrateV6(PDO $db): void
    {
        $db->exec("
            CREATE TABLE IF NOT EXISTS solo_records (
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

            CREATE INDEX IF NOT EXISTS idx_solo_records_track
                ON solo_records(track, mode, time);
            CREATE INDEX IF NOT EXISTS idx_solo_records_class
                ON solo_records(class_name);
        ");
    }

    /**
     * Миграция v7: число финишей для корректного «среднего места».
     *
     * place_sum копится только по доехавшим, а races включает сходы, поэтому
     * avg_place = place_sum / races занижал среднее место у тех, кто часто
     * сходит. Отдельный счётчик финишей исправляет рейтинг без пересчёта
     * самих очков Elo.
     */
    private static function migrateV7(PDO $db): void
    {
        $cols = [];
        foreach ($db->query('PRAGMA table_info(ratings)') as $row) {
            $cols[(string) $row['name']] = true;
        }
        if (!isset($cols['finishes'])) {
            $db->exec('ALTER TABLE ratings ADD COLUMN finishes INTEGER NOT NULL DEFAULT 0');
            /* Столбец только что добавлен: у существующего рейтинга finishes=0
               при непустом place_sum/races, и «среднее место» становилось
               0/0 → фолбэк на races. Один раз пересобираем снимок рейтинга по
               архиву — той же логикой, что flyRatingRebuild() (миграция уже
               идёт внутри BEGIN IMMEDIATE). */
            require_once __DIR__ . '/rating.php';
            flyRatingRebuild($db);
        }
    }

    /**
     * Миграция v8: подтверждение приёма SDP.
     *
     * Раньше сигнал удалялся сразу при чтении, ещё до отправки ответа: обрыв
     * HTTP после коммита терял offer/answer безвозвратно. Теперь сигнал
     * помечается доставленным и удаляется только по ack клиента (или по TTL).
     */
    private static function migrateV8(PDO $db): void
    {
        $cols = [];
        foreach ($db->query('PRAGMA table_info(signals)') as $row) {
            $cols[(string) $row['name']] = true;
        }
        if (!isset($cols['delivered_at'])) {
            $db->exec('ALTER TABLE signals ADD COLUMN delivered_at INTEGER NOT NULL DEFAULT 0');
        }
    }

    /**
     * Миграция v9: служебные настройки, Unicode-поиск и чистка противоречий.
     *
     * 1) settings — key/value для атомарной границы ingest (results_min_ts) и
     *    одноразовых «замков» (рейтинговая комната учитывается один раз).
     *    Раньше граница хранилась в файле и писалась после COMMIT: между
     *    коммитом purge и записью файла ingest успевал вернуть удалённые
     *    события (BE-02).
     * 2) race_rows.name_norm / solo_records.name_norm — нижний регистр имени:
     *    SQLite LIKE не делает Unicode case-fold, и q=иван не находил «Иван».
     * 3) Инвариант done/failed: done=1 ⇒ failed=0, done=0 ⇒ failed=1.
     *    Противоречивые строки давали место по done и поражение в Elo по
     *    failed; после чистки пересчитываем рейтинг (BE-06).
     * 4) Бэкфилл finishes для БД, где v7 применилась без пересчёта (BE-03).
     */
    private static function migrateV9(PDO $db): void
    {
        $db->exec("
            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL DEFAULT '',
                updated_at INTEGER NOT NULL DEFAULT 0
            );
        ");

        require_once __DIR__ . '/results.php';

        $rowCols = [];
        foreach ($db->query('PRAGMA table_info(race_rows)') as $row) {
            $rowCols[(string) $row['name']] = true;
        }
        if (!isset($rowCols['name_norm'])) {
            $db->exec("ALTER TABLE race_rows ADD COLUMN name_norm TEXT NOT NULL DEFAULT ''");
        }
        $soloCols = [];
        foreach ($db->query('PRAGMA table_info(solo_records)') as $row) {
            $soloCols[(string) $row['name']] = true;
        }
        if (!isset($soloCols['name_norm'])) {
            $db->exec("ALTER TABLE solo_records ADD COLUMN name_norm TEXT NOT NULL DEFAULT ''");
        }
        foreach (['race_rows', 'solo_records'] as $table) {
            $update = $db->prepare("UPDATE {$table} SET name_norm = ? WHERE id = ?");
            $lastId = 0;
            while (true) {
                $stmt = $db->prepare(
                    "SELECT id, name FROM {$table} WHERE id > ? AND name_norm = '' ORDER BY id LIMIT 500"
                );
                $stmt->execute([$lastId]);
                $batch = $stmt->fetchAll();
                if (!$batch) {
                    break;
                }
                foreach ($batch as $row) {
                    $lastId = (int) $row['id'];
                    $update->execute([flyResultsNameNorm((string) $row['name']), $lastId]);
                }
            }
        }

        $fixed = (int) $db->exec(
            'UPDATE race_rows SET failed = CASE WHEN done = 1 THEN 0 ELSE 1 END
             WHERE (done = 1 AND failed <> 0) OR (done = 0 AND failed <> 1)'
        );

        require_once __DIR__ . '/rating.php';
        if ($fixed > 0) {
            /* Противоречий больше нет — Elo надо пересчитать целиком. */
            flyRatingRebuild($db);
        } else {
            /* БД уже на v8 и рейтинг пересчитан старой v7 без finishes:
               достаточно восстановить счётчик финишей по событиям Elo
               (полный replay не нужен, рейтинги не меняются). */
            $db->exec(
                'UPDATE ratings SET finishes = COALESCE((
                    SELECT COUNT(*) FROM race_rows r
                    JOIN race_events e ON e.id = r.event_id
                    WHERE e.rated = 1 AND r.user_id = ratings.user_id
                      AND r.failed = 0 AND r.place > 0
                      AND (SELECT COUNT(*) FROM race_rows r2
                           WHERE r2.event_id = e.id AND r2.user_id > 0) >= 2
                ), 0)'
            );
        }
    }

    /**
     * Миграция v10: модель БПЛА в результатах и рекордах.
     *
     * race_events/race_rows получают model (ID модели), solo_records —
     * model и уникальность (user_id, track, mode, model), чтобы рекорды
     * разных дронов не затирали друг друга и фильтровались по модели.
     */
    private static function migrateV10(PDO $db): void
    {
        $hasColumn = static function (PDO $db, string $table, string $column): bool {
            foreach ($db->query("PRAGMA table_info({$table})") as $row) {
                if ((string) $row['name'] === $column) {
                    return true;
                }
            }
            return false;
        };
        if (!$hasColumn($db, 'race_events', 'model')) {
            $db->exec("ALTER TABLE race_events ADD COLUMN model TEXT NOT NULL DEFAULT ''");
        }
        if (!$hasColumn($db, 'race_rows', 'model')) {
            $db->exec("ALTER TABLE race_rows ADD COLUMN model TEXT NOT NULL DEFAULT ''");
        }
        if (!$hasColumn($db, 'solo_records', 'model')) {
            $db->exec('DROP TABLE IF EXISTS solo_records_v9');
            $db->exec('ALTER TABLE solo_records RENAME TO solo_records_v9');
            $db->exec("
                CREATE TABLE solo_records (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    user_id INTEGER NOT NULL,
                    name TEXT NOT NULL DEFAULT '',
                    name_norm TEXT NOT NULL DEFAULT '',
                    class_name TEXT NOT NULL DEFAULT '',
                    track TEXT NOT NULL,
                    mode TEXT NOT NULL DEFAULT 'angle',
                    model TEXT NOT NULL DEFAULT '',
                    time REAL NOT NULL,
                    stars INTEGER NOT NULL DEFAULT 0,
                    attempts INTEGER NOT NULL DEFAULT 1,
                    best_at INTEGER NOT NULL DEFAULT 0,
                    last_at INTEGER NOT NULL DEFAULT 0,
                    UNIQUE(user_id, track, mode, model)
                );
            ");
            $db->exec("
                INSERT INTO solo_records
                    (id, user_id, name, name_norm, class_name, track, mode, model,
                     time, stars, attempts, best_at, last_at)
                SELECT id, user_id, name, name_norm, class_name, track, mode, '',
                       time, stars, attempts, best_at, last_at
                FROM solo_records_v9;
            ");
            $db->exec('DROP TABLE solo_records_v9');
            $db->exec(
                'CREATE INDEX IF NOT EXISTS idx_solo_records_track ON solo_records(track, mode, model, time)'
            );
            $db->exec(
                'CREATE INDEX IF NOT EXISTS idx_solo_records_class ON solo_records(class_name)'
            );
        }
    }

    /**
     * Миграция v11: все параметры сборки БПЛА (моторы, винты, аккумулятор)
     * в результатах и рекордах — рядом с model.
     *
     * solo_records получает motor/prop/battery и уникальность по полной
     * сборке, чтобы рекорды разных конфигураций одного дрона не затирали
     * друг друга.
     */
    private static function migrateV11(PDO $db): void
    {
        $hasColumn = static function (PDO $db, string $table, string $column): bool {
            foreach ($db->query("PRAGMA table_info({$table})") as $row) {
                if ((string) $row['name'] === $column) {
                    return true;
                }
            }
            return false;
        };
        foreach (['race_events', 'race_rows'] as $table) {
            foreach (['motor', 'prop', 'battery'] as $column) {
                if (!$hasColumn($db, $table, $column)) {
                    $db->exec("ALTER TABLE {$table} ADD COLUMN {$column} TEXT NOT NULL DEFAULT ''");
                }
            }
        }
        if (!$hasColumn($db, 'solo_records', 'motor')) {
            $db->exec('DROP TABLE IF EXISTS solo_records_v10');
            $db->exec('ALTER TABLE solo_records RENAME TO solo_records_v10');
            $db->exec("
                CREATE TABLE solo_records (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    user_id INTEGER NOT NULL,
                    name TEXT NOT NULL DEFAULT '',
                    name_norm TEXT NOT NULL DEFAULT '',
                    class_name TEXT NOT NULL DEFAULT '',
                    track TEXT NOT NULL,
                    mode TEXT NOT NULL DEFAULT 'angle',
                    model TEXT NOT NULL DEFAULT '',
                    motor TEXT NOT NULL DEFAULT '',
                    prop TEXT NOT NULL DEFAULT '',
                    battery TEXT NOT NULL DEFAULT '',
                    time REAL NOT NULL,
                    stars INTEGER NOT NULL DEFAULT 0,
                    attempts INTEGER NOT NULL DEFAULT 1,
                    best_at INTEGER NOT NULL DEFAULT 0,
                    last_at INTEGER NOT NULL DEFAULT 0,
                    UNIQUE(user_id, track, mode, model, motor, prop, battery)
                );
            ");
            $db->exec("
                INSERT INTO solo_records
                    (id, user_id, name, name_norm, class_name, track, mode,
                     model, motor, prop, battery, time, stars, attempts, best_at, last_at)
                SELECT id, user_id, name, name_norm, class_name, track, mode,
                       model, '', '', '', time, stars, attempts, best_at, last_at
                FROM solo_records_v10;
            ");
            $db->exec('DROP TABLE solo_records_v10');
            $db->exec(
                'CREATE INDEX IF NOT EXISTS idx_solo_records_track
                    ON solo_records(track, mode, model, motor, prop, battery, time)'
            );
            $db->exec(
                'CREATE INDEX IF NOT EXISTS idx_solo_records_class ON solo_records(class_name)'
            );
        }
    }

    /**
     * Миграция v12: старые результаты и рекорды без параметров сборки
     * заполняются значениями релея по умолчанию: mini2 / 2306 / 3 / 4s.
     *
     * Для solo_records возможны совпадения после проставления умолчаний —
     * сливаем их в одну запись (лучшее время, суммарные попытки).
     */
    private static function migrateV12(PDO $db): void
    {
        $defaults = [
            'model' => 'mini2',
            'motor' => '2306',
            'prop' => '3',
            'battery' => '4s',
        ];
        foreach (['race_events', 'race_rows'] as $table) {
            $db->exec(
                "UPDATE {$table} SET
                    model = CASE WHEN model = '' THEN '{$defaults['model']}' ELSE model END,
                    motor = CASE WHEN motor = '' THEN '{$defaults['motor']}' ELSE motor END,
                    prop = CASE WHEN prop = '' THEN '{$defaults['prop']}' ELSE prop END,
                    battery = CASE WHEN battery = '' THEN '{$defaults['battery']}' ELSE battery END
                 WHERE model = '' OR motor = '' OR prop = '' OR battery = ''"
            );
        }
        $rows = $db->query('SELECT * FROM solo_records ORDER BY id ASC')->fetchAll();
        if (!$rows) {
            return;
        }
        $norm = [];
        foreach ($rows as $row) {
            $model = (string) ($row['model'] ?? '');
            $motor = (string) ($row['motor'] ?? '');
            $prop = (string) ($row['prop'] ?? '');
            $battery = (string) ($row['battery'] ?? '');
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
            $key = implode('|', [
                (int) $row['user_id'], (string) $row['track'], (string) $row['mode'],
                $model, $motor, $prop, $battery,
            ]);
            $time = (float) $row['time'];
            $attempts = max(1, (int) $row['attempts']);
            $bestAt = (int) $row['best_at'];
            $lastAt = (int) $row['last_at'];
            $stars = (int) $row['stars'];
            if (!isset($norm[$key])) {
                $name = (string) $row['name'];
                $nameNorm = (string) ($row['name_norm'] ?? '');
                if ($nameNorm === '' && function_exists('flyResultsNameNorm')) {
                    $nameNorm = flyResultsNameNorm($name);
                }
                $norm[$key] = [
                    'user_id' => (int) $row['user_id'],
                    'name' => $name,
                    'name_norm' => $nameNorm,
                    'class_name' => (string) $row['class_name'],
                    'track' => (string) $row['track'],
                    'mode' => (string) $row['mode'],
                    'model' => $model,
                    'motor' => $motor,
                    'prop' => $prop,
                    'battery' => $battery,
                    'time' => $time,
                    'stars' => $stars,
                    'attempts' => $attempts,
                    'best_at' => $bestAt,
                    'last_at' => $lastAt,
                ];
                continue;
            }
            $cur = &$norm[$key];
            $cur['attempts'] += $attempts;
            if ($time < (float) $cur['time']) {
                $cur['time'] = $time;
                $cur['stars'] = $stars;
                $cur['best_at'] = $bestAt;
            }
            if ((string) $cur['class_name'] === '' && (string) $row['class_name'] !== '') {
                $cur['class_name'] = (string) $row['class_name'];
            }
            if ((string) $cur['name'] === '' && (string) $row['name'] !== '') {
                $cur['name'] = (string) $row['name'];
            }
            if ($lastAt > (int) $cur['last_at']) {
                $cur['last_at'] = $lastAt;
            }
            unset($cur);
        }
        $db->exec('DELETE FROM solo_records');
        $ins = $db->prepare(
            'INSERT INTO solo_records
                (user_id, name, name_norm, class_name, track, mode, model, motor, prop, battery,
                 time, stars, attempts, best_at, last_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        foreach ($norm as $rec) {
            $ins->execute([
                $rec['user_id'], $rec['name'], $rec['name_norm'], $rec['class_name'],
                $rec['track'], $rec['mode'], $rec['model'], $rec['motor'], $rec['prop'],
                $rec['battery'], $rec['time'], $rec['stars'], $rec['attempts'],
                $rec['best_at'], $rec['last_at'],
            ]);
        }
    }

    /**
     * Закрыть соединение и сбросить кэш PDO (тесты/смена каталога).
     * На Windows открытый SQLite-файл нельзя удалить — без close() временные
     * каталоги тестов копились в %TEMP%.
     */
    public static function close(): void
    {
        self::$pdo = null;
    }

    /**
     * BEGIN IMMEDIATE с корректным режимом транзакции (нюанс pdo_sqlite:
     * exec('BEGIN') не регистрирует транзакцию в драйвере на части версий PHP).
     * Логика общая с auth-web (Auth::immediateTxn / track.php).
     */
    public static function immediateTxn(PDO $db, callable $fn)
    {
        $db->exec('BEGIN IMMEDIATE');
        $driverTxn = $db->inTransaction();
        try {
            $result = $fn($db);
            if ($driverTxn) {
                $db->commit();
            } else {
                $db->exec('COMMIT');
            }
            return $result;
        } catch (Throwable $e) {
            try {
                if ($driverTxn) {
                    if ($db->inTransaction()) {
                        $db->rollBack();
                    }
                } else {
                    $db->exec('ROLLBACK');
                }
            } catch (Throwable $ignored) {
            }
            throw $e;
        }
    }

    /**
     * Удалить протухших игроков, осиротевшие комнаты и старые сигналы.
     * Кэш SDP-сообщений короткоживущий: дольше пары минут они не нужны.
     */
    public static function cleanup(PDO $db, ?int $now = null, int $playerTtl = 60, int $signalTtl = 120): void
    {
        $now = $now ?? time();
        $playerCut = $now - $playerTtl;
        $signalCut = $now - $signalTtl;
        /* DELETE в SQLite открывает пишущую транзакцию даже при 0 строк, а
           cleanup вызывается на каждом опросе лобби. Поэтому сначала дешёвая
           проверка «есть ли что удалять», и только потом запись. */
        $probe = $db->prepare(
            'SELECT EXISTS(SELECT 1 FROM players WHERE seen_at < ?) AS p,
                    EXISTS(SELECT 1 FROM signals WHERE created_at < ?) AS s'
        );
        $probe->execute([$playerCut, $signalCut]);
        $found = $probe->fetch() ?: ['p' => 0, 's' => 0];

        if (!empty($found['p'])) {
            $db->prepare('DELETE FROM players WHERE seen_at < ?')->execute([$playerCut]);
        }
        if ((int) $db->query('SELECT COUNT(*) FROM rooms WHERE id NOT IN (SELECT DISTINCT room_id FROM players)')->fetchColumn() > 0) {
            $db->exec('DELETE FROM rooms WHERE id NOT IN (SELECT DISTINCT room_id FROM players)');
        }
        if (!empty($found['s'])) {
            $db->prepare('DELETE FROM signals WHERE created_at < ?')->execute([$signalCut]);
        }
    }
}
