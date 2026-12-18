/**
 * Справочник параметров сборки БПЛА: ID (общие с app.js, relay/server.js,
 * relay/results.js и серверными FLY_* списками) → читаемые названия.
 *
 * Используется страницами результатов и доски рекордов, а также сверяется
 * tools/check-levels.mjs с опциями в app.js.
 */
export const DRONES = {
  mini2: 'Мини',
  base: 'Базовый',
  racing: 'Гоночный дрон',
  hexa: 'Гекса-разведчик',
};

export const MOTORS = {
  '0802': '0802 · лёгкие',
  '2306': '2306 · стандартные',
  '2807': '2807 · тяговитые',
};

export const PROPS = {
  '2': '2″ · скоростные',
  '3': '3″ · универсальные',
  '5': '5″ · дальнего полёта',
};

export const BATTERIES = {
  '2s': '2S · 5200 мА·ч',
  '3s': '3S · 3000 мА·ч',
  '4s': '4S · 1500 мА·ч',
  '6s': '6S · 650 мА·ч',
};

export const DRONE_IDS = Object.keys(DRONES);
export const MOTOR_IDS = Object.keys(MOTORS);
export const PROP_IDS = Object.keys(PROPS);
export const BATTERY_IDS = Object.keys(BATTERIES);

export function droneName(id) {
  if (!id) return '—';
  return DRONES[id] || String(id);
}

export function motorName(id) {
  if (!id) return '—';
  return MOTORS[id] || String(id);
}

export function propName(id) {
  if (!id) return '—';
  return PROPS[id] || String(id);
}

export function batteryName(id) {
  if (!id) return '—';
  return BATTERIES[id] || String(id);
}

/** Модель и все параметры сборки отдельными строками для таблицы рекордов. */
export function droneBuildParts(item) {
  const row = item || {};
  const details = [];
  if (row.motor) details.push('моторы ' + row.motor);
  if (row.prop) details.push('винты ' + row.prop + '″');
  if (row.battery) details.push('АКБ ' + String(row.battery).toUpperCase());
  return {
    model: row.model ? droneName(row.model) : '—',
    details: details.join(' · '),
  };
}

/** Компактная строка полной сборки: модель · моторы · винты · АКБ. */
export function droneBuildLabel(item) {
  const parts = droneBuildParts(item);
  return parts.details ? parts.model + ' · ' + parts.details : parts.model;
}
