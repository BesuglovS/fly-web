<?php
declare(strict_types=1);

/**
 * Проверка доставки SDP без веб-сервера:
 *
 *   php tools/test-signals.php
 *
 * Временная БД (FLY_DATA_DIR). Проверяет at-least-once: сигнал не удаляется
 * при первом чтении, повторно выдаётся, если клиент не подтвердил (потерянный
 * HTTP-ответ), удаляется только по ack получателя и по TTL в cleanup.
 */

$tmp = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'fly-signals-' . bin2hex(random_bytes(4));
putenv('FLY_DATA_DIR=' . $tmp);

require_once __DIR__ . '/../server/lib/http.php';

$fail = static function (string $msg): void {
    fwrite(STDERR, "FAIL: {$msg}\n");
    exit(1);
};

$db = FlyDb::getInstance();
$now = time();

$db->exec("INSERT INTO rooms (title, map, params, host_user_id, started, max, created_at)
           VALUES ('Тест', 'meadow', '{}', 101, 0, 4, {$now})");
$roomId = (int) $db->lastInsertId();
$insPlayer = $db->prepare(
    'INSERT INTO players (user_id, name, room_id, joined_at, seen_at, slot) VALUES (?, ?, ?, ?, ?, ?)'
);
foreach ([101 => 0, 102 => 1, 103 => 2] as $uid => $slot) {
    $insPlayer->execute([$uid, 'U' . $uid, $roomId, $now, $now, $slot]);
}

$insSignal = $db->prepare(
    'INSERT INTO signals (room_id, from_user_id, to_user_id, sdp_type, sdp, created_at)
     VALUES (?, ?, ?, ?, ?, ?)'
);
$insert = static function (int $from, int $to, string $sdp, int $ts) use ($db, $insSignal, $roomId): int {
    $insSignal->execute([$roomId, $from, $to, 'offer', $sdp, $ts]);
    return (int) $db->lastInsertId();
};
$count = static function () use ($db): int {
    return (int) $db->query('SELECT COUNT(*) FROM signals')->fetchColumn();
};

/* 1. Первое чтение отдаёт сигнал, второе (сразу) — нет: он помечен доставленным. */
$id = $insert(101, 102, 'sdp-offer', $now);
$first = flySignalsFetch($db, $roomId, 102, $now);
if (count($first) !== 1 || (int) $first[0]['id'] !== $id) {
    $fail('первое чтение не отдало сигнал');
}
if (count(flySignalsFetch($db, $roomId, 102, $now + 1)) !== 0) {
    $fail('повторное чтение сразу после доставки не должно отдавать сигнал');
}

/* 2. Клиент не подтвердил (ответ потерялся) — через 5 с сигнал выдаётся снова. */
$again = flySignalsFetch($db, $roomId, 102, $now + 6);
if (count($again) !== 1 || (int) $again[0]['id'] !== $id) {
    $fail('неподтверждённый сигнал не выдаётся повторно');
}

/* 3. ack удаляет только свои и только подтверждённые. */
$other = $insert(101, 103, 'sdp-for-103', $now);
flySignalsAck($db, $roomId, 102, [$id]);
if ($count() !== 1) {
    $fail('ack должен удалить ровно один сигнал');
}
if (count(flySignalsFetch($db, $roomId, 103, $now + 6)) !== 1) {
    $fail('ack чужого получателя не должен затрагивать сигнал для другого');
}
flySignalsAck($db, $roomId, 103, [$other]);
if ($count() !== 0) {
    $fail('после ack сигналов остаться не должно');
}

/* 4. TTL в cleanup убирает недоставленные/неподтверждённые. */
$insSignal->execute([$roomId, 101, 102, 'answer', 'sdp-answer', $now - 500]);
if ($count() !== 1) {
    $fail('сигнал не вставился');
}
FlyDb::cleanup($db, $now, 20, 120);
if ($count() !== 0) {
    $fail('cleanup должен удалять сигналы старше TTL');
}

$insert = $count = null;
$insPlayer = $insSignal = null;
$db = null;
FlyDb::close();
foreach (['signaling.db', 'signaling.db-wal', 'signaling.db-shm'] as $f) {
    @unlink($tmp . DIRECTORY_SEPARATOR . $f);
}
@rmdir($tmp);

echo "OK: SDP доставляются с подтверждением (at-least-once), ack и TTL работают.\n";
