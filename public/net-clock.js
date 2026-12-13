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
