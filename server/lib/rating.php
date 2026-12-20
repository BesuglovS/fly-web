<?php
declare(strict_types=1);

/**
 * Пересчёт рейтинга Elo по архиву race_events/race_rows.
 *
 * Старт 1200, K=24 (первые 5 рейтинговых гонок — 32). Изменение K
 * распределяется по соперникам, поэтому заезд на 6 человек не даёт
 * в 5 раз большего изменения, чем 1×1. Сход — поражение финишировавшим,
 * два схода — ничья. Тренировочные события рейтинг не меняют.
 */

const FLY_RATING_START = 1200.0;
const FLY_RATING_K = 24.0;
const FLY_RATING_PROV_K = 32.0;
const FLY_RATING_PROV_RACES = 5;
const FLY_RATING_MIN_PLAYERS = 2;

function flyRatingScore(array $a, array $b): float
{
    $af = !empty($a['failed']);
    $bf = !empty($b['failed']);
    if ($af && $bf) {
        return 0.5;
    }
    if ($af) {
        return 0.0;
    }
    if ($bf) {
        return 1.0;
    }
    $ap = (int) ($a['place'] ?? 0);
    $bp = (int) ($b['place'] ?? 0);
    if ($ap > 0 && $bp > 0) {
        return $ap < $bp ? 1.0 : ($ap > $bp ? 0.0 : 0.5);
    }
    return 0.5;
}

/**
 * Дельты Elo одного заезда по текущим рейтингам — общая математика для
 * полного пересчёта и инкрементального обновления (чтобы формулы не
 * разъезжались). Сходы считаются как поражение, двое сходов — ничья.
 *
 * @param array $rows     строки заезда (user_id, place, failed, …)
 * @param array $ratingOf uid => текущий рейтинг
 * @param array $racesOf  uid => число рейтинговых гонок (для provisional K)
 * @return array<int,array{row:array,uid:int,before:float,delta:float}>
 */
function flyRatingEventDeltas(array $rows, array $ratingOf, array $racesOf): array
{
    $entries = [];
    foreach ($rows as $row) {
        $uid = (int) ($row['user_id'] ?? 0);
        if ($uid <= 0) {
            continue;
        }
        if (!isset($ratingOf[$uid])) {
            $ratingOf[$uid] = FLY_RATING_START;
            $racesOf[$uid] = 0;
        }
        $entries[] = [
            'row' => $row,
            'uid' => $uid,
            'delta' => 0.0,
            'before' => (float) $ratingOf[$uid],
        ];
    }
    $n = count($entries);
    if ($n < FLY_RATING_MIN_PLAYERS) {
        return [];
    }
    for ($i = 0; $i < $n; $i++) {
        for ($j = $i + 1; $j < $n; $j++) {
            $a = $entries[$i];
            $b = $entries[$j];
            $ra = (float) $ratingOf[$a['uid']];
            $rb = (float) $ratingOf[$b['uid']];
            $expectedA = 1.0 / (1.0 + pow(10.0, ($rb - $ra) / 400.0));
            $scoreA = flyRatingScore($a['row'], $b['row']);
            $kA = ((int) ($racesOf[$a['uid']] ?? 0) < FLY_RATING_PROV_RACES) ? FLY_RATING_PROV_K : FLY_RATING_K;
            $kB = ((int) ($racesOf[$b['uid']] ?? 0) < FLY_RATING_PROV_RACES) ? FLY_RATING_PROV_K : FLY_RATING_K;
            $entries[$i]['delta'] += ($kA / ($n - 1)) * ($scoreA - $expectedA);
            $entries[$j]['delta'] += ($kB / ($n - 1)) * ($expectedA - $scoreA);
        }
    }
    return $entries;
}

/** Полный пересчёт рейтинга. Вызывать внутри транзакции. */
function flyRatingRebuild(PDO $db): void
{
    $db->exec('DELETE FROM ratings');
    $db->exec('UPDATE race_rows SET rating_before = 0, rating_after = 0, rating_delta = 0');

    $events = $db->query(
        'SELECT id, finished_at FROM race_events WHERE rated = 1 ORDER BY finished_at ASC, id ASC'
    )->fetchAll();

    $state = [];
    $rowStmt = $db->prepare(
        'SELECT id, user_id, name, class_name, place, fin, time, prog, done, failed
         FROM race_rows WHERE event_id = ? AND user_id > 0 ORDER BY place ASC, id ASC'
    );
    $updRow = $db->prepare(
        'UPDATE race_rows SET rating_before = ?, rating_after = ?, rating_delta = ? WHERE id = ?'
    );

    foreach ($events as $event) {
        $rowStmt->execute([(int) $event['id']]);
        $rows = $rowStmt->fetchAll();
        if (count($rows) < FLY_RATING_MIN_PLAYERS) {
            continue;
        }
        /* Рейтинговый заезд без единого финиша (все DNS/DNF) — не результат
           (RAT-01): не меняем Elo и статистику, в т.ч. для старых событий. */
        $hasFinisher = false;
        foreach ($rows as $r) {
            if (empty($r['failed'])) {
                $hasFinisher = true;
                break;
            }
        }
        if (!$hasFinisher) {
            continue;
        }

        $ratingOf = [];
        $racesOf = [];
        foreach ($rows as $row) {
            $uid = (int) $row['user_id'];
            if ($uid <= 0) {
                continue;
            }
            if (!isset($state[$uid])) {
                $state[$uid] = [
                    'user_id' => $uid,
                    'name' => (string) $row['name'],
                    'class_name' => (string) $row['class_name'],
                    'rating' => FLY_RATING_START,
                    'races' => 0,
                    'wins' => 0,
                    'podiums' => 0,
                    'place_sum' => 0,
                    'finishes' => 0,
                    'last_event_at' => 0,
                ];
            }
            if ((string) $row['name'] !== '') {
                $state[$uid]['name'] = (string) $row['name'];
            }
            if ((string) $row['class_name'] !== '') {
                $state[$uid]['class_name'] = (string) $row['class_name'];
            }
            $ratingOf[$uid] = (float) $state[$uid]['rating'];
            $racesOf[$uid] = (int) $state[$uid]['races'];
        }
        /* Математику делим с инкрементальным обновлением — одна формула. */
        $entries = flyRatingEventDeltas($rows, $ratingOf, $racesOf);
        if (count($entries) < FLY_RATING_MIN_PLAYERS) {
            continue;
        }

        foreach ($entries as $entry) {
            $uid = $entry['uid'];
            $state[$uid]['rating'] = round($state[$uid]['rating'] + $entry['delta'], 1);
            $state[$uid]['races'] += 1;
            $place = (int) $entry['row']['place'];
            if (empty($entry['row']['failed']) && $place > 0) {
                $state[$uid]['place_sum'] += $place;
                $state[$uid]['finishes'] += 1;
                if ($place === 1) {
                    $state[$uid]['wins'] += 1;
                }
                if ($place <= 3) {
                    $state[$uid]['podiums'] += 1;
                }
            }
            $state[$uid]['last_event_at'] = max(
                (int) $state[$uid]['last_event_at'],
                (int) $event['finished_at']
            );
            $updRow->execute([
                round($entry['before'], 2),
                round($state[$uid]['rating'], 2),
                round($entry['delta'], 2),
                (int) $entry['row']['id'],
            ]);
        }
    }

    $now = time();
    $ins = $db->prepare(
        'INSERT INTO ratings (user_id, name, class_name, rating, races, wins, podiums,
            place_sum, finishes, last_event_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
            name = excluded.name,
            class_name = excluded.class_name,
            rating = excluded.rating,
            races = excluded.races,
            wins = excluded.wins,
            podiums = excluded.podiums,
            place_sum = excluded.place_sum,
            finishes = excluded.finishes,
            last_event_at = excluded.last_event_at,
            updated_at = excluded.updated_at'
    );
    foreach ($state as $rec) {
        $ins->execute([
            (int) $rec['user_id'],
            (string) $rec['name'],
            (string) $rec['class_name'],
            round((float) $rec['rating'], 1),
            (int) $rec['races'],
            (int) $rec['wins'],
            (int) $rec['podiums'],
            (int) $rec['place_sum'],
            (int) $rec['finishes'],
            (int) $rec['last_event_at'],
            $now,
        ]);
    }
}

/**
 * Инкрементально учесть ОДИН рейтинговый заезд.
 *
 * Полный пересчёт на каждый заезд — O(всех событий × участники²) и перезапись
 * всей таблицы race_rows: архив за сезон заметно тормозил каждый отчёт.
 * Здесь считаются только новые дельты; формулы общие с flyRatingRebuild.
 * Вызывать внутри транзакции и только для события, которого ещё нет в ratings.
 */
function flyRatingApplyEvent(PDO $db, int $eventId): bool
{
    $ev = $db->prepare('SELECT id, finished_at FROM race_events WHERE id = ? AND rated = 1');
    $ev->execute([$eventId]);
    $event = $ev->fetch();
    if (!$event) {
        return false;
    }
    $rowStmt = $db->prepare(
        'SELECT id, user_id, name, class_name, place, failed
           FROM race_rows WHERE event_id = ? AND user_id > 0 ORDER BY place ASC, id ASC'
    );
    $rowStmt->execute([$eventId]);
    $rows = $rowStmt->fetchAll();
    if (count($rows) < FLY_RATING_MIN_PLAYERS) {
        return false;
    }
    /* Без единого финиша заезд не рейтинговый (RAT-01). */
    $hasFinisher = false;
    foreach ($rows as $r) {
        if (empty($r['failed'])) {
            $hasFinisher = true;
            break;
        }
    }
    if (!$hasFinisher) {
        return false;
    }

    $sel = $db->prepare(
        'SELECT name, class_name, rating, races, wins, podiums, place_sum, finishes, last_event_at
           FROM ratings WHERE user_id = ?'
    );
    $rec = [];
    $ratingOf = [];
    $racesOf = [];
    foreach ($rows as $row) {
        $uid = (int) $row['user_id'];
        if ($uid <= 0 || isset($rec[$uid])) {
            continue;
        }
        $sel->execute([$uid]);
        $cur = $sel->fetch();
        $rec[$uid] = $cur ?: [
            'name' => '',
            'class_name' => '',
            'rating' => FLY_RATING_START,
            'races' => 0,
            'wins' => 0,
            'podiums' => 0,
            'place_sum' => 0,
            'finishes' => 0,
            'last_event_at' => 0,
        ];
        if ((string) $row['name'] !== '') {
            $rec[$uid]['name'] = (string) $row['name'];
        }
        if ((string) $row['class_name'] !== '') {
            $rec[$uid]['class_name'] = (string) $row['class_name'];
        }
        $ratingOf[$uid] = (float) $rec[$uid]['rating'];
        $racesOf[$uid] = (int) $rec[$uid]['races'];
    }

    $entries = flyRatingEventDeltas($rows, $ratingOf, $racesOf);
    if (count($entries) < FLY_RATING_MIN_PLAYERS) {
        return false;
    }

    $updRow = $db->prepare(
        'UPDATE race_rows SET rating_before = ?, rating_after = ?, rating_delta = ? WHERE id = ?'
    );
    $finishedAt = (int) $event['finished_at'];
    foreach ($entries as $entry) {
        $uid = $entry['uid'];
        $before = (float) $entry['before'];
        $after = round($before + $entry['delta'], 1);
        $r = $rec[$uid];
        $r['rating'] = $after;
        $r['races'] = (int) $r['races'] + 1;
        $place = (int) $entry['row']['place'];
        if (empty($entry['row']['failed']) && $place > 0) {
            $r['place_sum'] = (int) $r['place_sum'] + $place;
            $r['finishes'] = (int) $r['finishes'] + 1;
            if ($place === 1) {
                $r['wins'] = (int) $r['wins'] + 1;
            }
            if ($place <= 3) {
                $r['podiums'] = (int) $r['podiums'] + 1;
            }
        }
        $r['last_event_at'] = max((int) $r['last_event_at'], $finishedAt);
        $rec[$uid] = $r;
        $updRow->execute([
            round($before, 2),
            round($after, 2),
            round($entry['delta'], 2),
            (int) $entry['row']['id'],
        ]);
    }

    $now = time();
    $ins = $db->prepare(
        'INSERT INTO ratings (user_id, name, class_name, rating, races, wins, podiums,
            place_sum, finishes, last_event_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
            name = excluded.name,
            class_name = excluded.class_name,
            rating = excluded.rating,
            races = excluded.races,
            wins = excluded.wins,
            podiums = excluded.podiums,
            place_sum = excluded.place_sum,
            finishes = excluded.finishes,
            last_event_at = excluded.last_event_at,
            updated_at = excluded.updated_at'
    );
    foreach ($rec as $uid => $r) {
        $ins->execute([
            (int) $uid,
            (string) $r['name'],
            (string) $r['class_name'],
            round((float) $r['rating'], 1),
            (int) $r['races'],
            (int) $r['wins'],
            (int) $r['podiums'],
            (int) $r['place_sum'],
            (int) $r['finishes'],
            (int) $r['last_event_at'],
            $now,
        ]);
    }
    return true;
}

/**
 * Учесть пачку только что принятых событий. Нормальный случай — события
 * приходят по порядку, и хватает инкрементального обновления. Если среди них
 * есть событие старше уже учтённых (архив релея догнал после офлайна), порядок
 * Elo был бы другим — тогда честно пересчитываем всё.
 *
 * @param array $eventIds id принятых событий (дубликаты отфильтрованы)
 */
function flyRatingApplyNewEvents(PDO $db, array $eventIds): void
{
    $ids = [];
    foreach ($eventIds as $id) {
        $id = (int) $id;
        if ($id > 0) {
            $ids[$id] = true;
        }
    }
    if (!$ids) {
        return;
    }
    $ids = array_keys($ids);
    $in = implode(',', array_map('intval', $ids));

    $stmt = $db->prepare(
        "SELECT id, finished_at FROM race_events
          WHERE rated = 1 AND id IN ($in) ORDER BY finished_at ASC, id ASC"
    );
    $stmt->execute();
    $events = $stmt->fetchAll();
    if (!$events) {
        return;
    }

    $maxStmt = $db->prepare(
        "SELECT finished_at, id FROM race_events
          WHERE rated = 1 AND id NOT IN ($in)
          ORDER BY finished_at DESC, id DESC LIMIT 1"
    );
    $maxStmt->execute();
    $max = $maxStmt->fetch();
    if ($max) {
        $mxTs = (int) $max['finished_at'];
        $mxId = (int) $max['id'];
        foreach ($events as $ev) {
            $ts = (int) $ev['finished_at'];
            $id = (int) $ev['id'];
            if ($ts < $mxTs || ($ts === $mxTs && $id < $mxId)) {
                flyRatingRebuild($db);
                return;
            }
        }
    }

    foreach ($events as $ev) {
        flyRatingApplyEvent($db, (int) $ev['id']);
    }
}

function flyRatingLeaderboard(PDO $db, int $limit = 50): array
{
    $limit = max(1, min(200, $limit));
    $stmt = $db->prepare(
        'SELECT user_id, name, class_name, rating, races, wins, podiums,
                place_sum, finishes, last_event_at
         FROM ratings ORDER BY rating DESC, races DESC, wins DESC, name ASC LIMIT ?'
    );
    $stmt->bindValue(1, $limit, PDO::PARAM_INT);
    $stmt->execute();
    $out = [];
    $rank = 0;
    foreach ($stmt->fetchAll() as $row) {
        $rank++;
        $races = (int) $row['races'];
        $finishes = (int) $row['finishes'];
        $out[] = [
            'rank' => $rank,
            'user_id' => (int) $row['user_id'],
            'name' => (string) $row['name'],
            'class_name' => (string) $row['class_name'],
            'rating' => (int) round((float) $row['rating']),
            'races' => $races,
            'wins' => (int) $row['wins'],
            'podiums' => (int) $row['podiums'],
            /* Среднее место — по доехавшим; сходы не должны его улучшать. */
            'avg_place' => $finishes
                ? round(((int) $row['place_sum']) / $finishes, 1)
                : ($races ? round(((int) $row['place_sum']) / $races, 1) : 0),
            'provisional' => $races < FLY_RATING_PROV_RACES,
            'last_event_at' => (int) $row['last_event_at'],
        ];
    }
    return $out;
}

function flyRatingForUser(PDO $db, int $userId): ?array
{
    $stmt = $db->prepare(
        'SELECT user_id, name, class_name, rating, races, wins, podiums, place_sum, finishes, last_event_at
         FROM ratings WHERE user_id = ?'
    );
    $stmt->execute([$userId]);
    $row = $stmt->fetch();
    if (!$row) {
        return null;
    }
    $races = (int) $row['races'];
    $finishes = (int) $row['finishes'];
    return [
        'user_id' => (int) $row['user_id'],
        'name' => (string) $row['name'],
        'class_name' => (string) $row['class_name'],
        'rating' => (int) round((float) $row['rating']),
        'races' => $races,
        'wins' => (int) $row['wins'],
        'podiums' => (int) $row['podiums'],
        'avg_place' => $finishes
            ? round(((int) $row['place_sum']) / $finishes, 1)
            : ($races ? round(((int) $row['place_sum']) / $races, 1) : 0),
        'provisional' => $races < FLY_RATING_PROV_RACES,
        'last_event_at' => (int) $row['last_event_at'],
    ];
}
