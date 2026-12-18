/**
 * Справочник моделей БПЛА: ID (общие с DRONE_MODELS в app.js, relay/server.js
 * и серверным FLY_DRONES) → название для интерфейса.
 *
 * Используется страницами результатов и доски рекордов, а также сверяется
 * tools/check-levels.mjs с DRONE_MODELS в app.js.
 */
export const DRONES = {
  mini2: 'Мини',
  base: 'Базовый',
  racing: 'Гоночный дрон',
  hexa: 'Гекса-разведчик',
};

export const DRONE_IDS = Object.keys(DRONES);

export function droneName(id) {
  if (!id) return '—';
  return DRONES[id] || String(id);
}
