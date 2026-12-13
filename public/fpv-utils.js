/**
 * Чистые расчёты FPV-оверлея. Вынесены из app.js, чтобы проверять их в Node
 * без WebGL/браузера (см. tools/test-client-logic.mjs).
 */

/**
 * Отметки компас-ленты в диапазоне ±60° вокруг текущего курса.
 * Возвращает целые мировые отметки (0, 5, ..., 355), чтобы подписи 0/30/60
 * не зависели от дробного курса.
 *
 * @param {number} heading градусы, нормализуются в [0, 360)
 * @returns {{tick:number,deg:number,offset:number,major:boolean}[]}
 */
export function compassTicks(heading) {
  const hd = ((Number(heading) || 0) % 360 + 360) % 360;
  const from = Math.floor((hd - 60) / 5) * 5;
  const to = Math.ceil((hd + 60) / 5) * 5;
  const ticks = [];
  for (let tick = from; tick <= to; tick += 5) {
    const deg = ((tick % 360) + 360) % 360;
    ticks.push({
      tick,
      deg,
      offset: (tick - hd) * (1 / 60), // доля половины ширины ленты
      major: deg % 30 === 0,
    });
  }
  return ticks;
}

/** Активное гоночное время: wall-clock, пока заезд не стоит на паузе. */
export function activeRaceTime(wallElapsed) {
  const t = Number(wallElapsed);
  return Number.isFinite(t) && t > 0 ? t : 0;
}
