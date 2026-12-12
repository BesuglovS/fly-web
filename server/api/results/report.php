<?php
declare(strict_types=1);

/**
 * POST /api/results/report.php
 *
 * Итоги сетевой гонки с сайта. Отправляет только хост комнаты; сервер
 * проверяет комнату, состав на старте и сам пересчитывает места.
 * Для рейтинговой комнаты (params.rated, включает только админ) обновляет Elo;
 * для тренировочной сохраняет только историю.
 *
 * Турнир на сайте (params.tournament): тело содержит {tournamentRound}; сервер
 * проверяет номер заезда, пишет событие source:'comp' / format:'points',
 * начисляет очки по местам и обновляет params.tournamentState. Турниры
 * тренировочные (rated=0), поэтому Elo не меняют.
 */

require_once __DIR__ . '/../../lib/http.php';
require_once __DIR__ . '/../../lib/Db.php';
require_once __DIR__ . '/../../lib/rating.php';
require_once __DIR__ . '/../../lib/results.php';

flyMethod();
$user = flyRequireUser();
$body = flyBody();
$userId = (int) $user['id'];
$db = FlyDb::getInstance();
$now = time();

flyRateLimit($db, $userId);

$roomId = (int) ($body['room_id'] ?? 0);
if ($roomId <= 0) {
    flyFail('room_id required', 400);
}
$stmt = $db->prepare('SELECT * FROM rooms WHERE id = ?');
$stmt->execute([$roomId]);
$room = $stmt->fetch();
if (!$room) {
    flyFail('Комната не найдена', 404);
}
if ((int) $room['host_user_id'] !== $userId) {
    flyFail('Отчёт может отправить только хост комнаты', 403);
}
if (!(int) $room['started']) {
    flyFail('Гонка ещё не начиналась', 409);
}

$params = json_decode((string) $room['params'], true);
if (!is_array($params)) {
    $params = [];
}
$rated = !empty($params['rated']) ? 1 : 0;
$tournament = is_array($params['tournament'] ?? null) ? $params['tournament'] : null;
$isTournament = $tournament !== null;
$tournamentRound = 0;
$tournamentStateBefore = is_array($params['tournamentState'] ?? null) ? $params['tournamentState'] : null;
$track = flySanitizeRace((string) ($body['track'] ?? ''));
if ($track === '') {
    $track = flySanitizeRace((string) ($params['race'] ?? ''));
}
if ($track === '') {
    flyFail('Трасса не определена', 400);
}
if ($isTournament) {
    $tournamentRound = (int) ($body['tournamentRound'] ?? 0);
    $maxRounds = max(1, (int) ($tournament['rounds'] ?? 1));
    if ($tournamentRound < 1 || $tournamentRound > $maxRounds) {
        flyFail('Некорректный номер заезда', 400);
    }
    $curRound = (int) ($tournamentStateBefore['round'] ?? 0);
    $curPhase = (string) ($tournamentStateBefore['phase'] ?? 'prep');
    $already = is_array($tournamentStateBefore)
        && isset($tournamentStateBefore['heats'][(string) $tournamentRound]);
    if (!$already && $tournamentRound > $curRound + 1) {
        flyFail('Этот заезд ещё не начат', 409);
    }
    if (!$already && $curPhase === 'finished') {
        flyFail('Турнир уже завершён', 409);
    }
    $raceKey = 'h' . $tournamentRound;
    $recordKey = 'comp:' . $roomId . ':' . (string) ($tournament['id'] ?? '') . ':' . $raceKey;
    $rated = 0;
} else {
    $raceKey = preg_replace('/[^A-Za-z0-9:_\-.]/', '', (string) ($body['race_key'] ?? '')) ?? '';
    $raceKey = mb_substr($raceKey, 0, 80);
    if ($raceKey === '') {
        flyFail('race_key required', 400);
    }
    $recordKey = 'net:' . $roomId . ':' . $raceKey;
}

$rowsRaw = $body['rows'] ?? null;
if (!is_array($rowsRaw) || count($rowsRaw) < 2 || count($rowsRaw) > FLY_MAX_PLAYERS) {
    flyFail('Нужно 2–' . FLY_MAX_PLAYERS . ' результата', 400);
}

$roster = [];
if (isset($params['roster']) && is_array($params['roster'])) {
    foreach ($params['roster'] as $p) {
        if (!is_array($p)) {
            continue;
        }
        $uid = (int) ($p['user_id'] ?? $p['id'] ?? 0);
        if ($uid > 0) {
            $roster[$uid] = [
                'name' => mb_substr(trim((string) ($p['name'] ?? '')), 0, FLY_NAME_MAX),
                'class_name' => mb_substr(trim((string) ($p['class_name'] ?? $p['className'] ?? '')), 0, 60),
                'slot' => (int) ($p['slot'] ?? -1),
                'role' => (string) ($p['role'] ?? 'racer'),
            ];
        }
    }
}
if (!$roster) {
    $ps = $db->prepare('SELECT user_id, name, slot FROM players WHERE room_id = ?');
    $ps->execute([$roomId]);
    foreach ($ps->fetchAll() as $p) {
        $spectateRoom = !empty($params['pair']) || !empty($params['director']);
        $roster[(int) $p['user_id']] = [
            'name' => mb_substr(trim((string) $p['name']), 0, FLY_NAME_MAX),
            'class_name' => '',
            'slot' => (int) $p['slot'],
            'role' => ($spectateRoom && (int) $p['user_id'] === (int) $room['host_user_id'])
                ? 'spectator' : 'racer',
        ];
    }
}

$rows = [];
$seen = [];
foreach ($rowsRaw as $raw) {
    if (!is_array($raw)) {
        continue;
    }
    $uid = (int) ($raw['user_id'] ?? 0);
    if ($uid <= 0 || isset($seen[$uid]) || !isset($roster[$uid])) {
        continue;
    }
    if (($roster[$uid]['role'] ?? 'racer') === 'spectator') {
        continue;
    }
    $seen[$uid] = true;
    $done = !empty($raw['done']);
    $failed = !empty($raw['failed']) || !$done;
    $fin = flyResultsFloat($raw['fin'] ?? null, null);
    if ($done && $fin === null) {
        $fin = max(0.0, (float) ($raw['time'] ?? 0));
    }
    if (!$done) {
        $fin = null;
    }
    $rawClass = trim((string) ($raw['class_name'] ?? ''));
    $rosterClass = trim((string) ($roster[$uid]['class_name'] ?? ''));
    $rows[] = [
        'user_id' => $uid,
        'name' => $roster[$uid]['name'] ?: ('Участник ' . $uid),
        'class_name' => mb_substr($rawClass !== '' ? $rawClass : $rosterClass, 0, 60),
        'place' => 0,
        'fin' => $fin,
        'time' => max(0.0, (float) ($raw['time'] ?? 0)),
        'prog' => flyResultsInt($raw['prog'] ?? 0, 0, 1000, 0),
        'done' => $done ? 1 : 0,
        'failed' => $failed ? 1 : 0,
        'points' => 0,
    ];
}
if (count($rows) < 2) {
    flyFail('Нужно минимум два участника комнаты', 400);
}

usort($rows, function (array $a, array $b): int {
    if ($a['done'] !== $b['done']) {
        return $a['done'] ? -1 : 1;
    }
    if ($a['done']) {
        return ((float) $a['fin']) <=> ((float) $b['fin']);
    }
    if ($a['failed'] !== $b['failed']) {
        return $a['failed'] ? 1 : -1;
    }
    return $b['prog'] <=> $a['prog'];
});
$place = 1;
$pointsTable = FLY_TOURNAMENT_POINTS;
foreach ($rows as &$row) {
    $row['place'] = $place++;
    if ($isTournament) {
        $row['points'] = $row['done']
            ? (int) ($pointsTable[(int) $row['place'] - 1] ?? 0)
            : 0;
    }
}
unset($row);

/* Класс участника: из отчёта, из ростера турнира либо из auth-web.
   Это нужно фильтру «класс» на доске рекордов. */
$needClass = [];
foreach ($rows as $row) {
    if ((string) $row['class_name'] === '') {
        $needClass[] = (int) $row['user_id'];
    }
}
if ($needClass) {
    $resolvedClasses = flyResultsClassNames($needClass);
    foreach ($rows as &$row) {
        if ((string) $row['class_name'] === '' && isset($resolvedClasses[(int) $row['user_id']])) {
            $row['class_name'] = $resolvedClasses[(int) $row['user_id']];
        }
    }
    unset($row);
}
$eventClasses = [];
foreach ($rows as $row) {
    if ((string) $row['class_name'] !== '') {
        $eventClasses[(string) $row['class_name']] = true;
    }
}
$eventClass = count($eventClasses) === 1 ? (string) array_key_first($eventClasses) : '';

$event = [
    'key' => $recordKey,
    'source' => $isTournament ? 'comp' : 'net',
    'room_id' => $roomId,
    'comp_id' => $isTournament ? (string) ($tournament['id'] ?? '') : '',
    'title' => $isTournament
        ? mb_substr((trim((string) $room['title']) ?: 'Турнир') . ' · Заезд ' . $tournamentRound, 0, 80)
        : (mb_substr(trim((string) $room['title']), 0, 80) ?: 'Сетевая гонка'),
    'class_id' => '',
    'class_name' => $eventClass,
    'track' => $track,
    'mode' => ((string) ($params['mode'] ?? 'angle')) === 'acro' ? 'acro' : 'angle',
    'format' => $isTournament ? 'points' : 'race',
    'rated' => $rated,
    'heat_id' => 0,
    'round' => $isTournament ? $tournamentRound : 0,
    'label' => $isTournament
        ? mb_substr('Заезд ' . $tournamentRound . ' из ' . max(1, (int) ($tournament['rounds'] ?? 1)), 0, 40)
        : 'Сетевая гонка',
    'finished_at' => $now,
    'reason' => 'finish',
    'rows' => $rows,
];

$result = ['status' => 'duplicate', 'event_id' => 0];
$tournamentStateAfter = $tournamentStateBefore;
FlyDb::immediateTxn($db, function (PDO $db) use ($event, &$result, &$tournamentStateAfter, $isTournament, $roomId, $tournament, $tournamentRound, $track, $room, $now): void {
    $result = flyResultsInsertEvent($db, $event);
    if ($result['status'] === 'accepted') {
        if ($isTournament) {
            $tournamentStateAfter = flyTournamentApplyHeat($db, $roomId, $tournament, $tournamentRound, $track, $event['rows']);
            /* Финальный зачёт — отдельная запись в истории, чтобы итог турнира
               было видно и после закрытия комнаты. */
            if (($tournamentStateAfter['phase'] ?? '') === 'finished') {
                $finalRows = [];
                $place = 1;
                foreach ((array) ($tournamentStateAfter['standings'] ?? []) as $standing) {
                    $finalRows[] = [
                        'user_id' => (int) ($standing['user_id'] ?? 0),
                        'name' => (string) ($standing['name'] ?? 'Участник'),
                        'class_name' => '',
                        'place' => $place++,
                        'fin' => null,
                        'time' => 0.0,
                        'prog' => 0,
                        'done' => 1,
                        'failed' => 0,
                        'points' => (int) ($standing['points'] ?? 0),
                    ];
                }
                if (count($finalRows) >= 2) {
                    $finalEvent = [
                        'key' => 'comp:' . $roomId . ':' . (string) ($tournament['id'] ?? '') . ':final',
                        'source' => 'comp',
                        'room_id' => $roomId,
                        'comp_id' => (string) ($tournament['id'] ?? ''),
                        'title' => mb_substr((trim((string) $room['title']) ?: 'Турнир') . ' · Итог', 0, 80),
                        'class_id' => '',
                        'class_name' => '',
                        'track' => $track,
                        'mode' => (string) ($event['mode'] ?? 'angle'),
                        'format' => 'points',
                        'rated' => 0,
                        'heat_id' => 0,
                        'round' => 0,
                        'label' => 'Итог турнира',
                        'finished_at' => $now,
                        'reason' => 'finish',
                        'rows' => $finalRows,
                    ];
                    flyResultsInsertEvent($db, $finalEvent);
                }
            }
        }
        flyRatingRebuild($db);
    }
});

$response = [
    'ok' => true,
    'status' => $result['status'],
    'record_key' => $recordKey,
    'rated' => (bool) $rated,
    'track' => $track,
];
if ($isTournament) {
    $response['tournamentRound'] = $tournamentRound;
    $response['tournamentState'] = $tournamentStateAfter;
}
flyJson($response);

