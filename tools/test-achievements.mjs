#!/usr/bin/env node
/**
 * Проверки системы опыта/рангов/достижений (public/achievements.js) и
 * совпадения каталога с серверным зеркалом server/lib/pilot.php.
 *
 *  node tools/test-achievements.mjs
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  ACHIEVEMENTS, ACH_CATEGORIES, PILOT_ACHIEVEMENTS_BY_ID,
  PILOT_RANKS, PILOT_TRACKS, PILOT_LOCATIONS, PILOT_NIGHT_TRACKS, PILOT_FREE_MAPS,
  PILOT_WINDOW_DAYS, PILOT_TZ_OFFSET_MIN, PILOT_XP,
  createPilotState, normalizePilotState, pilotDayKey, pilotDayAdd, pilotWindowDays,
  pilotWindowXp, pilotRankForXp, pilotEnsureRank, pilotForecast, pilotNextUpdateAt,
  pilotApplyEvent, pilotAchievementProgress, pilotSummary, pilotMergeServer, pilotMergeLocal,
  pilotEventKey, pilotLedgerXp, pilotStorageKey, PILOT_STORAGE_KEY, PILOT_API_URL,
} from '../public/achievements.js';

const errors = [];
const ok = (cond, msg) => { if (!cond) errors.push(msg); };
const eq = (got, want, msg) => ok(got === want, `${msg}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
const near = (a, b, eps, msg) => ok(Math.abs(a - b) <= eps, `${msg}: ${a} != ${b}`);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/* 1. Каталог: уникальные ID, категории, XP, ссылки на реальные id уровней. */
{
  ok(PILOT_STORAGE_KEY && PILOT_API_URL === '/api/results/progress.php', 'константы хранилища/API');
  eq(pilotStorageKey(0), PILOT_STORAGE_KEY, 'F-19: гостевой профиль в базовом ключе');
  ok(pilotStorageKey(42) !== PILOT_STORAGE_KEY && pilotStorageKey(42) !== pilotStorageKey(43),
    'F-19: у аккаунтов раздельные ключи профиля');
  eq(PILOT_TZ_OFFSET_MIN, 240, 'часовой пояс школы UTC+4');
  eq(PILOT_WINDOW_DAYS, 30, 'окно ранга 30 дней');
  ok(PILOT_RANKS.length >= 8, 'ступеней рангов достаточно');
  ok(PILOT_RANKS[0].xp === 0, 'первый ранг с нуля');
  for (let i = 1; i < PILOT_RANKS.length; i++) {
    ok(PILOT_RANKS[i].xp > PILOT_RANKS[i - 1].xp, `порог ранга ${i} возрастает`);
    ok(PILOT_RANKS[i].title && PILOT_RANKS[i].id, `ранг ${i} заполнен`);
  }
  const catIds = new Set(ACH_CATEGORIES.map(c => c.id));
  const ids = new Set();
  for (const ach of ACHIEVEMENTS) {
    ok(!ids.has(ach.id), `повтор достижения ${ach.id}`);
    ids.add(ach.id);
    ok(catIds.has(ach.cat), `${ach.id}: неизвестная категория ${ach.cat}`);
    ok(ach.title && ach.desc && ach.icon, `${ach.id}: пустые поля`);
    ok(Number.isInteger(ach.xp) && ach.xp > 0, `${ach.id}: XP > 0`);
    ok(typeof ach.progress === 'function', `${ach.id}: нет progress()`);
  }
  ok(ids.size >= 35, `в каталоге мало достижений: ${ids.size}`);
  ok(ACHIEVEMENTS.filter(a => a.verified).length >= 10, 'достаточно подтверждаемых достижений');
  ok(Object.keys(PILOT_ACHIEVEMENTS_BY_ID).length === ACHIEVEMENTS.length, 'индекс достижений полон');

  // Ссылки на трассы/локации из LEVELS — через простой разбор app.js.
  const app = readFileSync(join(root, 'public/app.js'), 'utf8');
  const blocks = [...app.matchAll(/\{\s*\n\s*name:'([^']+)',\s*\n\s*id:'([^']+)'/g)];
  const levelIds = blocks.map(m => m[2]);
  for (const id of ['takeoff', 'yaw-turn', 'hover-zone', 'straight-line', 'slalom', 'turn-route',
    'precision-landing', 'obstacle-course', 'figure-eight', 'corridor', 'time-trial', 'diagonals',
    'narrow-gates', 'motor-failure', 'free-flight']) {
    ok(levelIds.includes(id), `урок ${id} есть в LEVELS`);
  }
  for (const t of PILOT_TRACKS) ok(levelIds.includes(t), `трасса ${t} есть в LEVELS`);
  for (const m of PILOT_FREE_MAPS) ok(['meadow', 'city', 'canyon'].includes(m), `карта ${m}`);
  for (const n of PILOT_NIGHT_TRACKS) ok(PILOT_TRACKS.includes(n), `ночная трасса ${n}`);
}

/* 2. Даты/окно/ранги. */
{
  // 2026-12-31 23:30 UTC = 2027-01-01 03:30 Самара
  eq(pilotDayKey(Date.UTC(2026, 11, 31, 23, 30)), '2027-01-01', 'граница суток UTC+4');
  eq(pilotDayAdd('2026-03-01', -1), '2026-02-28', 'вычитание дня через месяц');
  eq(pilotDayAdd('2028-03-01', -1), '2028-02-29', 'високосный год');
  const days = pilotWindowDays('2026-12-31');
  eq(days.length, 30, 'окно 30 дней');
  eq(days[0], '2026-12-02', 'начало окна');
  eq(days[29], '2026-12-31', 'конец окна');
  eq(pilotWindowXp({ '2026-12-02': 10, '2026-12-31': 15, '2026-12-01': 99, '2027-01-01': 77 }, '2026-12-31'), 25, 'окно включает 30 дней и отсекает соседей');
  eq(pilotWindowXp({}, '2026-12-31'), 0, 'пустое окно');

  eq(pilotRankForXp(0).index, 0, '0 XP — первый ранг');
  eq(pilotRankForXp(99).index, 0, '99 XP — ещё первый ранг');
  eq(pilotRankForXp(100).index, 1, '100 XP — второй ранг');
  eq(pilotRankForXp(999999).index, PILOT_RANKS.length - 1, 'потолок ранга');
  near(pilotRankForXp(150).progress, 50 / 150, 1e-9, 'прогресс до следующего ранга');
  eq(pilotRankForXp(150).toNext, 100, 'сколько до следующего ранга');

  // Суточное обновление: снимок дня замораживается.
  const state = createPilotState();
  const t1 = Date.UTC(2026, 11, 20, 8, 0); // 12:00 Самара
  pilotApplyEvent(state, { kind: 'lesson', ref: 'takeoff', stars: 1, time: 20, restarts: 0, gates: 2, at: t1 });
  const snap1 = pilotEnsureRank(state, t1);
  eq(snap1.day, '2026-12-20', 'снимок на сегодня');
  // 25 урок + 15 чистое + 10 серия дня + 30 достижение «Первый шаг»
  eq(pilotWindowXp(state.dailyXp, '2026-12-20'), 80, 'первый чистый урок с серией и достижением');
  eq(snap1.windowXp, 0, 'снимок дня смотрит на окно до вчера — сегодняшний XP ещё не в ранге');
  // Новое событие в тот же день не меняет снимок.
  pilotApplyEvent(state, { kind: 'map', ref: 'meadow', at: t1 + 3600000 });
  const snap2 = pilotEnsureRank(state, t1 + 3600000);
  eq(snap2.windowXp, 0, 'внутри дня ранг не растёт');
  // +15 карта + 20 достижение «Свободный полёт»
  eq(pilotWindowXp(state.dailyXp, '2026-12-20'), 115, 'а дневная корзина растёт');
  eq(pilotForecast(state, t1 + 3600000).windowXp, 115, 'прогноз на завтра учитывает сегодняшний XP');
  // На следующий день снимок обновляется и включает вчерашний XP.
  const t2 = Date.UTC(2026, 11, 21, 0, 5); // 00:05 UTC = 04:05 Самара 21-го
  const snap3 = pilotEnsureRank(state, t2);
  eq(snap3.day, '2026-12-21', 'новые сутки — новый снимок');
  eq(snap3.windowXp, 115, 'вчерашний XP вошёл в окно');
  // Выпадение старого дня из окна.
  const daily = { '2026-11-20': 100, '2026-12-20': 20 };
  eq(pilotWindowXp(daily, '2026-12-20'), 20, 'старый день вне окна');
  const daily2 = { '2026-11-21': 100, '2026-12-20': 20 };
  state.dailyXp = daily2;
  // 21.11 — начало сегодняшнего окна (дропнется завтра), 20.12 — сегодняшний день
  eq(pilotWindowXp(daily2, '2026-12-20'), 120, 'граница окна включительна');
  state.rank = { day: '2026-12-20', windowXp: 100 };
  const fc = pilotForecast(state, Date.UTC(2026, 11, 20, 12));
  eq(fc.windowXp, 20, 'прогноз на завтра вычитает выпадающий день');
  eq(fc.expiring, 100, 'прогноз показывает, сколько XP уйдёт из окна');
  eq(fc.delta, -80, 'прогноз считается от замороженного снимка дня (20 - 100)');
  eq(pilotWindowXp(daily2, '2026-12-21'), 20, 'на следующий день старый день выпал');
  const atNext = Date.UTC(2026, 11, 20, 20, 0); // 21.12 00:00 Самара
  eq(pilotNextUpdateAt(atNext - 1000), atNext, 'следующее обновление — ближайшая полночь UTC+4');

  // XP по ledger-событиям.
  eq(pilotLedgerXp({ kind: 'lesson', ref: 'takeoff' }), 25, 'XP урока');
  eq(pilotLedgerXp({ kind: 'lesson_clean', ref: 'takeoff' }), 15, 'XP чистого урока');
  eq(pilotLedgerXp({ kind: 'solo', ref: 'utt1', mode: 'angle', level: 3 }), 50, 'XP третьей звезды');
  eq(pilotEventKey({ kind: 'solo', ref: 'utt1', mode: 'acro', level: 2 }), 'sm:utt1:acro:2', 'ключ solo');
  eq(pilotLedgerXp({ kind: 'map', ref: 'city' }), 15, 'XP карты');
  eq(pilotLedgerXp({ kind: 'streak', ref: '2026-12-20' }), 10, 'XP дня серии');
  eq(pilotLedgerXp({ kind: 'achievement', ref: 'x' }), 0, 'неизвестное событие без XP');
}

/* 3. События: уроки, трассы, траты/звёзды, достижения, очередь. */
{
  const state = createPilotState();
  const t = Date.UTC(2026, 11, 20, 8, 0);
  const ev1 = pilotApplyEvent(state, { kind: 'lesson', ref: 'slalom', stars: 0, time: 18, restarts: 2, gates: 5, at: t });
  ok(ev1.xp === 25 + 30 + 10, `урок с рестартами: 25 + достижение 30 + серия 10 (got ${ev1.xp})`);
  ok(ev1.unlocked.some(a => a.id === 'first-lesson'), 'открылось «Первый шаг»');
  ok(state.pending.some(p => p.key === 'ls:slalom'), 'событие урока в очереди синхронизации');
  ok(!state.pending.some(p => p.key === 'lc:slalom'), 'чистое прохождение не начислено при рестартах');
  // Повторный урок не даёт базовый XP снова.
  const ev2 = pilotApplyEvent(state, { kind: 'lesson', ref: 'slalom', stars: 0, time: 17, restarts: 0, gates: 5, at: t + 1000 });
  ok(ev2.xp === 15, `повторный чистый урок: только 15 XP (got ${ev2.xp})`);
  ok(state.pending.some(p => p.key === 'lc:slalom'), 'чистое прохождение попало в очередь');
  eq(state.stats.level0, undefined, 'мусорных полей нет');
  eq(state.stats.levels.slalom.clean, true, 'урок отмечен чистым');
  eq(state.stats.flights, 2, 'два полёта');

  // Трасса: первая, вторая, третья звезда — инкрементально и без повтора.
  const s2 = createPilotState();
  const e1 = pilotApplyEvent(s2, { kind: 'solo', ref: 'utt1', mode: 'angle', stars: 1, time: 60, restarts: 0, gateHits: 0, gates: 10, at: t });
  ok(e1.xp >= 30, 'первое прохождение трассы даёт XP');
  ok(e1.unlocked.some(a => a.id === 'first-track'), 'первая трасса открыта');
  ok(s2.stats.style.cleanRun, 'чистый круг отмечен');
  const e2 = pilotApplyEvent(s2, { kind: 'solo', ref: 'utt1', mode: 'angle', stars: 3, time: 38, restarts: 1, gateHits: 0, gates: 10, at: t + 5000 });
  ok(e2.xp >= 25 + 50, 'переход с 1★ на 3★ даёт 2★+3★ XP');
  ok(e2.unlocked.some(a => a.id === 'first-three-star'), 'три звезды открыты');
  const e3 = pilotApplyEvent(s2, { kind: 'solo', ref: 'utt1', mode: 'angle', stars: 2, time: 36, restarts: 0, gateHits: 0, gates: 10, at: t + 9000 });
  ok(!s2.pending.some(p => p.key === 'sm:utt1:angle:2' && p.day !== '2026-12-20'), 'ключ звезды один раз');
  eq(s2.stats.tracks['utt1|angle'].stars, 3, 'звёзды не понижаются');
  eq(s2.stats.tracks['utt1|angle'].best, 36, 'лучшее время обновляется');
  ok(e3.xp <= 50, 'за повторный результат тех же звёзд мастерство не начисляется');
  // Acro — отдельная запись.
  pilotApplyEvent(s2, { kind: 'solo', ref: 'utt1', mode: 'acro', stars: 1, time: 55, restarts: 0, gateHits: 1, gates: 10, at: t + 10000 });
  ok(!!s2.stats.tracks['utt1|acro'], 'режим Acro учитывается отдельно');
  ok(s2.pending.some(p => p.key === 'sm:utt1:acro:1'), 'ключ solo с режимом');
  ok(Object.values(s2.achievements).length >= 2, 'несколько достижений открыто');

  // Достижение all-modes: одна трасса в двух режимах.
  pilotApplyEvent(s2, { kind: 'solo', ref: 'utt2', mode: 'angle', stars: 2, time: 30, restarts: 0, gateHits: 0, gates: 8, at: t + 11000 });
  const allModes = pilotAchievementProgress(PILOT_ACHIEVEMENTS_BY_ID['all-modes'], s2.stats);
  ok(allModes.done, 'all-modes открывается при наличии трассы в Angle и Acro');
  const clean = pilotAchievementProgress(PILOT_ACHIEVEMENTS_BY_ID['five-coins'] || { progress: () => [0, 1] }, s2.stats);
  eq(clean.done, false, 'неизвестное достижение не падает');

  // Сетевой заезд: дневной лимит соревновательного XP.
  const s3 = createPilotState();
  for (let i = 0; i < 12; i++) {
    pilotApplyEvent(s3, { kind: 'race', source: 'net', place: 1, total: 4, time: 40, at: t + i * 1000 });
  }
  eq(s3.compDaily['2026-12-20'], PILOT_XP.raceDailyCap, 'дневной лимит соревновательного XP');
  eq(s3.stats.online.races, 12, 'все заезды учтены в статистике');
  eq(s3.stats.online.wins, 12, 'победы учтены');
  ok(s3.pending.length > 0 && s3.pending.every(p => p.kind === 'streak' || p.kind === 'streak_week'),
    'гонки не шлют XP-события (в очереди только серия дней)');
  ok(!!s3.achievements['first-net'] && !!s3.achievements['podium'] && !!s3.achievements['win'], 'сетевые достижения открыты');

  // Заезд на 6+ бортов и 5 побед.
  for (let i = 0; i < 5; i++) {
    pilotApplyEvent(s3, { kind: 'race', source: 'tournament', first: i === 0, place: 1, total: 6, time: 35, at: t + 86400000 + i * 1000 });
  }
  ok(!!s3.achievements['full-grid'], 'полная сетка');
  ok(!!s3.achievements['five-wins'], 'пять побед');
  eq(s3.stats.online.tournaments, 1, 'турнир посчитан один раз');

  // Карты: первая карта, все три, ночные локации.
  const s4 = createPilotState();
  const m1 = pilotApplyEvent(s4, { kind: 'map', ref: 'meadow', at: t });
  ok(m1.xp >= 15, 'первая карта даёт XP');
  ok(s4.achievements['first-map'], 'первая карта открыта');
  pilotApplyEvent(s4, { kind: 'map', ref: 'meadow', at: t + 1000 });
  eq(s4.stats.maps.meadow, true, 'повтор карты не дублирует');
  for (const id of ['city', 'canyon']) pilotApplyEvent(s4, { kind: 'map', ref: id, at: t + 2000 });
  ok(s4.achievements['all-free-maps'], 'все три карты');
  for (const id of PILOT_NIGHT_TRACKS) pilotApplyEvent(s4, { kind: 'map', ref: id, at: t + 3000 });
  ok(s4.achievements['night-full'], 'все ночные локации');
  for (const id of PILOT_LOCATIONS) pilotApplyEvent(s4, { kind: 'map', ref: id, at: t + 4000 });
  ok(s4.achievements['all-locations'], 'все локации');
  eq(pilotApplyEvent(s4, { kind: 'map', ref: 'unknown', at: t }).xp, 0, 'неизвестная локация игнорируется');

  // Стиль: мягкая посадка, низкий заряд, отказ мотора.
  const s5 = createPilotState();
  pilotApplyEvent(s5, { kind: 'lesson', ref: 'precision-landing', time: 30, restarts: 0, softLanding: true, at: t });
  pilotApplyEvent(s5, { kind: 'lesson', ref: 'motor-failure', time: 30, restarts: 0, motorFail: true, at: t + 1000 });
  pilotApplyEvent(s5, { kind: 'solo', ref: 'utt1', mode: 'acro', stars: 1, time: 60, restarts: 0, gateHits: 0, lowBattery: true, at: t + 2000 });
  ok(s5.achievements['soft-landing'], 'мягкая посадка');
  ok(s5.achievements['motor-fail'], 'отказ мотора');
  ok(s5.achievements['low-battery'], 'низкий заряд');
  ok(s5.achievements['acro-track'], 'акро на трассе');

  // Серия дней: 7 дней подряд → бонус и достижение.
  const s6 = createPilotState();
  const base = Date.UTC(2026, 11, 1, 8, 0);
  let streakWeek = false;
  for (let d = 0; d < 7; d++) {
    const at = base + d * 86400000;
    pilotApplyEvent(s6, { kind: 'lesson', ref: 'takeoff', time: 15, restarts: 1, at });
    if (s6.pending.some(p => p.key === 'sw:' + pilotDayKey(at))) streakWeek = true;
  }
  ok(streakWeek, 'недельная серия даёт бонусное событие');
  eq(s6.stats.streak.days, 7, 'серия 7 дней');
  ok(s6.stats.streak.best >= 7, 'лучшая серия');
  ok(!!s6.achievements['streak-7'], 'достижение недели');
  // Пропуск дня сбрасывает серию.
  pilotApplyEvent(s6, { kind: 'map', ref: 'city', at: base + 9 * 86400000 });
  pilotApplyEvent(s6, { kind: 'lesson', ref: 'slalom', time: 15, restarts: 1, at: base + 9 * 86400000 });
  eq(s6.stats.streak.days, 1, 'пропуск дня сбрасывает серию');

  // Скрытые достижения: рестарты и марафон.
  const s7 = createPilotState();
  for (let i = 0; i < 25; i++) pilotApplyEvent(s7, { kind: 'lesson', ref: 'slalom', restarts: 2, time: 10, at: t + i });
  eq(s7.stats.restarts, 50, 'рестарты суммируются');
  ok(!!s7.achievements['stubborn'], 'скрытое «Упорный»');
  pilotApplyEvent(s7, { kind: 'free', timeSec: 1800, at: t });
  ok(!!s7.achievements['marathon-day'], 'марафон 30 минут');
}

/* 4. Нормализация, сводка, слияние с сервером. */
{
  const dirty = {
    v: 1,
    dailyXp: { '2026-12-20': 150, 'bad': 999, '2026-12-19': -4 },
    rank: { day: '2026-12-20', windowXp: 150 },
    stats: { flights: -5, levels: { slalom: { done: true, stars: 99, best: -1 } }, tracks: { 'badkey': { done: true }, 'utt1|angle': { done: true, stars: 3 } }, online: { wins: '3' } },
    achievements: { 'first-track': { at: 1, seen: 'x' }, unknown: { at: 1 } },
    pending: [{ kind: 'lesson', ref: 'takeoff', day: '2026-12-20' }, { bad: true }],
  };
  const st = normalizePilotState(dirty);
  eq(st.dailyXp['2026-12-20'], 150, 'dailyXp сохранён');
  eq(st.dailyXp['2026-12-19'], undefined, 'отрицательный XP отброшен');
  eq(st.dailyXp.bad, undefined, 'недень отброшен');
  eq(st.xpTotal, 150, 'xpTotal пересчитан');
  eq(st.stats.flights, 0, 'отрицательные полёты исправлены');
  eq(st.stats.levels.slalom.stars, 3, 'звёзды ограничены тремя');
  eq(st.stats.tracks['utt1|angle'].stars, 3, 'трасса сохранена');
  eq(st.stats.tracks.badkey, undefined, 'битый ключ трассы отброшен');
  eq(st.stats.online.wins, 3, 'число приведено');
  ok(!!st.achievements['first-track'], 'известное достижение сохранено');
  eq(Object.keys(st.achievements).length, 1, 'неизвестное достижение отброшено');
  eq(st.pending.length, 1, 'очередь нормализована');
  ok(normalizePilotState(null).dailyXp && Object.keys(normalizePilotState('x').dailyXp).length === 0, 'мусорный вход не падает');
  const broken = normalizePilotState({ achievements: { 'first-track': null }, stats: { levels: null, tracks: 'x', maps: [] } });
  ok(broken && broken.stats, 'битые вложенные поля не ломают нормализацию');

  // Слияние с сервером: дневные корзины по максимуму, достижения union, ранг сервера.
  const local = createPilotState();
  const t = Date.UTC(2026, 11, 20, 8, 0);
  pilotApplyEvent(local, { kind: 'lesson', ref: 'takeoff', time: 20, restarts: 0, gates: 2, at: t });
  local.achievements['first-lesson'].synced = true;
  const merged = pilotMergeServer(local, {
    day: '2026-12-20',
    rank: { day: '2026-12-20', windowXp: 300 },
    dailyXp: { '2026-12-20': 120, '2026-12-15': 60 },
    achievements: { 'first-net': { at: t, verified: true } },
  }, t);
  eq(local.dailyXp['2026-12-20'], 120, 'серверная корзина больше — берём её');
  eq(local.dailyXp['2026-12-15'], 60, 'день из архива добавлен');
  ok(local.xpTotal >= 180, 'xpTotal пересчитан после слияния');
  eq(local.rank.windowXp, 300, 'ранг сервера авторитетен');
  eq(local.rank.title, pilotRankForXp(300).rank.title, 'название ранга из индекса');
  ok(!!local.achievements['first-lesson'] && !!local.achievements['first-net'], 'достижения объединены');
  ok(local.achievements['first-net'].synced === true, 'серверное достижение отмечено синхронизированным');
  ok(pilotAchievementProgress(PILOT_ACHIEVEMENTS_BY_ID['first-net'], local.stats).done === false,
    'локальная статистика не выдумывает прогресс сетевых достижений');
  ok(merged.unlocked.length >= 0, 'слияние возвращает список');

  // F-05: merge-before-write двух вкладок не теряет pending и достижения.
  const tabOld = createPilotState();
  pilotApplyEvent(tabOld, { kind: 'lesson', ref: 'takeoff', time: 20, restarts: 0, gates: 2, at: t });
  const tabNew = normalizePilotState(JSON.parse(JSON.stringify(tabOld)));
  pilotApplyEvent(tabNew, { kind: 'map', ref: 'meadow', at: t + 1000 });
  tabNew.achievements['first-lesson'].synced = true;
  pilotMergeLocal(tabOld, tabNew);
  ok(tabOld.pending.some(p => p.key === 'mp:meadow'), 'F-05: pending новой вкладки не потерян');
  ok(tabOld.pending.some(p => p.key === 'ls:takeoff'), 'F-05: старый pending сохранён');
  ok(tabOld.achievements['first-lesson'].synced === true, 'F-05: synced-флаг сохранён');
  ok(tabOld.stats.maps.meadow === true, 'F-05: карта из новой вкладки сохранена');

  // Сводка.
  const sum = pilotSummary(local, t);
  eq(sum.day, '2026-12-20', 'сводка: день');
  ok(sum.rank && sum.rank.title, 'сводка: ранг');
  ok(sum.unlocked >= 2 && sum.totalAchievements === ACHIEVEMENTS.length, 'сводка: счётчики достижений');
  ok(sum.nextUpdateAt > t, 'сводка: время следующего обновления');
  ok(sum.forecast && typeof sum.forecast.windowXp === 'number', 'сводка: прогноз');
  const json = JSON.stringify(local);
  ok(json.length > 0 && !json.includes('undefined'), 'состояние сериализуется без undefined');
}

/* 5. Серверное зеркало: ID, XP и verified совпадают с public/achievements.js. */
{
  const php = readFileSync(join(root, 'server/lib/pilot.php'), 'utf8');
  const blockMatch = /const FLY_PILOT_ACH = \[([\s\S]*?)\n\];/.exec(php);
  ok(!!blockMatch, 'FLY_PILOT_ACH найден в server/lib/pilot.php');
  if (blockMatch) {
    const serverAch = {};
    for (const m of blockMatch[1].matchAll(/'([a-z0-9-]+)'\s*=>\s*\['xp'\s*=>\s*(\d+),\s*'verified'\s*=>\s*(true|false)\]/g)) {
      serverAch[m[1]] = { xp: Number(m[2]), verified: m[3] === 'true' };
    }
    eq(Object.keys(serverAch).length, ACHIEVEMENTS.length, 'число достижений на сервере совпадает');
    for (const ach of ACHIEVEMENTS) {
      const srv = serverAch[ach.id];
      ok(!!srv, `сервер знает достижение ${ach.id}`);
      if (srv) {
        eq(srv.xp, ach.xp, `${ach.id}: XP на сервере совпадает`);
        eq(srv.verified, !!ach.verified, `${ach.id}: признак verified совпадает`);
      }
    }
  }
  const ranks = [...php.matchAll(/'id'\s*=>\s*'([a-z-]+)',\s*'title'\s*=>\s*'([^']+)',\s*'xp'\s*=>\s*(\d+)/g)]
    .map(m => ({ id: m[1], title: m[2], xp: Number(m[3]) }));
  eq(ranks.length, PILOT_RANKS.length, 'число рангов на сервере совпадает');
  for (let i = 0; i < Math.min(ranks.length, PILOT_RANKS.length); i++) {
    eq(ranks[i].id, PILOT_RANKS[i].id, `ранг ${i}: id`);
    eq(ranks[i].title, PILOT_RANKS[i].title, `ранг ${i}: название`);
    eq(ranks[i].xp, PILOT_RANKS[i].xp, `ранг ${i}: порог`);
  }
  for (const id of [...PILOT_TRACKS, ...PILOT_LOCATIONS]) {
    ok(php.includes("'" + id + "'"), `сервер знает локацию/трассу ${id}`);
  }
}

if (errors.length) {
  console.error(`FAIL test-achievements: ${errors.length} ошибок\n` + errors.map(e => ' - ' + e).join('\n'));
  process.exit(1);
}
console.log('OK test-achievements: каталог, окно 30 дней, суточный ранг, события, достижения, слияние, серверное зеркало');
