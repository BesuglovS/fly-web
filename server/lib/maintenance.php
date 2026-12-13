<?php
declare(strict_types=1);

/**
 * Обслуживание архива результатов: удаление событий/рекордов старше даты
 * смены физики и пересчёт рейтинга.
 *
 * Вынесено из фронт-контроллера /api/results/purge.php, чтобы:
 *   • удаление, пересчёт Elo и новая нижняя граница ingest были ОДНОЙ
 *     транзакцией (BE-02: раньше граница писалась в файл после COMMIT, и
 *     ingest успевал вернуть удалённые события либо граница терялась при
 *     ошибке ФС);
 *   • логику можно было прогнать в tools/test-maintenance.php без HTTP.
 */

require_once __DIR__ . '/http.php';
require_once __DIR__ . '/Db.php';
require_once __DIR__ . '/rating.php';
require_once __DIR__ . '/results.php';

/**
 * @return array{ok:bool,dry_run:bool,before:int,before_iso:string,min_finished_at:int,
 *               events:int,rows:int,solo:int,range:array{first_at:?int,last_at:?int},
 *               by_day:array<string,int>,deleted_events?:int,deleted_rows?:int,
 *               deleted_solo?:int,remaining_events?:int,remaining_rows?:int,
 *               remaining_solo?:int,ratings?:int}
 */
function flyResultsPurgeArchive(PDO $db, int $before, bool $dryRun): array
{
    if ($before <= 0) {
        throw new InvalidArgumentException('before required');
    }

    $count = static function (PDO $db, string $sql, int $ts): int {
        $stmt = $db->prepare($sql);
        $stmt->execute([$ts]);
        return (int) $stmt->fetchColumn();
    };

    $events = $count($db, 'SELECT COUNT(*) FROM race_events WHERE finished_at < ?', $before);
    $rows = $count(
        $db,
        'SELECT COUNT(*) FROM race_rows WHERE event_id IN
            (SELECT id FROM race_events WHERE finished_at < ?)',
        $before
    );
    $solo = $count($db, 'SELECT COUNT(*) FROM solo_records WHERE best_at < ?', $before);

    $rangeStmt = $db->prepare(
        'SELECT MIN(finished_at) AS first_at, MAX(finished_at) AS last_at
         FROM race_events WHERE finished_at < ?'
    );
    $rangeStmt->execute([$before]);
    $range = $rangeStmt->fetch() ?: ['first_at' => null, 'last_at' => null];

    $byDay = [];
    /* Разбивка по дням — по тому же часовому поясу, что фильтры from/to
       (PHP), и только по удаляемым событиям. */
    $dayStmt = $db->prepare(
        'SELECT finished_at FROM race_events WHERE finished_at < ? ORDER BY finished_at ASC'
    );
    $dayStmt->execute([$before]);
    foreach ($dayStmt->fetchAll() as $row) {
        $day = date('Y-m-d', (int) $row['finished_at']);
        $byDay[$day] = ($byDay[$day] ?? 0) + 1;
    }
    ksort($byDay);

    $result = [
        'ok' => true,
        'dry_run' => $dryRun,
        'before' => $before,
        'before_iso' => gmdate('c', $before),
        'min_finished_at' => flyResultsMinFinishedAt($db),
        'events' => $events,
        'rows' => $rows,
        'solo' => $solo,
        'range' => [
            'first_at' => $range['first_at'] !== null ? (int) $range['first_at'] : null,
            'last_at' => $range['last_at'] !== null ? (int) $range['last_at'] : null,
        ],
        'by_day' => $byDay,
    ];

    if ($dryRun) {
        return $result;
    }

    FlyDb::immediateTxn($db, function (PDO $db) use ($before, &$result): void {
        $delRows = $db->prepare(
            'DELETE FROM race_rows WHERE event_id IN
                (SELECT id FROM race_events WHERE finished_at < ?)'
        );
        $delRows->execute([$before]);
        $delEvents = $db->prepare('DELETE FROM race_events WHERE finished_at < ?');
        $delEvents->execute([$before]);
        $delSolo = $db->prepare('DELETE FROM solo_records WHERE best_at < ?');
        $delSolo->execute([$before]);
        flyRatingRebuild($db);
        /* Граница ingest — в той же транзакции, что и удаление: либо всё,
           либо ничего. Более низкая env/файловая граница её не откатит
           (читаем максимум). */
        flyResultsSetMinFinishedAt($db, $before);
        $result['deleted_events'] = $delEvents->rowCount();
        $result['deleted_rows'] = $delRows->rowCount();
        $result['deleted_solo'] = $delSolo->rowCount();
    });

    $result['remaining_events'] = (int) $db->query('SELECT COUNT(*) FROM race_events')->fetchColumn();
    $result['remaining_rows'] = (int) $db->query('SELECT COUNT(*) FROM race_rows')->fetchColumn();
    $result['remaining_solo'] = (int) $db->query('SELECT COUNT(*) FROM solo_records')->fetchColumn();
    $result['ratings'] = (int) $db->query('SELECT COUNT(*) FROM ratings')->fetchColumn();
    $result['min_finished_at'] = flyResultsMinFinishedAt($db);

    /* Legacy-файл пишем ПОСЛЕ коммита и только best-effort: источник истины —
       settings (обновлён атомарно выше). Ошибка ФС больше не делает purge
       «наполовину применённым» и не возвращает 500 (BE-02). */
    $minFile = FlyDb::dataDir() . DIRECTORY_SEPARATOR . 'results_min_ts';
    $tmpFile = $minFile . '.tmp';
    if ($result['min_finished_at'] > 0
        && @file_put_contents($tmpFile, (string) $result['min_finished_at']) !== false) {
        if (!@rename($tmpFile, $minFile)) {
            @unlink($tmpFile);
        }
    }

    return $result;
}

/**
 * Найти/удалить исторические дубли рейтинговых сетевых комнат.
 * До BE-01 одна комната могла записать несколько отчётов; оставляем самое
 * раннее событие (именно оно было первой завершённой гонкой), остальные
 * удаляем и один раз пересчитываем Elo. Операция идемпотентна; dry-run
 * возвращает только план и ничего не меняет.
 *
 * @return array{ok:bool,dry_run:bool,rooms:array<int,array{room_id:int,keep:int,delete:int[],finished_at:int}>,deleted_events:int,deleted_rows:int}
 */
function flyResultsDedupeRatedRooms(PDO $db, bool $dryRun): array
{
    $stmt = $db->query(
        "SELECT id, room_id, finished_at FROM race_events
         WHERE source = 'net' AND rated = 1 AND room_id > 0
         ORDER BY room_id ASC, finished_at ASC, id ASC"
    );
    $byRoom = [];
    foreach ($stmt->fetchAll() as $row) {
        $roomId = (int) $row['room_id'];
        $id = (int) $row['id'];
        if (!isset($byRoom[$roomId])) {
            $byRoom[$roomId] = [
                'room_id' => $roomId,
                'keep' => $id,
                'delete' => [],
                'finished_at' => (int) $row['finished_at'],
            ];
            continue;
        }
        $byRoom[$roomId]['delete'][] = $id;
    }
    $rooms = array_values(array_filter(
        $byRoom,
        static fn(array $r): bool => !empty($r['delete'])
    ));

    $result = [
        'ok' => true,
        'dry_run' => $dryRun,
        'rooms' => $rooms,
        'deleted_events' => 0,
        'deleted_rows' => 0,
    ];
    if ($dryRun || !$rooms) {
        return $result;
    }

    FlyDb::immediateTxn($db, static function (PDO $db) use ($rooms, &$result): void {
        $eventIds = [];
        foreach ($rooms as $room) {
            foreach ($room['delete'] as $id) {
                $eventIds[] = (int) $id;
            }
        }
        if (!$eventIds) {
            return;
        }
        $marks = implode(',', array_fill(0, count($eventIds), '?'));
        $delRows = $db->prepare("DELETE FROM race_rows WHERE event_id IN ({$marks})");
        $delRows->execute($eventIds);
        $delEvents = $db->prepare("DELETE FROM race_events WHERE id IN ({$marks})");
        $delEvents->execute($eventIds);
        flyRatingRebuild($db);
        $result['deleted_rows'] = $delRows->rowCount();
        $result['deleted_events'] = $delEvents->rowCount();
    });
    return $result;
}
