<?php
declare(strict_types=1);

/**
 * Обработка отчёта сетевой гонки/турнира (POST /api/results/report.php).
 *
 * Вынесено из фронт-контроллера ради авторитетных проверок в транзакции:
 * host/started/rated/hostAtStart/lastReportAt перечитываются внутри
 * BEGIN IMMEDIATE, отметка lastReportAt и «замок» рейтинговой комнаты
 * ставятся в той же транзакции, что и вставка события. Раньше проверки шли
 * до транзакции, и два параллельных отчёта с разными race_key считали одну
 * рейтинговую комнату дважды (BE-01).
 *
 * Функция возвращает готовый ответ API и бросает FlyHttpError (400/403/404/409/429),
 * который контроллер превращает в JSON после отката транзакции.
 */

require_once __DIR__ . '/http.php';
require_once __DIR__ . '/Db.php';
require_once __DIR__ . '/rating.php';
require_once __DIR__ . '/results.php';

/** Строка комнаты или FlyHttpError 404. */
function flyReportRoom(PDO $db, int $roomId): array
{
    $stmt = $db->prepare('SELECT * FROM rooms WHERE id = ?');
    $stmt->execute([$roomId]);
    $room = $stmt->fetch();
    if (!$room) {
        flyAbort('Комната не найдена', 404);
    }
    return $room;
}

/** @return array<string,mixed> params комнаты (JSON) */
function flyReportParams(array $room): array
{
    $params = json_decode((string) $room['params'], true);
    return is_array($params) ? $params : [];
}

/**
 * @param callable(array<int,int>):array<int,string>|null $classResolver
 *        резолвер классов (по умолчанию auth-web); тесты передают заглушку,
 *        чтобы не ходить в сеть.
 * @return array<string,mixed>
 */
function flyReportSubmit(PDO $db, int $userId, array $body, ?callable $classResolver = null): array
{
    $roomId = (int) ($body['room_id'] ?? 0);
    if ($roomId <= 0) {
        flyAbort('room_id required', 400);
    }
    $rowsRaw = $body['rows'] ?? null;
    if (!is_array($rowsRaw) || count($rowsRaw) < 1 || count($rowsRaw) > FLY_MAX_PLAYERS) {
        flyAbort('Нужен хотя бы один результат (до ' . FLY_MAX_PLAYERS . ')', 400);
    }

    /* Быстрые (неавторитетные) проверки доступа — чтобы не начинать
       транзакцию зря и не ходить в auth-web. Ниже всё перепроверяется
       внутри BEGIN IMMEDIATE. */
    $preRoom = flyReportRoom($db, $roomId);
    if ((int) $preRoom['host_user_id'] !== $userId) {
        flyAbort('Отчёт может отправить только хост комнаты', 403);
    }
    if (!(int) $preRoom['started']) {
        flyAbort('Гонка ещё не начиналась', 409);
    }
    $preParams = flyReportParams($preRoom);

    /* Классы участников резолвим ДО транзакции: auth-web — сетевой вызов,
       а держать блокировку записи SQLite на время HTTP нельзя. Ростера
       фиксируется на старте и не меняется, поэтому карта актуальна. */
    $classIds = [];
    foreach ($rowsRaw as $raw) {
        if (is_array($raw)) {
            $uid = (int) ($raw['user_id'] ?? 0);
            if ($uid > 0) {
                $classIds[$uid] = true;
            }
        }
    }
    foreach ((array) ($preParams['roster'] ?? []) as $p) {
        if (is_array($p)) {
            $uid = (int) ($p['user_id'] ?? $p['id'] ?? 0);
            if ($uid > 0) {
                $classIds[$uid] = true;
            }
        }
    }
    $classMap = [];
    if ($classIds) {
        $resolver = $classResolver ?? 'flyResultsClassNames';
        $resolved = $resolver(array_keys($classIds));
        if (is_array($resolved)) {
            foreach ($resolved as $uid => $name) {
                $classMap[(int) $uid] = (string) $name;
            }
        }
    }

    return FlyDb::immediateTxn($db, static function (PDO $db) use ($userId, $roomId, $body, $rowsRaw, $classMap): array {
        $now = time();
        /* ─── авторитетные проверки (повторно, уже под блокировкой) ─── */
        $room = flyReportRoom($db, $roomId);
        if ((int) $room['host_user_id'] !== $userId) {
            flyAbort('Отчёт может отправить только хост комнаты', 403);
        }
        if (!(int) $room['started']) {
            flyAbort('Гонка ещё не начиналась', 409);
        }
        $params = flyReportParams($room);
        $rated = !empty($params['rated']) ? 1 : 0;
        $tournament = is_array($params['tournament'] ?? null) ? $params['tournament'] : null;
        $isTournament = $tournament !== null;
        $hostAtStart = (int) ($params['hostAtStart'] ?? 0);
        if (!$isTournament && $hostAtStart > 0 && $hostAtStart !== $userId) {
            flyAbort('Отчёт может отправить только хост, начинавший гонку', 403);
        }
        $track = flySanitizeRace((string) ($params['race'] ?? ''));
        if ($track === '') {
            $track = flySanitizeRace((string) ($body['track'] ?? ''));
        }
        if ($track === '') {
            flyAbort('Трасса не определена', 400);
        }
        $lastReportAt = (int) ($params['lastReportAt'] ?? 0);

        $tournamentRound = 0;
        $tournamentStateBefore = null;
        if ($isTournament) {
            $tournamentRound = (int) ($body['tournamentRound'] ?? 0);
            $maxRounds = max(1, (int) ($tournament['rounds'] ?? 1));
            if ($tournamentRound < 1 || $tournamentRound > $maxRounds) {
                flyAbort('Некорректный номер заезда', 400);
            }
            $state = is_array($params['tournamentState'] ?? null)
                ? $params['tournamentState']
                : flyTournamentInitialState($tournament);
            $recordKey = 'comp:' . $roomId . ':' . (string) ($tournament['id'] ?? '') . ':h' . $tournamentRound;
            $rated = 0;
            if (isset($state['heats'][(string) $tournamentRound])) {
                /* Заезд уже учтён — повтор идемпотентен: ни очков, ни Elo. */
                return [
                    'ok' => true,
                    'status' => 'duplicate',
                    'record_key' => $recordKey,
                    'rated' => false,
                    'track' => $track,
                    'tournamentRound' => $tournamentRound,
                    'tournamentState' => $state,
                ];
            }
            /* Отчёт принимаем только для ТЕКУЩЕГО racing-заезда: иначе
               запоздавший отчёт прошлого раунда откатывал state активного
               второго заезда (BE-05). */
            $curRound = (int) ($state['round'] ?? 0);
            $curPhase = (string) ($state['phase'] ?? 'prep');
            if ($curPhase !== 'racing' || $curRound !== $tournamentRound) {
                flyAbort($curPhase === 'finished' ? 'Турнир уже завершён' : 'Этот заезд ещё не начат', 409);
            }
            $tournamentStateBefore = $state;
        } else {
            $raceKey = preg_replace('/[^A-Za-z0-9:_\-.]/', '', (string) ($body['race_key'] ?? '')) ?? '';
            $raceKey = mb_substr($raceKey, 0, 80);
            if ($raceKey === '') {
                flyAbort('race_key required', 400);
            }
            $recordKey = 'net:' . $roomId . ':' . $raceKey;
            if ($rated) {
                /* Рейтинговая комната засчитывается ровно один раз. Замок в
                   settings ставится в этой же транзакции (BE-01). */
                $ratedOnce = [
                    'ok' => true,
                    'status' => 'rated_once',
                    'record_key' => $recordKey,
                    'rated' => true,
                    'event_id' => 0,
                ];
                /* Решает только замок в settings: после заезда без единого
                   финиша (RAT-01: понижен до тренировки) замок снят, и
                   следующий нормальный заезд комнаты снова может стать
                   рейтинговым. */
                if (!flySettingsClaim($db, 'rated_net_room:' . $roomId)) {
                    return $ratedOnce;
                }
            } elseif ($lastReportAt > 0 && ($now - $lastReportAt) < 20) {
                flyAbort('Результат этой комнаты уже отправлен', 429);
            }
        }

        /* ─── ростер, зафиксированный на старте ─── */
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

        /* ─── строки отчёта ─── */
        $maxRaceTime = flyRaceMaxTime($track);
        $eventMode = ((string) ($params['mode'] ?? 'angle')) === 'acro' ? 'acro' : 'angle';
        $eventBuild = [
            'model' => flySanitizeDrone((string) ($params['model'] ?? $body['model'] ?? '')),
            'motor' => flySanitizeMotor((string) ($params['motor'] ?? $body['motor'] ?? '')),
            'prop' => flySanitizeProp((string) ($params['prop'] ?? $body['prop'] ?? '')),
            'battery' => flySanitizeBattery((string) ($params['battery'] ?? $body['battery'] ?? '')),
        ];
        $startedAtMs = (int) ($params['raceStartedAt'] ?? 0);
        if ($startedAtMs <= 0) {
            $startedAtMs = (int) ($params['startedAt'] ?? 0);
        }
        if ($isTournament && is_array($tournamentStateBefore)) {
            $roundStart = (int) ($tournamentStateBefore['startedAt'] ?? 0);
            if ($roundStart > 0) {
                $startedAtMs = $roundStart > 1000000000000 ? $roundStart : $roundStart * 1000;
            }
        }
        $serverElapsed = $startedAtMs > 1000000000000
            ? max(0.0, ($now * 1000 - $startedAtMs) / 1000) : 0.0;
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
            /* Инвариант: доехал ⇒ не сход, не доехал ⇒ сход (BE-06). */
            $failed = $done ? 0 : 1;
            $rowTime = flyResultsFloat($raw['time'] ?? null, 0.0) ?? 0.0;
            if ($rowTime < 0) {
                $rowTime = 0.0;
            }
            if ($rowTime > $maxRaceTime + 60) {
                $rowTime = $maxRaceTime + 60;
            }
            $fin = flyResultsFloat($raw['fin'] ?? null, null);
            if ($done) {
                if ($fin === null) {
                    $fin = $rowTime;
                }
                /* Время финиша проверяем по нормативам трассы: без этого host
                   присылал fin:-1 и забирал первое место в рейтинговой гонке. */
                if ($fin < flyRaceMinTime($track) || $fin > $maxRaceTime || $fin > $rowTime + 1.0) {
                    flyAbort('Некорректное время финиша', 400);
                }
                /* Клиент сообщает, на какой трассе и в каком режиме реально
                   завершил попытку: локальная подмена трассы больше не
                   позволяет записать результат под настройками комнаты. */
                $rowTrack = flySanitizeRace((string) ($raw['track'] ?? ''));
                $rowMode = ((string) ($raw['mode'] ?? '')) === 'acro' ? 'acro' : 'angle';
                if (($rowTrack !== '' && $rowTrack !== $track)
                    || (!empty($raw['mode']) && $rowMode !== $eventMode)) {
                    flyAbort('Результат относится к другой трассе или режиму', 400);
                }
                if ($startedAtMs > 1000000000000 && $fin > $serverElapsed + 2.0) {
                    flyAbort('Время финиша превышает серверное время заезда', 400);
                }
                $needGates = flyRaceGateCount($track);
                $prog = flyResultsInt($raw['prog'] ?? 0, 0, 1000, 0);
                if ($needGates > 0 && $prog < $needGates) {
                    flyAbort('Финиш без полного прохождения ворот', 400);
                }
            } else {
                $fin = null;
            }
            /* Класс — из ростера (auth-web/турнирный пакет), а не из тела
               запроса: иначе хост подписывал участников произвольными
               строками и ломал фильтр «класс» на доске рекордов. */
            $rowClass = trim((string) ($roster[$uid]['class_name'] ?? ''));
            if ($rowClass === '' && isset($classMap[$uid])) {
                $rowClass = $classMap[$uid];
            }
            $rowBuild = flyResultsBuildFields($raw);
            $rows[] = [
                'user_id' => $uid,
                'name' => $roster[$uid]['name'] ?: ('Участник ' . $uid),
                'class_name' => mb_substr($rowClass, 0, 60),
                'model' => $rowBuild['model'],
                'motor' => $rowBuild['motor'],
                'prop' => $rowBuild['prop'],
                'battery' => $rowBuild['battery'],
                'place' => 0,
                'fin' => $fin,
                'time' => $rowTime,
                'prog' => flyResultsInt($raw['prog'] ?? 0, 0, 1000, 0),
                'done' => $done ? 1 : 0,
                'failed' => $failed,
                'points' => 0,
            ];
        }
        if (!$rows) {
            flyAbort('Нужен хотя бы один результат участника комнаты', 400);
        }
        /* Все гонщики, зафиксированные на старте, должны попасть в отчёт:
           иначе хост мог не прислать сильного соперника, и место/Elo считались
           бы по неполному составу. Отсутствующих помечаем сходом (DNF). */
        $rows = flyResultsCompleteRoster($rows, $roster);
        if (count($rows) < 2) {
            flyAbort('Нужно минимум два участника комнаты', 400);
        }
        /* Рейтинговый заезд без единого финиша (все DNS/DNF) — не результат
           (RAT-01): понижаем до тренировки и отпускаем замок рейтинговой
           комнаты, чтобы следующий нормальный заезд мог стать рейтинговым. */
        if ($rated && !$isTournament && !array_filter(
            $rows,
            static fn(array $r): bool => empty($r['failed'])
        )) {
            $rated = 0;
            try {
                $db->prepare('DELETE FROM settings WHERE key = ?')
                    ->execute(['rated_net_room:' . $roomId]);
            } catch (Throwable $e) {
            }
        }
        /* Класс для DNF-строк, добавленных из ростера, — из карты auth-web. */
        foreach ($rows as &$row) {
            if ((string) $row['class_name'] === '' && isset($classMap[(int) $row['user_id']])) {
                $row['class_name'] = mb_substr($classMap[(int) $row['user_id']], 0, 60);
            }
        }
        unset($row);

        usort($rows, static function (array $a, array $b): int {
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

        $eventClasses = [];
        foreach ($rows as $row) {
            if ((string) $row['class_name'] !== '') {
                $eventClasses[(string) $row['class_name']] = true;
            }
        }
        $eventClass = count($eventClasses) === 1 ? (string) array_key_first($eventClasses) : '';
        $rowBuilds = [];
        foreach ($rows as $row) {
            $rb = flyResultsBuildFields($row);
            foreach ($rb as $field => $value) {
                if ($value !== '') {
                    $rowBuilds[$field][$value] = true;
                }
            }
        }
        $defaults = flyDefaultBuild();
        foreach (['model', 'motor', 'prop', 'battery'] as $field) {
            if ($eventBuild[$field] === '' && count($rowBuilds[$field] ?? []) === 1) {
                $eventBuild[$field] = (string) array_key_first($rowBuilds[$field]);
            }
            if ($eventBuild[$field] === '' && count($rowBuilds[$field] ?? []) === 0) {
                $eventBuild[$field] = $defaults[$field];
            }
            if ($eventBuild[$field] !== '') {
                foreach ($rows as &$row) {
                    if ((string) ($row[$field] ?? '') === '') {
                        $row[$field] = $eventBuild[$field];
                    }
                }
                unset($row);
            }
        }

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
            'model' => $eventBuild['model'],
            'motor' => $eventBuild['motor'],
            'prop' => $eventBuild['prop'],
            'battery' => $eventBuild['battery'],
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

        $result = flyResultsInsertEvent($db, $event);
        $tournamentStateAfter = $tournamentStateBefore;
        if ($result['status'] === 'accepted') {
            if ($isTournament) {
                $tournamentStateAfter = flyTournamentApplyHeat($db, $roomId, $tournament, $tournamentRound, $track, $event['rows']);
                /* Финальный зачёт — отдельная запись в истории, чтобы итог
                   турнира было видно и после закрытия комнаты. */
                if (($tournamentStateAfter['phase'] ?? '') === 'finished') {
                    $finalRows = [];
                    $finalPlace = 1;
                    foreach ((array) ($tournamentStateAfter['standings'] ?? []) as $standing) {
                        $finalRows[] = [
                            'user_id' => (int) ($standing['user_id'] ?? 0),
                            'name' => (string) ($standing['name'] ?? 'Участник'),
                            'class_name' => '',
                            'place' => $finalPlace++,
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
                            'model' => (string) ($event['model'] ?? ''),
                            'motor' => (string) ($event['motor'] ?? ''),
                            'prop' => (string) ($event['prop'] ?? ''),
                            'battery' => (string) ($event['battery'] ?? ''),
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
            } else {
                /* Отметка «заезд уже засчитан» — в той же транзакции, что и
                   вставка (раньше писалась после проверки до транзакции). */
                $params['lastReportAt'] = $now;
                $db->prepare('UPDATE rooms SET params = ? WHERE id = ?')
                    ->execute([json_encode($params), $roomId]);
            }
            /* Только принятое событие: повторный отчёт (duplicate) уже учтён. */
            flyRatingApplyNewEvents($db, [(int) $result['event_id']]);
        }

        $response = [
            'ok' => true,
            'status' => $result['status'],
            'record_key' => $recordKey,
            'rated' => (bool) $rated,
            'track' => $track,
            'model' => $eventBuild['model'],
            'motor' => $eventBuild['motor'],
            'prop' => $eventBuild['prop'],
            'battery' => $eventBuild['battery'],
        ];
        if ($isTournament) {
            $response['tournamentRound'] = $tournamentRound;
            $response['tournamentState'] = $tournamentStateAfter;
        }
        return $response;
    });
}
