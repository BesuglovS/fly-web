/**
 * Чистые расчёты сетевого времени.
 *
 * Сервер присылает raceElapsed на момент ответа. Клиент продолжает его по
 * performance.now()/monotonic clock и никогда не использует Date.now(): часы
 * школьных ПК могут расходиться на минуты. Вынесено для Node-тестов.
 */

/**
 * @param {number} serverElapsed значение сервера в секундах
 * @param {number} receivedAt performance.now() в момент получения
 * @param {number} now performance.now() сейчас
 * @returns {number}
 */
export function elapsedFromServer(serverElapsed, receivedAt, now) {
  const base = Number(serverElapsed);
  const at = Number(receivedAt);
  const cur = Number(now);
  if (!Number.isFinite(base) || base < 0) return 0;
  if (!Number.isFinite(at) || !Number.isFinite(cur) || cur < at) return base;
  return base + (cur - at) / 1000;
}

/** Оставшееся время старта по абсолютному серверному дедлайну. */
export function countdownFromDeadline(deadline, now) {
  const d = Number(deadline);
  const n = Number(now);
  if (!Number.isFinite(d) || d <= 0 || !Number.isFinite(n)) return 0;
  return Math.max(0, (d - n) / 1000);
}

/**
 * Замер расхождения часов сервера и локального performance.now():
 * skew = serverEpochMs − performanceNow, rtt — время круга замера.
 *
 * Одностороннюю задержку делим пополам, поэтому точнее всего замер с
 * наименьшим RTT: он и сохраняется. Устаревший замер (старше maxAgeMs)
 * заменяется любым свежим — иначе после перезагрузки/сна часов ПК остался бы
 * сдвиг, который уже не соответствует действительности.
 *
 * @param {{skew:number, rtt:number, at:number}|null} prev
 * @param {number} sentAt performance.now() перед отправкой запроса
 * @param {number} receivedAt performance.now() при получении ответа
 * @param {number} serverTime Date.now() сервера на момент ответа
 * @param {number} [maxAgeMs]
 * @returns {{skew:number, rtt:number, at:number}|null}
 */
export function clockSkewSample(prev, sentAt, receivedAt, serverTime, maxAgeMs = 60000) {
  const s = Number(serverTime);
  const a = Number(sentAt);
  const b = Number(receivedAt);
  if (!Number.isFinite(s) || !Number.isFinite(a) || !Number.isFinite(b) || b < a) {
    return prev && Number.isFinite(Number(prev.skew)) ? prev : null;
  }
  const rtt = b - a;
  const sample = { skew: s + rtt / 2 - b, rtt, at: b };
  if (!prev || !Number.isFinite(Number(prev.skew)) || !Number.isFinite(Number(prev.at))) {
    return sample;
  }
  if (rtt <= Number(prev.rtt) || b - Number(prev.at) > Math.max(0, Number(maxAgeMs) || 0)) {
    return sample;
  }
  return prev;
}

/**
 * Локальный дедлайн (performance.now) для абсолютного серверного времени.
 * Не зависит от момента получения сообщения: задержка доставки уже учтена
 * сдвигом часов, поэтому у всех клиентов дедлайн один и тот же.
 *
 * @param {number} serverDeadlineMs время сервера (Date.now) в мс
 * @param {number} skewMs сдвиг из clockSkewSample
 * @returns {number} 0 — если данных недостаточно
 */
export function deadlineFromServer(serverDeadlineMs, skewMs) {
  const d = Number(serverDeadlineMs);
  const s = Number(skewMs);
  if (!Number.isFinite(d) || d <= 0 || !Number.isFinite(s)) return 0;
  const local = d - s;
  return Number.isFinite(local) ? local : 0;
}
