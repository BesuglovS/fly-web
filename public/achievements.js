/**
 * Опыт пилота, ранги и достижения (чистый модуль, без DOM и three.js).
 *
 * Ранг считается по скользящему окну 30 календарных дней (часовой пояс
 * школы — Самара, UTC+4) и обновляется раз в сутки: снимок дня фиксируется
 * при первом обращении в новые сутки, а заработанный сегодня опыт идёт в
 * зачёт следующего обновления. Достижения постоянные, их опыт попадает в
 * дневную корзину дня открытия.
 *
 * Используется в app.js, pilot.js и тестах tools/test-achievements.mjs.
 * Серверная копия правил — server/lib/pilot.php (ID и XP достижений
 * сверяются тестом).
 */

export const PILOT_STORAGE_KEY = 'pioneer-web-fly-pilot';
export const PILOT_API_URL = '/api/results/progress.php';

/** Ключ localStorage: гостевой профиль — базовый, аккаунты — отдельные (F-19). */
export function pilotStorageKey(accountId) {
  const uid = Math.max(0, Math.trunc(Number(accountId) || 0));
  return uid > 0 ? PILOT_STORAGE_KEY + ':u' + uid : PILOT_STORAGE_KEY;
}
export const PILOT_TZ_OFFSET_MIN = 240;          // UTC+4, Самара, без перехода на летнее время
export const PILOT_WINDOW_DAYS = 30;
export const PILOT_MODES = ['angle', 'acro'];
export const PILOT_TRACKS = [
  'utt1', 'utt2', 'utt5', 'utt4', 'forest', 'city', 'village', 'quarry', 'port',
  'alpine', 'metro', 'skyport', 'foundry', 'city17', 'ravenholm',
];
export const PILOT_UTT = ['utt1', 'utt2', 'utt5', 'utt4'];
export const PILOT_LONG_TRACKS = [
  'forest', 'city', 'village', 'quarry', 'port', 'alpine',
  'metro', 'skyport', 'foundry', 'city17', 'ravenholm',
];
export const PILOT_NIGHT_TRACKS = ['metro', 'skyport', 'foundry', 'city17', 'ravenholm'];
export const PILOT_FREE_MAPS = ['meadow', 'city', 'canyon'];
export const PILOT_LOCATIONS = [
  'meadow', 'city', 'canyon', 'stadium', 'forest', 'village', 'quarry', 'port',
  'alpine', 'metro', 'skyport', 'foundry', 'city17', 'ravenholm',
];

/** Пороги рангов (XP за 30 дней). Нейтральные названия. */
export const PILOT_RANKS = [
  { id: 'cadet', title: 'Курсант', xp: 0 },
  { id: 'trainee', title: 'Пилот-стажёр', xp: 100 },
  { id: 'pilot', title: 'Пилот', xp: 250 },
  { id: 'skilled', title: 'Опытный пилот', xp: 450 },
  { id: 'racer', title: 'Гонщик', xp: 700 },
  { id: 'track-master', title: 'Мастер трассы', xp: 1000 },
  { id: 'aerobat', title: 'Ас пилотажа', xp: 1350 },
  { id: 'instructor', title: 'Инструктор', xp: 1750 },
  { id: 'champion', title: 'Чемпион', xp: 2200 },
  { id: 'legend', title: 'Легенда академии', xp: 2800 },
];

export const PILOT_XP = {
  lesson: 25,
  lessonClean: 15,
  soloStar: { 1: 30, 2: 25, 3: 50 },
  map: 15,
  streakDay: 10,
  streakWeek: 50,
  raceBase: 10,
  racePlaceMax: 40,
  raceDailyCap: 150,
};

export const ACH_CATEGORIES = [
  { id: 'learn', title: 'Обучение' },
  { id: 'tracks', title: 'Трассы' },
  { id: 'skill', title: 'Пилотаж' },
  { id: 'explore', title: 'Исследователь' },
  { id: 'online', title: 'Сеть и соревнования' },
  { id: 'series', title: 'Серии и коллекция' },
  { id: 'secret', title: 'Скрытые' },
];

/* ============================================================
   Даты и окно ранга (дни по UTC+4, строки YYYY-MM-DD)
   ============================================================ */
export function pilotDayKey(ms = Date.now()) {
  const t = Number(ms);
  const n = Number.isFinite(t) ? t : Date.now();
  return new Date(n + PILOT_TZ_OFFSET_MIN * 60000).toISOString().slice(0, 10);
}

export function pilotDayAdd(day, delta) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day || ''));
  if (!m) return pilotDayKey();
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + Math.trunc(Number(delta) || 0)));
  return d.toISOString().slice(0, 10);
}

/** Дни окна по возрастанию: [day-(days-1) … day]. */
export function pilotWindowDays(day, days = PILOT_WINDOW_DAYS) {
  const n = Math.max(1, Math.trunc(Number(days) || PILOT_WINDOW_DAYS));
  const out = [];
  for (let i = n - 1; i >= 0; i--) out.push(pilotDayAdd(day, -i));
  return out;
}

export function pilotWindowXp(dailyXp, day, days = PILOT_WINDOW_DAYS) {
  const map = dailyXp && typeof dailyXp === 'object' ? dailyXp : {};
  let sum = 0;
  for (const d of pilotWindowDays(day, days)) {
    const v = Number(map[d]);
    if (Number.isFinite(v) && v > 0) sum += v;
  }
  return Math.round(sum);
}

export function pilotRankForXp(xp) {
  const v = Math.max(0, Math.round(Number(xp) || 0));
  let index = 0;
  for (let i = 0; i < PILOT_RANKS.length; i++) {
    if (v >= PILOT_RANKS[i].xp) index = i;
    else break;
  }
  const rank = PILOT_RANKS[index];
  const next = PILOT_RANKS[index + 1] || null;
  const span = next ? Math.max(1, next.xp - rank.xp) : 1;
  const progress = next ? Math.max(0, Math.min(1, (v - rank.xp) / span)) : 1;
  return {
    index,
    rank,
    xp: v,
    next,
    toNext: next ? Math.max(0, next.xp - v) : 0,
    progress,
  };
}

/** Снимок ранга на день: окно [day-30 … day-1] (сегодняшний XP идёт завтра). */
export function pilotRankSnapshot(dailyXp, day) {
  const windowXp = pilotWindowXp(dailyXp, pilotDayAdd(day, -1), PILOT_WINDOW_DAYS);
  const info = pilotRankForXp(windowXp);
  return { day, windowXp, index: info.index, rankId: info.rank.id, title: info.rank.title };
}

/**
 * Суточное обновление ранга: если снимка за сегодня ещё нет — считаем и
 * фиксируем. Внутри дня снимок не меняется, даже когда приходит новый опыт.
 */
export function pilotEnsureRank(state, nowMs = Date.now()) {
  const today = pilotDayKey(nowMs);
  const cur = state && state.rank;
  if (cur && cur.day === today && Number.isFinite(Number(cur.windowXp))) return cur;
  const snap = pilotRankSnapshot(state && state.dailyXp, today);
  if (state) state.rank = snap;
  return snap;
}

/**
 * Прогноз на завтра: окно [tomorrow-29 … tomorrow] = сегодняшнее окно
 * + всё, что начислено сегодня, − день, который выпадает из окна.
 */
export function pilotForecast(state, nowMs = Date.now()) {
  const today = pilotDayKey(nowMs);
  const tomorrow = pilotDayAdd(today, 1);
  const daily = (state && state.dailyXp) || {};
  const windowXp = pilotWindowXp(daily, tomorrow, PILOT_WINDOW_DAYS);
  const todayXp = Math.max(0, Math.round(Number(daily[today]) || 0));
  const expiring = Math.max(0, Math.round(Number(daily[pilotDayAdd(today, -(PILOT_WINDOW_DAYS - 1))]) || 0));
  const info = pilotRankForXp(windowXp);
  const snap = state && state.rank && state.rank.day === today
    ? Math.max(0, Math.round(asNum(state.rank.windowXp, 0)))
    : pilotRankSnapshot(daily, today).windowXp;
  return {
    day: tomorrow,
    windowXp,
    index: info.index,
    rank: info.rank,
    title: info.rank.title,
    delta: windowXp - snap,
    todayXp,
    expiring,
  };
}

/** Когда (мс эпохи) следующий суточный пересчёт — ближайшая полночь UTC+4. */
export function pilotNextUpdateAt(nowMs = Date.now()) {
  const t = Number(nowMs) || Date.now();
  const shifted = t + PILOT_TZ_OFFSET_MIN * 60000;
  const dayMs = 86400000;
  const nextShifted = Math.floor(shifted / dayMs) * dayMs + dayMs;
  return nextShifted - PILOT_TZ_OFFSET_MIN * 60000;
}

/* ============================================================
   Состояние пилота
   ============================================================ */
export function emptyPilotStats() {
  return {
    flights: 0,
    gates: 0,
    flightSec: 0,
    distanceKm: 0,
    restarts: 0,
    levels: {},
    tracks: {},
    style: {
      softLanding: false,
      lowBattery: false,
      motorFail: false,
      cleanRun: false,
      cleanRuns: 0,
      acroTrack: false,
    },
    maps: {},
    online: {
      races: 0, wins: 0, podiums: 0, tournaments: 0, tournamentWins: 0,
      pair: 0, fullGrid: 0, compHeats: 0, ratedRaces: 0,
    },
    streak: { days: 0, best: 0, lastDay: '' },
    freeSec: 0,
  };
}

export function createPilotState() {
  return {
    v: 1,
    xpTotal: 0,
    dailyXp: {},
    compDaily: {},
    rank: null,
    stats: emptyPilotStats(),
    achievements: {},
    pending: [],
    syncedAt: 0,
    serverDay: '',
    accountId: 0,
  };
}

function asNum(v, def = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}
function asObj(v) {
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}
function clampInt(v, min, max, def = 0) {
  const n = Math.trunc(asNum(v, def));
  return Math.max(min, Math.min(max, n));
}
function cleanDaily(obj, maxDays = 400) {
  const out = {};
  const raw = asObj(obj);
  const days = Object.keys(raw).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort().slice(-maxDays);
  for (const d of days) {
    const v = asNum(raw[d], 0);
    if (v > 0) out[d] = Math.min(100000, Math.round(v));
  }
  return out;
}

/** Приводит произвольный JSON из localStorage/сервера к валидному состоянию. */
export function normalizePilotState(raw) {
  const base = createPilotState();
  const src = asObj(raw);
  base.dailyXp = cleanDaily(src.dailyXp);
  base.compDaily = cleanDaily(src.compDaily, 60);
  base.xpTotal = Object.values(base.dailyXp).reduce((a, b) => a + b, 0);
  if (src.rank && typeof src.rank === 'object' && /^\d{4}-\d{2}-\d{2}$/.test(String(src.rank.day || ''))) {
    const windowXp = Math.max(0, Math.round(asNum(src.rank.windowXp)));
    base.rank = {
      day: String(src.rank.day),
      windowXp,
      index: pilotRankForXp(windowXp).index,
      rankId: pilotRankForXp(windowXp).rank.id,
      title: pilotRankForXp(windowXp).rank.title,
    };
  }
  const stats = asObj(src.stats);
  base.stats.flights = clampInt(stats.flights, 0, 1e7);
  base.stats.gates = clampInt(stats.gates, 0, 1e7);
  base.stats.flightSec = Math.max(0, Math.min(1e8, asNum(stats.flightSec)));
  base.stats.distanceKm = Math.max(0, Math.min(1e7, asNum(stats.distanceKm)));
  base.stats.restarts = clampInt(stats.restarts, 0, 1e6);
  base.stats.freeSec = Math.max(0, Math.min(1e8, asNum(stats.freeSec)));
  const levels = asObj(stats.levels);
  for (const id of Object.keys(levels).slice(0, 200)) {
    const lv = asObj(levels[id]);
    if (!lv.done) continue;
    base.stats.levels[id] = {
      done: true,
      stars: clampInt(lv.stars, 0, 3),
      best: Math.max(0, asNum(lv.best)),
      runs: clampInt(lv.runs, 1, 1e6, 1),
      clean: !!lv.clean,
      acro: !!lv.acro,
    };
  }
  const tracks = asObj(stats.tracks);
  for (const key of Object.keys(tracks).slice(0, 200)) {
    const tr = asObj(tracks[key]);
    const pos = key.indexOf('|');
    if (pos <= 0) continue;
    const track = key.slice(0, pos);
    const mode = key.slice(pos + 1);
    if (!PILOT_TRACKS.includes(track) || !PILOT_MODES.includes(mode)) continue;
    if (!tr.done) continue;
    base.stats.tracks[key] = {
      done: true,
      stars: clampInt(tr.stars, 0, 3),
      best: Math.max(0, asNum(tr.best)),
      runs: clampInt(tr.runs, 1, 1e6, 1),
      clean: !!tr.clean,
    };
  }
  const st = asObj(stats.style);
  base.stats.style.softLanding = !!st.softLanding;
  base.stats.style.lowBattery = !!st.lowBattery;
  base.stats.style.motorFail = !!st.motorFail;
  base.stats.style.cleanRun = !!st.cleanRun;
  base.stats.style.cleanRuns = clampInt(st.cleanRuns, 0, 1e5);
  base.stats.style.acroTrack = !!st.acroTrack;
  const maps = asObj(stats.maps);
  for (const id of Object.keys(maps).slice(0, 100)) {
    if (maps[id]) base.stats.maps[id] = true;
  }
  const on = asObj(stats.online);
  for (const k of Object.keys(base.stats.online)) base.stats.online[k] = clampInt(on[k], 0, 1e6);
  const streak = asObj(stats.streak);
  base.stats.streak.days = clampInt(streak.days, 0, 100000);
  base.stats.streak.best = clampInt(streak.best, 0, 100000);
  base.stats.streak.lastDay = /^\d{4}-\d{2}-\d{2}$/.test(String(streak.lastDay || '')) ? String(streak.lastDay) : '';
  const ach = asObj(src.achievements);
  for (const id of Object.keys(ach).slice(0, 200)) {
    if (!PILOT_ACHIEVEMENTS_BY_ID[id]) continue;
    const a = asObj(ach[id]);
    const at = asNum(a.at, Date.now());
    base.achievements[id] = { at, seen: !!a.seen, synced: !!a.synced };
  }
  const pending = Array.isArray(src.pending) ? src.pending.slice(-400) : [];
  base.pending = pending.map(normalizeLedgerEvent).filter(Boolean);
  base.syncedAt = asNum(src.syncedAt, 0);
  base.serverDay = /^\d{4}-\d{2}-\d{2}$/.test(String(src.serverDay || '')) ? String(src.serverDay) : '';
  base.accountId = clampInt(src.accountId, 0, 1e12, 0);
  return base;
}

/**
 * Слияние двух локальных состояний (две вкладки: симулятор и /pilot.html).
 * Не теряет неподтверждённые события/достижения и не откатывает статистику
 * назад; вызывается перед записью в localStorage (merge-before-write).
 */
export function pilotMergeLocal(state, other) {
  if (!state || !other) return state;
  const a = state, b = normalizePilotState(other);
  const sameAccount = !a.accountId || !b.accountId || Number(a.accountId) === Number(b.accountId);
  if (!sameAccount) return a;
  for (const [d, v] of Object.entries(b.dailyXp || {})) {
    const cur = Math.max(0, Math.round(asNum(a.dailyXp[d], 0)));
    if (v > cur) a.dailyXp[d] = v;
  }
  for (const [d, v] of Object.entries(b.compDaily || {})) {
    const cur = Math.max(0, Math.round(asNum(a.compDaily[d], 0)));
    if (v > cur) a.compDaily[d] = v;
  }
  a.xpTotal = Object.values(a.dailyXp).reduce((x, y) => x + (Number(y) || 0), 0);
  for (const ev of (b.pending || [])) {
    if (ev && !a.pending.some(p => p && p.key === ev.key)) a.pending.push(ev);
  }
  if (a.pending.length > 400) a.pending.splice(0, a.pending.length - 400);
  for (const [id, ba] of Object.entries(b.achievements || {})) {
    if (!PILOT_ACHIEVEMENTS_BY_ID[id] || !ba) continue;
    const aa = a.achievements[id];
    if (!aa) { a.achievements[id] = { ...ba }; continue; }
    if (ba.at > aa.at) aa.at = ba.at;
    aa.seen = !!(aa.seen || ba.seen);
    aa.synced = !!(aa.synced || ba.synced);
    if (aa.synced) delete aa.rejected;
    else if (ba.rejected) aa.rejected = true;
  }
  const sb = b.stats, sa = a.stats;
  for (const k of ['flights', 'gates', 'flightSec', 'distanceKm', 'restarts', 'freeSec']) {
    sa[k] = Math.max(asNum(sa[k], 0), asNum(sb[k], 0));
  }
  for (const k of ['softLanding', 'lowBattery', 'motorFail', 'cleanRun', 'acroTrack']) {
    sa.style[k] = !!(sa.style[k] || sb.style[k]);
  }
  sa.style.cleanRuns = Math.max(asNum(sa.style.cleanRuns, 0), asNum(sb.style.cleanRuns, 0));
  for (const [id, bl] of Object.entries(sb.levels || {})) {
    const al = sa.levels[id];
    if (!al) { sa.levels[id] = { ...bl }; continue; }
    al.done = al.done || bl.done;
    al.stars = Math.max(al.stars || 0, bl.stars || 0);
    al.best = al.best > 0 && bl.best > 0 ? Math.min(al.best, bl.best) : Math.max(al.best || 0, bl.best || 0);
    al.runs = Math.max(al.runs || 0, bl.runs || 0);
    al.clean = !!(al.clean || bl.clean);
    al.acro = !!(al.acro || bl.acro);
  }
  for (const [key, bt] of Object.entries(sb.tracks || {})) {
    const at = sa.tracks[key];
    if (!at) { sa.tracks[key] = { ...bt }; continue; }
    at.done = at.done || bt.done;
    at.stars = Math.max(at.stars || 0, bt.stars || 0);
    at.best = at.best > 0 && bt.best > 0 ? Math.min(at.best, bt.best) : Math.max(at.best || 0, bt.best || 0);
    at.runs = Math.max(at.runs || 0, bt.runs || 0);
    at.clean = !!(at.clean || bt.clean);
  }
  for (const [id, v] of Object.entries(sb.maps || {})) if (v) sa.maps[id] = true;
  for (const k of Object.keys(sa.online)) sa.online[k] = Math.max(asNum(sa.online[k], 0), asNum(sb.online[k], 0));
  if (sb.streak && (sb.streak.lastDay > sa.streak.lastDay || sb.streak.best > sa.streak.best)) {
    if (sb.streak.lastDay > sa.streak.lastDay) {
      sa.streak.days = sb.streak.days;
      sa.streak.lastDay = sb.streak.lastDay;
    }
    sa.streak.best = Math.max(sa.streak.best, sb.streak.best);
  }
  if (b.rank && (!a.rank || b.rank.day > a.rank.day
    || (b.rank.day === a.rank.day && b.rank.windowXp > a.rank.windowXp))) {
    a.rank = { ...b.rank };
  }
  a.syncedAt = Math.max(asNum(a.syncedAt, 0), asNum(b.syncedAt, 0));
  if (b.serverDay && b.serverDay > a.serverDay) a.serverDay = b.serverDay;
  if (!a.accountId && b.accountId) a.accountId = b.accountId;
  return a;
}

/* ============================================================
   Журнал начислений (события для локального/серверного учёта)
   ============================================================ */
export function normalizeLedgerEvent(ev) {
  const e = asObj(ev);
  const kind = String(e.kind || '');
  const ref = String(e.ref || '');
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(e.day || '')) ? String(e.day) : '';
  if (!kind || !ref || !day) return null;
  const mode = PILOT_MODES.includes(String(e.mode || '')) ? String(e.mode) : '';
  const level = clampInt(e.level, 0, 3, 0);
  const key = String(e.key || pilotEventKey({ kind, ref, mode, level }));
  return { kind, ref, mode, level, day, key };
}

export function pilotEventKey(ev) {
  const e = asObj(ev);
  const kind = String(e.kind || '');
  const ref = String(e.ref || '');
  if (kind === 'lesson') return 'ls:' + ref;
  if (kind === 'lesson_clean') return 'lc:' + ref;
  if (kind === 'solo') return 'sm:' + ref + ':' + String(e.mode || 'angle') + ':' + clampInt(e.level, 1, 3, 1);
  if (kind === 'map') return 'mp:' + ref;
  if (kind === 'streak') return 'st:' + ref;
  if (kind === 'streak_week') return 'sw:' + ref;
  return kind + ':' + ref + (e.mode ? ':' + e.mode : '') + (e.level ? ':' + e.level : '');
}

/** XP, которое журнальное событие даёт (детерминированно, как на сервере). */
export function pilotLedgerXp(ev) {
  const e = asObj(ev);
  switch (String(e.kind || '')) {
    case 'lesson': return PILOT_XP.lesson;
    case 'lesson_clean': return PILOT_XP.lessonClean;
    case 'solo': {
      const lv = clampInt(e.level, 1, 3, 1);
      return PILOT_XP.soloStar[lv] || 0;
    }
    case 'map': return PILOT_XP.map;
    case 'streak': return PILOT_XP.streakDay;
    case 'streak_week': return PILOT_XP.streakWeek;
    default: return 0;
  }
}

export function pilotAddDaily(state, day, xp) {
  const v = Math.max(0, Math.round(Number(xp) || 0));
  if (!v) return 0;
  state.dailyXp[day] = Math.max(0, Math.round(asNum(state.dailyXp[day], 0)) + v);
  state.xpTotal = Object.values(state.dailyXp).reduce((a, b) => a + b, 0);
  return v;
}

function pilotPushPending(state, ev) {
  const norm = normalizeLedgerEvent(ev);
  if (!norm) return null;
  if (pilotLedgerXp(norm) <= 0) return null;
  if (!state.pending.some(p => p && p.key === norm.key)) {
    state.pending.push(norm);
    if (state.pending.length > 400) state.pending.splice(0, state.pending.length - 400);
  }
  return norm;
}

/* ============================================================
   Каталог достижений
   progress(stats, state) -> [cur, target]; cur >= target — открыто.
   ============================================================ */
function levelsDone(s) {
  return Object.values(s.levels || {}).filter(l => l && l.done).length;
}
function levelsClean(s) {
  return Object.values(s.levels || {}).filter(l => l && l.done && l.clean).length;
}
function levelsAcro(s) {
  return Object.values(s.levels || {}).filter(l => l && l.done && l.acro).length;
}
function trackEntries(s) {
  return Object.entries(s.tracks || {}).filter(([, t]) => t && t.done);
}
function distinctTracks(s, filter) {
  const set = new Set();
  for (const [key, t] of trackEntries(s)) {
    const track = key.slice(0, key.indexOf('|'));
    if (!filter || filter(track, t, key)) set.add(track);
  }
  return set.size;
}
function threeStarEntries(s, mode) {
  return trackEntries(s).filter(([key, t]) => t.stars >= 3 && (!mode || key.endsWith('|' + mode))).length;
}
function allThree(s, mode) {
  return trackEntries(s).filter(([key, t]) =>
    t.stars >= 3 && key.endsWith('|' + mode) && PILOT_TRACKS.includes(key.slice(0, key.indexOf('|')))).length;
}
function mapsVisited(s, list) {
  const m = s.maps || {};
  return (list || PILOT_LOCATIONS).filter(id => m[id]).length;
}

const A = (id, title, desc, icon, cat, xp, progress, opts = {}) => ({
  id, title, desc, icon, cat, xp, progress, hidden: !!opts.hidden, verified: !!opts.verified,
});

export const ACHIEVEMENTS = [
  /* --- Обучение --- */
  A('first-lesson', 'Первый шаг', 'Пройти первый обучающий урок', '🎓', 'learn', 30,
    s => [Math.min(1, levelsDone(s)), 1]),
  A('all-lessons', 'Аттестат', 'Пройти все 15 обучающих уроков', '📘', 'learn', 120,
    s => [levelsDone(s), 15]),
  A('clean-lessons', 'Без пересдач', 'Пройти 10 уроков без рестартов', '✅', 'learn', 80,
    s => [levelsClean(s), 10]),
  A('acro-basics', 'Ручное управление', 'Пройти 5 уроков в режиме Акро', '🌀', 'learn', 60,
    s => [levelsAcro(s), 5]),

  /* --- Трассы --- */
  A('first-track', 'Первая трасса', 'Финишировать на любой гоночной трассе', '🏁', 'tracks', 30,
    s => [Math.min(1, distinctTracks(s)), 1], { verified: true }),
  A('five-tracks', 'Пять трасс', 'Пройти 5 разных трасс (в любом режиме)', '🛤️', 'tracks', 70,
    s => [distinctTracks(s), 5], { verified: true }),
  A('ten-tracks', 'Десятка', 'Пройти 10 разных трасс', '🗺️', 'tracks', 100,
    s => [distinctTracks(s), 10], { verified: true }),
  A('all-tracks', 'Вся география', 'Пройти все 15 трасс', '🌍', 'tracks', 150,
    s => [distinctTracks(s), 15], { verified: true }),
  A('first-three-star', 'Три звезды', 'Пройти трассу на три звезды', '⭐', 'tracks', 50,
    s => [Math.min(1, threeStarEntries(s)), 1], { verified: true }),
  A('ten-three-star', 'Десять на максимум', 'Собрать 10 результатов по три звезды (трасса+режим)', '🌟', 'tracks', 110,
    s => [threeStarEntries(s), 10], { verified: true }),
  A('all-angle-three', 'Идеальный стабилизатор', 'Все 15 трасс в режиме Angle на три звезды', '🎯', 'tracks', 180,
    s => [allThree(s, 'angle'), 15], { verified: true }),
  A('all-acro-three', 'Идеальный акро', 'Все 15 трасс в режиме Acro на три звезды', '🔥', 'tracks', 220,
    s => [allThree(s, 'acro'), 15], { verified: true }),
  A('utt-master', 'Серия UTT', 'Пройти все четыре трассы UTT', '🏟️', 'tracks', 90,
    s => [distinctTracks(s, tr => PILOT_UTT.includes(tr)), 4], { verified: true }),
  A('long-haul', 'Дальний перелёт', 'Пройти любую 40-вороточную трассу', '🧭', 'tracks', 60,
    s => [Math.min(1, distinctTracks(s, tr => PILOT_LONG_TRACKS.includes(tr))), 1], { verified: true }),

  /* --- Пилотаж --- */
  A('soft-landing', 'Мягкая посадка', 'Приземлиться на скорости меньше 0,5 м/с', '🪶', 'skill', 40,
    s => [s.style && s.style.softLanding ? 1 : 0, 1]),
  A('low-battery', 'На последних процентах', 'Сесть с зарядом аккумулятора меньше 10%', '🔋', 'skill', 50,
    s => [s.style && s.style.lowBattery ? 1 : 0, 1]),
  A('motor-fail', 'Один двигатель', 'Справиться с отказом мотора и завершить уровень', '🛠️', 'skill', 70,
    s => [s.style && s.style.motorFail ? 1 : 0, 1]),
  A('clean-run', 'Чистый круг', 'Пройти трассу без рестартов и касаний рамок', '🧊', 'skill', 80,
    s => [s.style && s.style.cleanRun ? 1 : 0, 1]),
  A('acro-track', 'Акро на трассе', 'Финишировать на гоночной трассе в режиме Acro', '⚡', 'skill', 50,
    s => [s.style && s.style.acroTrack ? 1 : 0, 1]),
  A('five-clean', 'Пять чистых', 'Пройти 5 разных трасс чистым кругом', '💎', 'skill', 120,
    s => [Math.min(5, new Set(trackEntries(s).filter(([, t]) => t.clean)
      .map(([key]) => key.slice(0, key.indexOf('|')))).size), 5]),

  /* --- Исследователь --- */
  A('first-map', 'Свободный полёт', 'Полетать на карте свободного полёта', '🕊️', 'explore', 20,
    s => [Math.min(1, mapsVisited(s, PILOT_FREE_MAPS)), 1]),
  A('all-free-maps', 'Все три карты', 'Посетить Луг, Город и Каньон', '🏞️', 'explore', 50,
    s => [mapsVisited(s, PILOT_FREE_MAPS), 3]),
  A('ten-locations', 'Географ', 'Побывать на 10 разных локациях', '📍', 'explore', 80,
    s => [mapsVisited(s), 10]),
  A('all-locations', 'Все локации', 'Побывать на всех 14 локациях симулятора', '🧳', 'explore', 130,
    s => [mapsVisited(s), PILOT_LOCATIONS.length]),
  A('night-full', 'Ночная смена', 'Побывать на всех пяти ночных трассах', '🌙', 'explore', 80,
    s => [mapsVisited(s, PILOT_NIGHT_TRACKS), 5]),

  /* --- Сеть и соревнования --- */
  A('first-net', 'В сети', 'Участвовать в первом сетевом заезде', '📡', 'online', 30,
    s => [Math.min(1, s.online.races), 1], { verified: true }),
  A('podium', 'На подиуме', 'Занять место в тройке в сетевом заезде', '🥉', 'online', 50,
    s => [Math.min(1, s.online.podiums), 1], { verified: true }),
  A('win', 'Победа', 'Выиграть сетевой заезд', '🏆', 'online', 80,
    s => [Math.min(1, s.online.wins), 1], { verified: true }),
  A('five-races', 'Пять заездов', 'Поучаствовать в 5 сетевых заездах', '🚦', 'online', 60,
    s => [s.online.races, 5], { verified: true }),
  A('five-wins', 'Пять побед', 'Выиграть 5 сетевых заездов', '👑', 'online', 140,
    s => [s.online.wins, 5], { verified: true }),
  A('full-grid', 'Полная сетка', 'Стартовать в заезде с 6 и более участниками', '👥', 'online', 70,
    s => [Math.min(1, s.online.fullGrid), 1], { verified: true }),
  A('tournament', 'Турнир', 'Принять участие в турнире на сайте', '🎖️', 'online', 50,
    s => [Math.min(1, s.online.tournaments), 1]),
  A('pair-race', 'Дуэль', 'Принять участие в парной гонке 1×1', '⚔️', 'online', 40,
    s => [Math.min(1, s.online.pair), 1]),
  A('comp-heat', 'Очный заезд', 'Принять участие в соревновании на компьютерах', '🏫', 'online', 60,
    s => [Math.min(1, s.online.compHeats), 1]),

  /* --- Серии и коллекция --- */
  A('flights-10', 'Десяток полётов', 'Завершить 10 полётов', '🛫', 'series', 40,
    s => [s.flights, 10]),
  A('flights-50', 'Пятьдесят полётов', 'Завершить 50 полётов', '✈️', 'series', 80,
    s => [s.flights, 50]),
  A('flights-100', 'Сотня', 'Завершить 100 полётов', '🚀', 'series', 130,
    s => [s.flights, 100]),
  A('gates-500', 'Пятьсот ворот', 'Пройти 500 целей и ворот', '🔗', 'series', 70,
    s => [s.gates, 500]),
  A('streak-7', 'Неделя в небе', 'Летать 7 дней подряд', '📆', 'series', 90,
    s => [s.streak.best, 7]),

  /* --- Скрытые --- */
  A('night-acro', 'Ночной пилотаж', 'Финишировать на ночной трассе в режиме Acro', '🌌', 'secret', 60,
    s => [Math.min(1, trackEntries(s).filter(([key, t]) => key.endsWith('|acro')
      && PILOT_NIGHT_TRACKS.includes(key.slice(0, key.indexOf('|')))).length), 1], { hidden: true }),
  A('stubborn', 'Упорный', 'Сделать 50 рестартов — и не сдаться', '🔁', 'secret', 20,
    s => [s.restarts, 50], { hidden: true }),
  A('all-modes', 'Обе ручки', 'Пройти одну и ту же трассу в Angle и в Acro', '🔀', 'secret', 40,
    s => {
      const byTrack = {};
      for (const [key, t] of trackEntries(s)) {
        const tr = key.slice(0, key.indexOf('|'));
        const mode = key.slice(key.indexOf('|') + 1);
        if (!byTrack[tr]) byTrack[tr] = {};
        byTrack[tr][mode] = true;
      }
      return [Object.values(byTrack).filter(m => m.angle && m.acro).length, 1];
    }, { hidden: true }),
  A('marathon-day', 'Марафон', 'Провести в воздухе 30 минут за всё время', '⏱️', 'secret', 50,
    s => [Math.floor(s.flightSec / 60), 30], { hidden: true }),
];

export const PILOT_ACHIEVEMENTS_BY_ID = Object.fromEntries(ACHIEVEMENTS.map(a => [a.id, a]));

/** Прогресс достижения: {cur, target, done}. */
export function pilotAchievementProgress(ach, stats) {
  let res = [0, 1];
  try {
    res = typeof ach.progress === 'function' ? ach.progress(stats || emptyPilotStats()) : [0, 1];
  } catch (_) {
    res = [0, 1];
  }
  const target = Math.max(1, Math.trunc(asNum(res && res[1], 1)));
  const cur = Math.max(0, Math.min(target, Math.trunc(asNum(res && res[0], 0))));
  return { cur, target, done: cur >= target };
}

function unlockAchievements(state, atMs) {
  const unlocked = [];
  for (const ach of ACHIEVEMENTS) {
    if (state.achievements[ach.id]) continue;
    if (!pilotAchievementProgress(ach, state.stats).done) continue;
    state.achievements[ach.id] = { at: atMs, seen: false, synced: false };
    const day = pilotDayKey(atMs);
    pilotAddDaily(state, day, ach.xp);
    unlocked.push({ id: ach.id, title: ach.title, icon: ach.icon, xp: ach.xp });
  }
  return unlocked;
}

/** Итог для интерфейса: единый вид события для стора/тостов. */
function finishEvent(state, atMs, ledger, unlocked, xpBase) {
  const day = pilotDayKey(atMs);
  let xp = Math.max(0, Math.round(Number(xpBase) || 0));
  for (const item of ledger) {
    if (!item) continue;
    const value = pilotLedgerXp(item);
    if (value <= 0) continue;
    pilotAddDaily(state, item.day || day, value);
    pilotPushPending(state, item);
    xp += value;
  }
  const extra = unlockAchievements(state, atMs);
  const achXp = extra.reduce((a, b) => a + b.xp, 0);
  return { xp: xp + achXp, baseXp: xp, unlocked: extra, ledger, day };
}

function touchStreak(state, day, ledger, atMs) {
  const st = state.stats.streak;
  if (st.lastDay === day) return;
  const yesterday = pilotDayAdd(day, -1);
  st.days = st.lastDay === yesterday ? Math.max(1, st.days + 1) : 1;
  st.lastDay = day;
  if (st.days > st.best) st.best = st.days;
  ledger.push({ kind: 'streak', ref: day, day });
  if (st.days % 7 === 0) ledger.push({ kind: 'streak_week', ref: day, day });
}

/**
 * Применить событие активности к состоянию (мутирует state).
 * Возвращает {xp, baseXp, day, ledger, unlocked}; xp — всё начисленное,
 * включая опыт открытых достижений.
 */
export function pilotApplyEvent(state, rawEvent, nowMs = Date.now()) {
  const ev = asObj(rawEvent);
  const kind = String(ev.kind || '');
  const atMs = Number.isFinite(Number(ev.at)) ? Number(ev.at) : nowMs;
  const day = pilotDayKey(atMs);
  const s = state.stats;
  const ledger = [];
  let base = 0;

  if (kind === 'map') {
    const id = String(ev.ref || '');
    if (!PILOT_LOCATIONS.includes(id)) return { xp: 0, baseXp: 0, day, ledger, unlocked: [] };
    if (!s.maps[id]) {
      s.maps[id] = true;
      ledger.push({ kind: 'map', ref: id, day });
    }
    return finishEvent(state, atMs, ledger, [], 0);
  }

  if (kind === 'lesson') {
    const id = String(ev.ref || '');
    if (!id) return { xp: 0, baseXp: 0, day, ledger, unlocked: [] };
    const mode = PILOT_MODES.includes(String(ev.mode || '')) ? String(ev.mode) : 'angle';
    const stars = clampInt(ev.stars, 0, 3, 1);
    const time = Math.max(0, asNum(ev.time, 0));
    const restarts = clampInt(ev.restarts, 0, 100000);
    const gateHits = clampInt(ev.gateHits, 0, 100000);
    const prev = s.levels[id] || null;
    const next = {
      done: true,
      stars: Math.max(prev ? prev.stars : 0, stars),
      best: prev && prev.best > 0 ? Math.min(prev.best, time || prev.best) : time,
      runs: (prev ? prev.runs : 0) + 1,
      clean: !!(prev && prev.clean) || restarts === 0,
      acro: !!(prev && prev.acro) || mode === 'acro',
    };
    s.levels[id] = next;
    s.flights += 1;
    s.gates += clampInt(ev.gates, 0, 1000);
    s.restarts += restarts;
    s.flightSec += time;
    if (ev.softLanding) s.style.softLanding = true;
    if (ev.lowBattery) s.style.lowBattery = true;
    if (ev.motorFail) s.style.motorFail = true;
    if (!prev) ledger.push({ kind: 'lesson', ref: id, day });
    if (restarts === 0) ledger.push({ kind: 'lesson_clean', ref: id, day });
    touchStreak(state, day, ledger, atMs);
    const res = finishEvent(state, atMs, ledger, [], base);
    res.baseXp = res.xp;
    return res;
  }

  if (kind === 'solo') {
    const track = String(ev.ref || '');
    if (!PILOT_TRACKS.includes(track)) return { xp: 0, baseXp: 0, day, ledger, unlocked: [] };
    const mode = PILOT_MODES.includes(String(ev.mode || '')) ? String(ev.mode) : 'angle';
    const key = track + '|' + mode;
    const stars = clampInt(ev.stars, 1, 3, 1);
    const time = Math.max(0, asNum(ev.time, 0));
    const restarts = clampInt(ev.restarts, 0, 100000);
    const gateHits = clampInt(ev.gateHits, 0, 100000);
    const prev = s.tracks[key] || null;
    const prevStars = prev ? prev.stars : 0;
    const clean = restarts === 0 && gateHits === 0;
    s.tracks[key] = {
      done: true,
      stars: Math.max(prevStars, stars),
      best: prev && prev.best > 0 ? Math.min(prev.best, time || prev.best) : time,
      runs: (prev ? prev.runs : 0) + 1,
      clean: !!(prev && prev.clean) || clean,
    };
    s.flights += 1;
    s.gates += clampInt(ev.gates, 0, 2000);
    s.restarts += restarts;
    s.flightSec += time;
    if (clean) {
      if (!(prev && prev.clean)) s.style.cleanRuns = Math.max(0, Math.trunc(asNum(s.style.cleanRuns))) + 1;
      s.style.cleanRun = true;
    }
    if (mode === 'acro') s.style.acroTrack = true;
    if (ev.softLanding) s.style.softLanding = true;
    if (ev.lowBattery) s.style.lowBattery = true;
    if (ev.motorFail) s.style.motorFail = true;
    for (let lv = prevStars + 1; lv <= Math.max(prevStars, stars); lv++) {
      if (lv >= 1 && lv <= 3) ledger.push({ kind: 'solo', ref: track, mode, level: lv, day });
    }
    touchStreak(state, day, ledger, atMs);
    const res = finishEvent(state, atMs, ledger, [], base);
    res.baseXp = res.xp;
    return res;
  }

  if (kind === 'race') {
    /* Сетевой заезд/турнир/соревнование. XP за соревновательные заезды
       сервер считает из архива; локально показываем оптимистично (в
       пределах дневного лимита), чтобы опыт обновлялся сразу. */
    const total = clampInt(ev.total, 0, 32);
    const place = clampInt(ev.place, 0, 32);
    const failed = !!ev.failed;
    const src = String(ev.source || 'net');
    const on = s.online;
    on.races += 1;
    if (total >= 2 && !failed && place >= 1) {
      if (place === 1) on.wins += 1;
      if (place <= 3) on.podiums += 1;
    }
    if (src === 'tournament' && ev.first) on.tournaments += 1;
    if (src === 'pair' && ev.first) on.pair += 1;
    if (src === 'comp' && ev.first) on.compHeats += 1;
    if (ev.rated) on.ratedRaces += 1;
    if (total >= 6) on.fullGrid = Math.max(1, on.fullGrid);
    s.flights += 1;
    s.flightSec += Math.max(0, asNum(ev.time, 0));
    touchStreak(state, day, ledger, atMs);
    let compXp = 0;
    if (total >= 2 && !failed && place >= 1 && place <= total) {
      const raw = PILOT_XP.raceBase
        + Math.round(PILOT_XP.racePlaceMax * (total - place) / Math.max(1, total - 1));
      const used = Math.max(0, Math.round(asNum(state.compDaily[day], 0)));
      const grant = Math.max(0, Math.min(PILOT_XP.raceDailyCap - used, raw));
      if (grant > 0) {
        state.compDaily[day] = used + grant;
        pilotAddDaily(state, day, grant);
        base += grant;
        compXp = grant;
      }
    } else if (total >= 1) {
      const used = Math.max(0, Math.round(asNum(state.compDaily[day], 0)));
      const grant = Math.max(0, Math.min(PILOT_XP.raceDailyCap - used, PILOT_XP.raceBase));
      if (grant > 0) {
        state.compDaily[day] = used + grant;
        pilotAddDaily(state, day, grant);
        base += grant;
        compXp = grant;
      }
    }
    const res = finishEvent(state, atMs, ledger, [], 0);
    /* finishEvent уже начислил ledger (streak) и достижения; compXp добавлен
       в dailyXp до вызова, поэтому вычтем его из xp-остатка только для
       возвращаемого значения. */
    res.xp += compXp;
    res.baseXp = res.xp;
    return res;
  }

  if (kind === 'free') {
    s.freeSec += Math.max(0, asNum(ev.timeSec, 0));
    s.flightSec += Math.max(0, asNum(ev.timeSec, 0));
    if (ev.distanceKm) s.distanceKm += Math.max(0, asNum(ev.distanceKm, 0));
    return { xp: 0, baseXp: 0, day, ledger, unlocked: unlockAchievements(state, atMs) };
  }

  return { xp: 0, baseXp: 0, day, ledger, unlocked: [] };
}

/** Переоценить достижения (после слияния с сервером/загрузки). */
export function pilotEvaluateAchievements(state, nowMs = Date.now()) {
  return unlockAchievements(state, nowMs);
}

/** Итоговая сводка для чипа на старте и «Лётной книжки». */
export function pilotSummary(state, nowMs = Date.now()) {
  const today = pilotDayKey(nowMs);
  const todayXp = Math.max(0, Math.round(asNum(state && state.dailyXp && state.dailyXp[today], 0)));
  const snap = state && state.rank && state.rank.day === today
    ? state.rank
    : pilotRankSnapshot(state && state.dailyXp, today);
  const info = pilotRankForXp(snap.windowXp);
  const forecast = pilotForecast(state, nowMs);
  const unlocked = Object.keys(state.achievements || {}).length;
  return {
    day: today,
    rank: info.rank,
    rankIndex: info.index,
    windowXp: snap.windowXp,
    todayXp,
    next: info.next,
    toNext: info.toNext,
    progress: info.progress,
    forecast,
    xpTotal: Object.values(state.dailyXp || {}).reduce((a, b) => a + (Number(b) || 0), 0),
    unlocked,
    totalAchievements: ACHIEVEMENTS.length,
    nextUpdateAt: pilotNextUpdateAt(nowMs),
  };
}

/**
 * Слияние серверного снимка с локальным состоянием (после sync/state).
 * Дневные корзины объединяются по максимуму (архивные начисления сервера
 * не теряются, локальные неподтверждённые — тоже), достижения — по union.
 */
export function pilotMergeServer(state, server, nowMs = Date.now()) {
  const srv = asObj(server);
  let changed = false;
  const daily = cleanDaily(srv.dailyXp);
  for (const [d, v] of Object.entries(daily)) {
    const cur = Math.max(0, Math.round(asNum(state.dailyXp[d], 0)));
    if (v > cur) {
      state.dailyXp[d] = v;
      changed = true;
    }
  }
  state.xpTotal = Object.values(state.dailyXp).reduce((a, b) => a + b, 0);
  const ach = asObj(srv.achievements);
  for (const id of Object.keys(ach)) {
    if (!PILOT_ACHIEVEMENTS_BY_ID[id]) continue;
    const raw = asObj(ach[id]);
    const at = asNum(raw.at, nowMs);
    if (!state.achievements[id]) {
      state.achievements[id] = { at, seen: true, synced: true };
      changed = true;
    } else if (!state.achievements[id].synced) {
      state.achievements[id].synced = true;
    }
  }
  if (srv.rank && /^\d{4}-\d{2}-\d{2}$/.test(String(srv.rank.day || ''))) {
    const windowXp = Math.max(0, Math.round(asNum(srv.rank.windowXp)));
    const info = pilotRankForXp(windowXp);
    const snapshot = {
      day: String(srv.rank.day), windowXp,
      index: info.index, rankId: info.rank.id, title: info.rank.title,
    };
    /* Серверный снимок дня авторитетнее локального расчёта. */
    if (!state.rank || state.rank.day !== snapshot.day || state.rank.windowXp !== snapshot.windowXp) {
      state.rank = snapshot;
      changed = true;
    }
  }
  if (srv.day) state.serverDay = String(srv.day);
  state.syncedAt = nowMs;
  const extra = unlockAchievements(state, nowMs);
  return { changed, unlocked: extra };
}
