<?php
declare(strict_types=1);

/**
 * POST /api/signal/exchange.php
 *
 * Один запрос = heartbeat присутствия + состав комнаты + обмен SDP.
 * Тело: { room_id, send?:[{to,type:'offer'|'answer',sdp}], control?:{...} }.
 * `control` применяется, только если вызывающий — хост комнаты:
 *   { map?, mode?, started?, title?, max?, race? }.
 * `race` — ID гоночной трассы (парная гонка): utt1/utt2/utt5/utt4/forest/city/village/quarry/port/alpine/metro/skyport/foundry/city17/ravenholm.
 * Ответ: { room, self, participants, signals, max, maps, races, isAdmin }.
 */

require_once __DIR__ . '/../lib/http.php';

flyMethod();
$user = flyRequireUser();
$body = flyBody();
$db = FlyDb::getInstance();
$now = time();

$userId = (int) $user['id'];
$name = flyName($user);
$isAdmin = flyIsAdmin($user);
$roomId = isset($body['room_id']) ? (int) $body['room_id'] : 0;
if ($roomId <= 0) {
    flyFail('room_id required', 400);
}

$stmt = $db->prepare('SELECT room_id FROM players WHERE user_id = ?');
$stmt->execute([$userId]);
if ((int) $stmt->fetchColumn() !== $roomId) {
    flyFail('Not in room', 403);
}

flyRateLimit($db, $userId);

$send = isset($body['send']) && is_array($body['send']) ? $body['send'] : [];
if (count($send) > FLY_MAX_PLAYERS) {
    $send = array_slice($send, 0, FLY_MAX_PLAYERS);
}
$control = isset($body['control']) && is_array($body['control']) ? $body['control'] : null;
$ack = isset($body['ack']) && is_array($body['ack']) ? array_slice($body['ack'], 0, 64) : [];

$signals = FlyDb::immediateTxn($db, function (PDO $db) use ($send, $roomId, $userId, $now, $control, $isAdmin, $ack): ?array {
    /* Членство проверяем ПЕРВЫМ действием уже внутри транзакции: между
       предварительной проверкой выше и записью участник мог перейти в другую
       комнату, и запись/ack в старой комнате были бы приняты (BE-08). */
    $member = $db->prepare('SELECT 1 FROM players WHERE user_id = ? AND room_id = ?');
    $member->execute([$userId, $roomId]);
    if (!$member->fetchColumn()) {
        return null;
    }

    // ─── управление игрой хостом ───
    if ($control !== null) {
        flyApplyControl($db, $roomId, $userId, $control, $now, $isAdmin);
    }

    // ─── подтверждение уже обработанных SDP ───
    if ($ack) {
        flySignalsAck($db, $roomId, $userId, $ack);
    }

    // ─── исходящие SDP ───
    foreach ($send as $item) {
        if (!is_array($item)) {
            continue;
        }
        $to = isset($item['to']) ? (int) $item['to'] : 0;
        $type = isset($item['type']) ? (string) $item['type'] : '';
        $sdp = isset($item['sdp']) ? (string) $item['sdp'] : '';

        if ($to <= 0 || $to === $userId) {
            continue;
        }
        if ($type !== 'offer' && $type !== 'answer') {
            continue;
        }
        if ($sdp === '' || strlen($sdp) > FLY_SDP_MAX_BYTES) {
            continue;
        }

        $chk = $db->prepare('SELECT 1 FROM players WHERE user_id = ? AND room_id = ?');
        $chk->execute([$to, $roomId]);
        if (!$chk->fetchColumn()) {
            continue;
        }

        $db->prepare('DELETE FROM signals WHERE room_id = ? AND from_user_id = ? AND to_user_id = ?')
            ->execute([$roomId, $userId, $to]);
        $db->prepare(
            'INSERT INTO signals (room_id, from_user_id, to_user_id, sdp_type, sdp, created_at)
             VALUES (?, ?, ?, ?, ?, ?)'
        )->execute([$roomId, $userId, $to, $type, $sdp, $now]);
    }

    $db->prepare('UPDATE players SET seen_at = ? WHERE user_id = ?')->execute([$now, $userId]);
    flyEnsureHost($db, $roomId);

    /* Сигналы не удаляем при чтении: клиент подтвердит их следующим запросом
       (ack), а потерянный ответ приведёт к повторной выдаче через 5 с. */
    $rows = flySignalsFetch($db, $roomId, $userId, $now);

    return array_map(static fn(array $r): array => [
        'id' => (int) $r['id'],
        'from_user_id' => (int) $r['from_user_id'],
        'type' => (string) $r['sdp_type'],
        'sdp' => (string) $r['sdp'],
    ], $rows);
});

if ($signals === null) {
    /* Вышли из комнаты, пока запрос был в пути: транзакция откачена. */
    flyFail('Not in room', 403);
}

/* Уборку делаем ПОСЛЕ обновления seen_at (оно внутри транзакции выше):
   иначе клиент, пропустивший опрос (фоновая вкладка, обрыв Wi-Fi), удалялся
   бы тем же запросом, которым пришёл провериться, и получал 403. */
FlyDb::cleanup($db, $now);

$snapshot = flySnapshot($db, $roomId, $userId, $name, $isAdmin);
$snapshot['signals'] = $signals;
flyJson($snapshot);
