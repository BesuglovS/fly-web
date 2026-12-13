<?php
declare(strict_types=1);

/**
 * POST /api/signal/rooms.php
 *
 * Список открытых сетевых игр (комнат) для выбора конкретной.
 * Ответ: { rooms:[{id,title,map,params,started,host_name,count,max,created_at}],
 *          max, maps }
 */

require_once __DIR__ . '/../lib/http.php';

flyMethod();
$user = flyRequireUser();
$db = FlyDb::getInstance();
$now = time();
$isAdmin = flyIsAdmin($user);

FlyDb::cleanup($db, $now);
flyRateLimit($db, (int) $user['id']);

$rooms = (function () use ($db): array {
    /* Хост мог «протухнуть» (игрок удалён cleanup'ом) — чиним только такие
       комнаты и в одной короткой транзакции. Раньше ВЕСЬ список комнат
       читался под BEGIN IMMEDIATE, и каждый опрос лобби блокировал запись
       (exchange/join) на всё время обхода. */
    $stale = $db->query(
        'SELECT r.id FROM rooms r
          WHERE NOT EXISTS (SELECT 1 FROM players p WHERE p.user_id = r.host_user_id)'
    )->fetchAll(PDO::FETCH_COLUMN);
    if ($stale) {
        FlyDb::immediateTxn($db, function (PDO $db) use ($stale): void {
            foreach ($stale as $rid) {
                flyEnsureHost($db, (int) $rid);
            }
        });
    }

    $stmt = $db->prepare(
        'SELECT r.id, r.title, r.map, r.params, r.host_user_id, r.started, r.max, r.created_at,
                (SELECT COUNT(*) FROM players p WHERE p.room_id = r.id) AS cnt
           FROM rooms r
          ORDER BY r.created_at DESC
          LIMIT 50'
    );
    $stmt->execute();
    $rows = $stmt->fetchAll();

    $nameStmt = $db->prepare('SELECT name FROM players WHERE user_id = ?');
    $out = [];
    foreach ($rows as $row) {
        $cnt = (int) $row['cnt'];
        if ($cnt <= 0) {
            continue;
        }
        $nameStmt->execute([(int) $row['host_user_id']]);
        $params = json_decode((string) $row['params'], true);
        if (is_array($params)) {
            /* В лобби — только настройки комнаты. Состав (ФИО, id auth-web,
               слоты) и зачёт турнира видны лишь внутри комнаты: roster пишется
               при старте ЛЮБОЙ комнаты, а не только турнирной. */
            unset($params['tournamentState'], $params['roster'], $params['hostAtStart'], $params['lastReportAt']);
        }
        $out[] = [
            'id' => (int) $row['id'],
            'title' => (string) $row['title'],
            'map' => (string) $row['map'],
            'params' => is_array($params) ? $params : ['mode' => 'angle'],
            'started' => (int) $row['started'] === 1,
            'host_name' => (string) ($nameStmt->fetchColumn() ?: ''),
            'count' => $cnt,
            'max' => (int) $row['max'],
            'created_at' => (int) $row['created_at'],
        ];
    }
    return $out;
})();

flyJson([
    'rooms' => $rooms,
    'max' => $isAdmin ? FLY_MAX_PLAYERS : FLY_PUBLIC_MAX,
    'maxOptions' => flyAllowedMaxOptions($isAdmin),
    'isAdmin' => $isAdmin,
    'maps' => FLY_MAPS,
    'races' => FLY_RACES,
]);
