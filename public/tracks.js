/**
 * Единый реестр трасс: ID (совпадает с LEVELS[].raceId и серверными/релейными
 * списками) → название для человека.
 *
 * Раньше эта карта была скопирована в records.js, results.js, results-admin.js
 * и app.js (NET_RACE_NAMES), и копии приходилось сверять вручную. Теперь
 * источник один, а tools/check-levels.mjs сверяет его с LEVELS и реестрами
 * сервера/релея.
 *
 * Значение — человекочитаемое название; страницы показывают его как есть.
 */
export const TRACKS = {
  utt1: 'Серпантин (UTT-1)',
  utt2: 'Цунами (UTT-2)',
  utt5: 'Спираль (UTT-5)',
  utt4: 'Высокое напряжение (UTT-4)',
  forest: 'Лесная дорога',
  city: 'Городская трасса',
  village: 'Деревенская дорога',
  quarry: 'Каменный карьер',
  port: 'Порт',
  alpine: 'Зимний перевал',
  metro: 'Метро-депо',
  skyport: 'Небесный порт',
  foundry: 'Кибер-завод',
  city17: 'Сити-17',
  ravenholm: 'Равенхольм',
};

export const TRACK_IDS = Object.keys(TRACKS);

/** Название трассы по ID; для неизвестного — ID в верхнем регистре. */
export function trackName(id) {
  if (!id) return '—';
  return TRACKS[id] || String(id).toUpperCase();
}
