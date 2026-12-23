'use strict';

/**
 * Архив результатов заездов и рейтинг Elo для LAN-релея.
 *
 * Файлы (в relay/data, вне git):
 *   results.json      — все завершённые заезды соревнований;
 *   sync-state.json   — какие записи уже отправлены на сайт;
 *   ratings.json      — снимок локального рейтинга (для диагностики).
 *
 * На сайт записи отправляются пачками на POST /api/results/ingest.php,
 * если задан FLY_SYNC_TOKEN (или файл data/sync-token). Без токена архив
 * и рейтинг работают локально.
 */

const fs = require('fs');
const path = require('path');
const replays = require('./replays');

const RATING_START = 1200;
const RATING_K = 24;
const RATING_PROV_K = 32;
const RATING_PROV_RACES = 5;
const RATING_MIN_PLAYERS = 2;
const POINTS = [25, 22, 20, 18, 16, 15];
const RECORD_TRACKS = [
  'utt1', 'utt2', 'utt5', 'utt4', 'forest', 'city', 'village',
  'quarry', 'port', 'alpine', 'metro', 'skyport', 'foundry',
  'city17', 'ravenholm',
];
const RECORD_DRONES = ['mini2', 'base', 'racing', 'hexa'];
const RECORD_MOTORS = ['0802', '2306', '2807'];
const RECORD_PROPS = ['2', '3', '5'];
const RECORD_BATTERIES = ['2s', '3s', '4s', '6s'];
function sanitizeChoice(list, v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  return list.includes(s) ? s : '';
}
function sanitizeDrone(v) { return sanitizeChoice(RECORD_DRONES, v); }
function sanitizeMotor(v) { return sanitizeChoice(RECORD_MOTORS, v); }
function sanitizeProp(v) { return sanitizeChoice(RECORD_PROPS, v); }
function sanitizeBattery(v) { return sanitizeChoice(RECORD_BATTERIES, v); }
/* Значения сборки по умолчанию для старых записей без параметров. */
const RELAY_DEFAULT_BUILD = { model: 'mini2', motor: '2306', prop: '3', battery: '4s' };
const KIND_PRIORITY = { rated: 3, training: 2, solo: 1 };
const SYNC_INTERVAL_MS = 30000;
const SYNC_BATCH = 25;
/* Предохранитель от безграничного роста архива (в т.ч. при спаме
   race_result): старые события вытесняются, рейтинг пересчитывается. */
const ARCHIVE_MAX_EVENTS = 10000;
const ARCHIVE_SAVE_MS = 300;   // пакетная запись вместо перезаписи на событие
/* Пределы трасс для проверки одиночных результатов: минута/звёзды не могут
   приходить от клиента — иначе «рекорд» ставится правкой запроса.
   Значения сверяются с LEVELS в public/app.js через tools/check-levels.mjs. */
const RACE_LIMITS = {
  utt1:      { star3: 40,  star2: 50,  timeLimit: 75,  gates: 10 },
  utt2:      { star3: 27,  star2: 34,  timeLimit: 50,  gates: 8 },
  utt5:      { star3: 23,  star2: 29,  timeLimit: 45,  gates: 9 },
  utt4:      { star3: 36,  star2: 45,  timeLimit: 70,  gates: 9 },
  forest:    { star3: 126, star2: 158, timeLimit: 240, gates: 40 },
  city:      { star3: 122, star2: 152, timeLimit: 235, gates: 40 },
  village:   { star3: 118, star2: 147, timeLimit: 225, gates: 40 },
  quarry:    { star3: 116, star2: 145, timeLimit: 220, gates: 40 },
  port:      { star3: 115, star2: 144, timeLimit: 220, gates: 40 },
  alpine:    { star3: 131, star2: 164, timeLimit: 250, gates: 40 },
  metro:     { star3: 142, star2: 177, timeLimit: 270, gates: 40 },
  skyport:   { star3: 134, star2: 167, timeLimit: 255, gates: 40 },
  foundry:   { star3: 162, star2: 202, timeLimit: 310, gates: 40 },
  city17:    { star3: 155, star2: 195, timeLimit: 270, gates: 40 },
  ravenholm: { star3: 195, star2: 240, timeLimit: 360, gates: 40 },
};
function raceGateCount(track) {
  const lim = RACE_LIMITS[track];
  return lim ? Number(lim.gates) || 0 : 0;
}
/* Половина норматива трёх звёзд — заведомо недостижимое время, но грубые
   подделки (3 с на «Равенхольме») отсекает. */
function raceMinTime(track) {
  const lim = RACE_LIMITS[track];
  return lim ? Math.round(lim.star3 * 50) / 100 : 0;
}
function starsForTime(track, time) {
  const lim = RACE_LIMITS[track];
  if (!lim) return 1;
  if (time < lim.star3) return 3;
  if (time < lim.star2) return 2;
  return 1;
}

/**
 * Проверить время финиша по нормативам трассы: не быстрее «половины
 * норматива трёх звёзд», не больше лимита (+5 с) и не больше общего
 * времени заезда (+1 с). Возвращает fin или null (некорректно).
 *
 * Те же границы проверяют solo (server/api/results/solo.php) и отчёт
 * сайта (report.php), но релейный путь (comp/race_result) идёт мимо них,
 * поэтому проверка нужна и здесь, и в ingest.php.
 */
function validateFinishTime(track, time, rawFin) {
  const t = Math.max(0, Math.min(3600, Number(time) || 0));
  let fin;
  if (rawFin == null || rawFin === '') fin = t;
  else fin = Number(rawFin);
  if (!Number.isFinite(fin)) fin = t;
  const lim = RACE_LIMITS[track];
  const minFin = lim ? raceMinTime(track) : 0;
  const maxFin = lim ? lim.timeLimit + 5 : 3605;
  if (fin < minFin || fin > maxFin || fin > t + 1.0) return null;
  return fin;
}

const state = {
  dataDir: '',
  syncUrl: '',
  syncToken: '',
  archive: { version: 1, updatedAt: 0, events: [] },
  eventKeys: new Set(),
  pending: new Set(),
  /* Ключи, которые сервер отверг по существу (старая физика, битая трасса):
     повторять их бессмысленно, иначе они навсегда загораживают очередь. */
  dead: new Set(),
  ratings: new Map(),
  solo: new Map(),
  soloUpdatedAt: 0,
  minTs: 0,
  syncBusy: false,
  syncTimer: null,
  syncInterval: null,
  soloSaveTimer: null,
  archiveSaveTimer: null,
  lastSyncAt: 0,
  lastSyncOk: false,
  lastSyncError: '',
};

function filePath(name) {
  return path.join(state.dataDir, name);
}

function readJson(file, fallback) {
  const parse = (f) => {
    const text = fs.readFileSync(f, 'utf8');
    if (!text.trim()) throw new Error('empty file');
    return JSON.parse(text);
  };
  /* Сначала основной файл, затем .tmp: прерванная запись могла оставить
     целый .tmp, а основной — отсутствующим или обрезанным. */
  for (const candidate of [file, file + '.tmp']) {
    try {
      if (!fs.existsSync(candidate)) continue;
      return parse(candidate);
    } catch (err) {
      if (String(err && err.message || '') !== 'empty file') {
        console.warn('[results] read failed:', candidate, err && err.message ? err.message : err);
      }
    }
  }
  return fallback;
}

function writeJsonAtomic(file, data) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
    try {
      fs.renameSync(tmp, file);
    } catch (_) {
      /* Не удаляем цель: на Windows rename падает, если файл на миг открыт
         (антивирус/OneDrive), и rmSync мог оставить без results.json весь
         сезон. Копируем поверх; .tmp остаётся для восстановления, если и
         копирование не удалось. */
      fs.copyFileSync(tmp, file);
      try { fs.unlinkSync(tmp); } catch (__) {}
    }
    return true;
  } catch (err) {
    console.warn('[results] write failed:', file, err && err.message ? err.message : err);
    return false;
  }
}

function validEvent(e) {
  return !!(e && typeof e === 'object'
    && typeof e.key === 'string' && e.key.length > 0 && e.key.length <= 160
    && Array.isArray(e.rows));
}

function normalizeEvent(e) {
  const rawRows = Array.isArray(e.rows) ? e.rows.slice(0, 64) : [];
  const sanitizers = {
    model: sanitizeDrone,
    motor: sanitizeMotor,
    prop: sanitizeProp,
    battery: sanitizeBattery,
  };
  const eventBuild = {};
  const rowBuild = {};
  for (const [field, sanitize] of Object.entries(sanitizers)) {
    const vals = rawRows.map((r) => sanitize(r && r[field]));
    const uniq = new Set(vals.filter(Boolean));
    let value = sanitize(e[field]);
    if (!value && uniq.size === 1) value = [...uniq][0];
    if (!value && uniq.size === 0) value = RELAY_DEFAULT_BUILD[field];
    eventBuild[field] = value;
    rowBuild[field] = vals.map((v) => v || value);
  }
  return {
    key: String(e.key).slice(0, 160),
    source: String(e.source || 'comp').slice(0, 20),
    compId: String(e.compId || '').slice(0, 80),
    roomId: Number(e.roomId) || 0,
    title: String(e.title || '').slice(0, 80),
    classId: String(e.classId || '').slice(0, 40),
    className: String(e.className || '').slice(0, 60),
    track: String(e.track || '').slice(0, 20),
    mode: e.mode === 'acro' ? 'acro' : 'angle',
    model: eventBuild.model,
    motor: eventBuild.motor,
    prop: eventBuild.prop,
    battery: eventBuild.battery,
    format: ['heats', 'olympic', 'points', 'race'].includes(e.format) ? e.format : 'heats',
    rated: !!e.rated,
    unverified: !!e.unverified,
    heatId: Number(e.heatId) || 0,
    round: Number(e.round) || 0,
    label: String(e.label || '').slice(0, 40),
    finishedAt: Number(e.finishedAt) || Date.now(),
    reason: String(e.reason || '').slice(0, 40),
    rows: rawRows.map((r, i) => ({
      user_id: Number(r && (r.user_id != null ? r.user_id : r.sid)) || 0,
      name: String((r && r.name) || '').slice(0, 60),
      class_name: String((r && (r.class_name != null ? r.class_name : r.className)) || '').slice(0, 60),
      place: Number(r && r.place) || 0,
      fin: r && r.fin != null && Number.isFinite(Number(r.fin)) ? Number(r.fin) : null,
      time: Number(r && r.time) || 0,
      prog: Math.max(0, Math.min(1000, Number(r && r.prog) || 0)),
      done: !!(r && r.done),
      failed: !!(r && r.failed),
      dns: !!(r && r.dns),
      points: Number(r && r.points) || 0,
      model: rowBuild.model[i],
      motor: rowBuild.motor[i],
      prop: rowBuild.prop[i],
      battery: rowBuild.battery[i],
    })),
  };
}

function saveArchive() {
  state.archive.updatedAt = Date.now();
  return writeJsonAtomic(filePath('results.json'), state.archive);
}

/* Перезапись всего архива на каждое событие — дорого (десятки событий в
   секунду при спаме). Пишем пакетом; перед выходом вызывается flushArchive. */
function scheduleArchiveSave() {
  if (state.archiveSaveTimer) return;
  state.archiveSaveTimer = setTimeout(() => {
    state.archiveSaveTimer = null;
    saveArchive();
  }, ARCHIVE_SAVE_MS);
  state.archiveSaveTimer.unref?.();
}
function flushArchive() {
  if (state.archiveSaveTimer) {
    clearTimeout(state.archiveSaveTimer);
    state.archiveSaveTimer = null;
  }
  return saveArchive();
}

function saveSyncState() {
  return writeJsonAtomic(filePath('sync-state.json'), {
    version: 1,
    pending: [...state.pending],
    dead: [...state.dead],
    lastSyncAt: state.lastSyncAt,
    lastSyncOk: state.lastSyncOk,
    lastSyncError: state.lastSyncError,
  });
}

function saveRatingsSnapshot() {
  writeJsonAtomic(filePath('ratings.json'), {
    version: 1,
    updatedAt: Date.now(),
    provisionalRaces: RATING_PROV_RACES,
    ratings: leaderboard(200),
  });
}

function soloKey(name, track, mode, model, motor, prop, battery) {
  return [
    String(name).trim().toLowerCase(), track, mode,
    sanitizeDrone(model), sanitizeMotor(motor), sanitizeProp(prop), sanitizeBattery(battery),
  ].join('|');
}

function saveSolo() {
  const updatedAt = Date.now();
  const ok = writeJsonAtomic(filePath('solo.json'), {
    version: 1,
    updatedAt,
    records: [...state.solo.values()],
  });
  if (ok) state.soloUpdatedAt = updatedAt;
  return ok;
}
function flushSolo() {
  if (state.soloSaveTimer) {
    clearTimeout(state.soloSaveTimer);
    state.soloSaveTimer = null;
  }
  return saveSolo();
}
function flushAll() {
  return {
    archive: flushArchive(),
    solo: flushSolo(),
    sync: saveSyncState(),
  };
}

/* Личный рекорд одиночного полёта на LAN-рееле. Ученик не авторизован,
   поэтому личность — имя, введённое в клиенте; для учебной доски этого
   достаточно. Хранится лучшее время на трассу/режим и число попыток. */
function scheduleSoloSave() {
  if (state.soloSaveTimer) return;
  state.soloSaveTimer = setTimeout(() => {
    state.soloSaveTimer = null;
    saveSolo();
  }, 1500);
  state.soloSaveTimer.unref?.();
}
function archiveSoloResult(data) {
  if (!data || typeof data !== 'object') return false;
  const name = String(data.name || '').trim().slice(0, 60);
  const track = String(data.track || '');
  const mode = data.mode === 'acro' ? 'acro' : 'angle';
  const model = sanitizeDrone(data.model) || RELAY_DEFAULT_BUILD.model;
  const motor = sanitizeMotor(data.motor) || RELAY_DEFAULT_BUILD.motor;
  const prop = sanitizeProp(data.prop) || RELAY_DEFAULT_BUILD.prop;
  const battery = sanitizeBattery(data.battery) || RELAY_DEFAULT_BUILD.battery;
  const time = Number(data.time);
  const lim = RACE_LIMITS[track];
  if (!name || !RECORD_TRACKS.includes(track) || !lim) return false;
  if (!Number.isFinite(time) || time <= 0 || time > lim.timeLimit + 5) return false;
  /* Время вдвое быстрее норматива трёх звёзд недостижимо: отсекает подделку
     запроса (на релее личность — просто имя). Звёзды считаем сами. */
  if (time < raceMinTime(track)) return false;
  const key = soloKey(name, track, mode, model, motor, prop, battery);
  const now = Date.now();
  const rec = state.solo.get(key) || {
    name,
    class_name: '',
    track,
    mode,
    model,
    motor,
    prop,
    battery,
    time,
    stars: starsForTime(track, time),
    attempts: 0,
    best_at: now,
    last_at: now,
  };
  rec.name = name;
  rec.attempts += 1;
  rec.last_at = now;
  /* Строгое улучшение — та же семантика, что в PHP flyResultsSoloUpsert
     (RES-01 / BE-04): допуск 0.005 оставлял старые звёзды при новом времени. */
  if (time < rec.time) {
    rec.time = time;
    rec.stars = starsForTime(track, time);
    rec.best_at = now;
  }
  state.solo.set(key, rec);
  state.soloUpdatedAt = now;
  scheduleSoloSave();
  return true;
}

function rowScore(a, b) {
  const af = !!a.failed;
  const bf = !!b.failed;
  if (af && bf) return 0.5;
  if (af) return 0;
  if (bf) return 1;
  const ap = Number(a.place) || 0;
  const bp = Number(b.place) || 0;
  if (ap > 0 && bp > 0) return ap < bp ? 1 : (ap > bp ? 0 : 0.5);
  return 0.5;
}

function rebuildRatings() {
  const map = new Map();
  const events = state.archive.events
    .filter((e) => e && e.rated && Array.isArray(e.rows)
      && e.rows.length >= RATING_MIN_PLAYERS
      && e.rows.some((r) => r && r.done && !r.failed))
    .slice()
    .sort((a, b) => (a.finishedAt - b.finishedAt) || String(a.key).localeCompare(String(b.key)));

  for (const event of events) {
    const rows = event.rows
      .filter((r) => Number(r.user_id) > 0)
      .slice()
      .sort((a, b) => (a.place || 99) - (b.place || 99));
    if (rows.length < RATING_MIN_PLAYERS) continue;
    const entries = rows.map((r) => {
      const id = Number(r.user_id);
      let rec = map.get(id);
      if (!rec) {
        rec = {
          user_id: id,
          name: r.name || ('Ученик ' + id),
          class_name: r.class_name || event.className || '',
          rating: RATING_START,
          races: 0,
          wins: 0,
          podiums: 0,
          place_sum: 0,
          finishes: 0,
          last_event_at: 0,
        };
        map.set(id, rec);
      }
      if (r.name) rec.name = r.name;
      if (r.class_name) rec.class_name = r.class_name;
      return { row: r, rec, delta: 0 };
    });

    const n = entries.length;
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const a = entries[i];
        const b = entries[j];
        const expectedA = 1 / (1 + Math.pow(10, (b.rec.rating - a.rec.rating) / 400));
        const scoreA = rowScore(a.row, b.row);
        const kA = a.rec.races < RATING_PROV_RACES ? RATING_PROV_K : RATING_K;
        const kB = b.rec.races < RATING_PROV_RACES ? RATING_PROV_K : RATING_K;
        a.delta += (kA / (n - 1)) * (scoreA - expectedA);
        b.delta += (kB / (n - 1)) * ((1 - scoreA) - (1 - expectedA));
      }
    }

    for (const ent of entries) {
      const rec = ent.rec;
      rec.rating = Math.round((rec.rating + ent.delta) * 10) / 10;
      rec.races += 1;
      const place = Number(ent.row.place) || 0;
      if (!ent.row.failed && place > 0) {
        rec.place_sum += place;
        rec.finishes = (rec.finishes || 0) + 1;
        if (place === 1) rec.wins += 1;
        if (place <= 3) rec.podiums += 1;
      }
      rec.last_event_at = Math.max(rec.last_event_at, event.finishedAt || 0);
    }
  }

  state.ratings = map;
  saveRatingsSnapshot();
  return map;
}

/* ─── ссылки на 3D-повторы заездов ───────────────────────────────────────
   Повтор относится к заезду по ключу события: соревнования — comp:<id>:<heat>,
   сетевые комнаты релея — lan:<roomId>:<raceKey>. Если на один заезд есть
   несколько записей, показываем самый свежий повтор. */
function replayEventIndex() {
  const map = new Map();
  let list = [];
  try {
    list = replays.list({ limit: 500 }) || [];
  } catch (_) {
    list = [];
  }
  list.slice().sort((a, b) => (Number(b.startedAt) - Number(a.startedAt))
    || String(b.id).localeCompare(String(a.id))).forEach((rec) => {
    if (!rec || !rec.id) return;
    const keys = [];
    if (rec.compId && Number(rec.heatId) > 0) {
      keys.push('comp:' + rec.compId + ':' + Number(rec.heatId));
    }
    if (Number(rec.roomId) > 0 && rec.raceKey) {
      keys.push('lan:' + Number(rec.roomId) + ':' + rec.raceKey);
    }
    for (const key of keys) {
      if (!map.has(key)) map.set(key, String(rec.id));
    }
  });
  return map;
}

function latestReplayByUser(userIds) {
  const out = new Map();
  const wanted = new Set((userIds || []).map((id) => Number(id) || 0).filter((id) => id > 0));
  if (!wanted.size) return out;
  const index = replayEventIndex();
  if (!index.size) return out;
  const events = state.archive.events.slice().sort((a, b) =>
    ((Number(b.finishedAt) || 0) - (Number(a.finishedAt) || 0))
    || String(b.key).localeCompare(String(a.key)));
  for (const event of events) {
    const rid = index.get(String(event && event.key));
    if (!rid) continue;
    for (const row of (event.rows || [])) {
      const uid = Number(row && row.user_id) || 0;
      if (!wanted.has(uid)) continue;
      out.set(uid, rid);
      wanted.delete(uid);
      if (!wanted.size) return out;
    }
  }
  return out;
}

function leaderboard(limit) {
  const rows = [...state.ratings.values()]
    .sort((a, b) => (b.rating - a.rating) || (b.races - a.races) || (b.wins - a.wins)
      || String(a.name).localeCompare(String(b.name), 'ru'))
    .slice(0, Math.max(1, Number(limit) || 50));
  const lastReplays = latestReplayByUser(rows.map((r) => r.user_id));
  return rows.map((r, i) => ({
    rank: i + 1,
    user_id: r.user_id,
    name: r.name,
    class_name: r.class_name,
    rating: Math.round(r.rating),
    races: r.races,
    wins: r.wins,
    podiums: r.podiums,
    avg_place: r.finishes
      ? Math.round((r.place_sum / r.finishes) * 10) / 10
      : (r.races ? Math.round((r.place_sum / r.races) * 10) / 10 : 0),
    provisional: r.races < RATING_PROV_RACES,
    last_event_at: r.last_event_at,
    lastReplayId: lastReplays.get(Number(r.user_id)) || '',
  }));
}

function ratingFor(sid) {
  return state.ratings.get(Number(sid)) || null;
}

function history(limit) {
  const index = replayEventIndex();
  return state.archive.events
    .slice()
    .sort((a, b) => (b.finishedAt - a.finishedAt) || String(b.key).localeCompare(String(a.key)))
    .slice(0, Math.max(1, Number(limit) || 30))
    .map((e) => Object.assign({}, e, { replayId: index.get(String(e.key)) || '' }));
}

function shouldRate(event, reason) {
  if (!event || !event.rated) return false;
  if (reason === 'closed') return false;   // брошенный заезд не меняет рейтинг
  /* Рейтинговый заезд без единого финиша (все DNS/DNF) — не результат:
     иначе Elo «дрейфует» к среднему, а всем участникам растёт races (RAT-01). */
  return event.rows.length >= RATING_MIN_PLAYERS
    && event.rows.some((r) => r && r.done && !r.failed);
}

function pointsForPlace(place) {
  const p = Math.max(1, Math.round(Number(place) || 99));
  return POINTS[p - 1] != null ? POINTS[p - 1] : 0;
}

function studentOf(comp, sid) {
  if (!comp) return null;
  const id = Number(sid);
  return (Array.isArray(comp.students)
    ? comp.students.find((s) => Number(s.id) === id)
    : null)
    || (Array.isArray(comp.removedStudents)
      ? comp.removedStudents.find((s) => Number(s.id) === id)
      : null)
    || null;
}

function makeEvent(comp, heat, opts) {
  const reason = (opts && opts.reason) || 'admin';
  const rows = (opts && opts.rows) ? opts.rows : (heat.results || []).map((r) => {
    const st = studentOf(comp, r.sid) || {};
    return {
      user_id: Number(r.sid) || 0,
      name: st.name || ('Ученик ' + r.sid),
      class_name: st.className || comp.className || '',
      place: Number(r.place) || 0,
      fin: r.fin == null ? null : Number(r.fin),
      time: Number(r.time) || 0,
      prog: Number(r.prog) || 0,
      done: !!r.done,
      failed: !!r.failed,
      dns: !!r.dns,
      points: r.failed ? 0 : pointsForPlace(r.place),
    };
  });
  return normalizeEvent({
    key: 'comp:' + comp.id + ':' + heat.id,
    source: 'comp',
    compId: comp.id,
    title: comp.title,
    classId: comp.classId,
    className: comp.className,
    track: heat.track || comp.track,
    mode: comp.mode,
    model: sanitizeDrone(comp.model) || 'mini2',
    motor: sanitizeMotor(comp.motor) || '2306',
    prop: sanitizeProp(comp.prop) || '3',
    battery: sanitizeBattery(comp.battery) || '4s',
    format: comp.format,
    rated: shouldRate({ rated: comp.rated, rows }, reason),
    heatId: heat.id,
    round: heat.round,
    label: heat.label,
    finishedAt: heat.finishedAt || Date.now(),
    reason,
    rows,
  });
}

function addEvent(event, localOnly) {
  if (!validEvent(event)) return false;
  if (state.minTs > 0 && (Number(event.finishedAt) || 0) < state.minTs) return false;
  if (state.eventKeys.has(event.key)) return false;
  /* Заезд только из локально добавленных участников (user_id <= 0) сайт
     принять не сможет: держим его только в локальном архиве. */
  const local = !!localOnly || !event.rows.some((r) => Number(r.user_id) > 0);
  state.eventKeys.add(event.key);
  state.archive.events.push(event);
  if (state.archive.events.length > ARCHIVE_MAX_EVENTS) {
    /* Сначала вытесняем только уже синхронизированные события. Потерять
       pending-очередь из-за retention нельзя: после долгого offline она
       никогда не доедет до центрального архива. */
    let extra = state.archive.events.length - ARCHIVE_MAX_EVENTS;
    const dropped = [];
    for (let i = 0; i < state.archive.events.length && extra > 0;) {
      const candidate = state.archive.events[i];
      if (state.pending.has(candidate.key)) {
        i += 1;
        continue;
      }
      dropped.push(candidate);
      state.archive.events.splice(i, 1);
      extra -= 1;
    }
    if (dropped.length) {
      console.warn('[results] archive cap reached: dropped', dropped.length, 'synced events');
      state.eventKeys = new Set(state.archive.events.map((e) => e.key));
      for (const key of [...state.dead]) {
        if (!state.eventKeys.has(key)) state.dead.delete(key);
      }
    }
    if (state.archive.events.length > ARCHIVE_MAX_EVENTS) {
      console.warn('[results] archive cap exceeded by unsynced events:',
        state.archive.events.length - ARCHIVE_MAX_EVENTS);
    }
  }
  if (!local && !state.dead.has(event.key)) state.pending.add(event.key);
  scheduleArchiveSave();
  rebuildRatings();
  if (!local) saveSyncState();
  if (!local) scheduleSync(1500);
  return true;
}

/* Удалить результаты, полученные до смены физики, и запомнить границу,
   чтобы старый competition.json/повторная архивация не вернули их. */
function purgeBefore(ts) {
  ts = Number(ts) || 0;
  if (!(ts > 0)) return null;
  /* На релее finishedAt/best_at в миллисекундах; cutoff принимаем в секундах. */
  const cutoffMs = ts < 1e12 ? ts * 1000 : ts;
  const before = state.archive.events.length;
  const removedKeys = [];
  state.archive.events = state.archive.events.filter((e) => {
    const keep = (Number(e.finishedAt) || 0) >= cutoffMs;
    if (!keep) removedKeys.push(e.key);
    return keep;
  });
  const removed = before - state.archive.events.length;
  state.eventKeys = new Set(state.archive.events.map((e) => e.key));
  for (const key of [...state.pending]) {
    if (!state.eventKeys.has(key)) state.pending.delete(key);
  }
  /* Ключи удалённых событий не должны висеть в dead и занимать лимит. */
  for (const key of removedKeys) state.dead.delete(key);
  let soloRemoved = 0;
  for (const [key, rec] of [...state.solo.entries()]) {
    if ((Number(rec.best_at) || 0) < cutoffMs) {
      state.solo.delete(key);
      soloRemoved += 1;
    }
  }
  if (cutoffMs >= state.minTs) {
    state.minTs = Math.max(state.minTs, cutoffMs);
    try {
      fs.writeFileSync(filePath('min_finished_at'), String(state.minTs), 'utf8');
    } catch (err) {
      console.warn('[results] min_finished_at write failed:', err && err.message ? err.message : err);
    }
  }
  saveArchive();
  saveSyncState();
  rebuildRatings();
  if (soloRemoved) saveSolo();
  return {
    removed,
    soloRemoved,
    remaining: state.archive.events.length,
    minTs: state.minTs,
  };
}

function archiveCompHeat(comp, heat, reason) {
  if (!comp || !heat || !Array.isArray(heat.results) || !heat.results.length) return false;
  return addEvent(makeEvent(comp, heat, { reason: reason || heat.finishReason || 'admin' }));
}

/* Итог сетевой гонки на LAN-рееле: тренировочная запись только для
   локальной истории (без auth ID и без влияния на рейтинг). */
function archiveNetEvent(data) {
  if (!data || typeof data !== 'object') return false;
  const roomId = Number(data.roomId) || 0;
  const raceKey = String(data.raceKey || '').replace(/[^A-Za-z0-9:_\-.]/g, '').slice(0, 80);
  if (roomId <= 0 || !raceKey) return false;
  const track = String(data.track || '').slice(0, 20);
  const lim = RACE_LIMITS[track] || null;
  const rows = (Array.isArray(data.rows) ? data.rows : []).map((r) => ({
    user_id: Number(r && r.user_id) || 0,
    name: String((r && r.name) || '').slice(0, 60),
    class_name: '',
    place: Number(r && r.place) || 0,
    fin: r && r.fin != null ? Number(r.fin) : null,
    time: Number(r && r.time) || 0,
    prog: Number(r && r.prog) || 0,
    done: !!(r && r.done),
    failed: !!(r && r.failed),
    dns: !!(r && r.dns),
    points: 0,
    model: sanitizeDrone(r && r.model),
    motor: sanitizeMotor(r && r.motor),
    prop: sanitizeProp(r && r.prop),
    battery: sanitizeBattery(r && r.battery),
  })).filter((r) => r.name || r.user_id);
  /* Время финиша проверяем теми же нормативами, что и solo: иначе хост
     комнаты мог прислать 0.1 с и возглавить локальную доску рекордов. */
  if (lim) {
    for (const row of rows) {
      if (!row.done) continue;
      const fin = validateFinishTime(track, row.time, row.fin);
      row.fin = fin;
      if (fin === null || (Number(lim.gates) > 0 && Number(row.prog) < Number(lim.gates))) {
        row.done = false;
        row.failed = true;
      }
    }
  }
  if (rows.length < 2) return false;
  return addEvent(normalizeEvent({
    key: 'lan:' + roomId + ':' + raceKey,
    source: 'lan',
    roomId,
    title: String(data.title || 'Сетевая гонка').slice(0, 80),
    track,
    mode: data.mode === 'acro' ? 'acro' : 'angle',
    model: sanitizeDrone(data.model),
    motor: sanitizeMotor(data.motor),
    prop: sanitizeProp(data.prop),
    battery: sanitizeBattery(data.battery),
    format: 'race',
    unverified: true,
    rated: false,
    label: 'Сетевая гонка',
    finishedAt: Date.now(),
    reason: 'finish',
    rows,
  }), true);
}

function archiveAllDone(comp) {
  if (!comp || !Array.isArray(comp.rounds)) return;
  let changed = false;
  for (const round of comp.rounds) {
    for (const heat of round.heats || []) {
      if (heat.status === 'done' && heat.results && heat.results.length) {
        if (archiveCompHeat(comp, heat, heat.finishReason || 'done')) changed = true;
      }
    }
  }
  return changed;
}

function archiveInterrupted(comp, reason) {
  if (!comp) return false;
  const heats = [];
  for (const round of comp.rounds || []) {
    for (const heat of round.heats || []) {
      if (heat.status === 'running') heats.push({ heat, round });
    }
  }
  let changed = false;
  for (const { heat, round } of heats) {
    const live = heat.live || {};
    const participants = (heat.participants || []).slice();
    const rows = participants.map((sid) => {
      const rec = live[sid] || {};
      const st = studentOf(comp, sid) || {};
      return {
        user_id: Number(sid) || 0,
        name: st.name || ('Ученик ' + sid),
        class_name: st.className || comp.className || '',
        place: 0,
        fin: rec.fin != null ? Number(rec.fin) : null,
        time: Number(rec.time) || 0,
        prog: Math.max(0, Math.min(1000, Number(rec.prog) || 0)),
        done: !!rec.done,
        failed: !rec.done,
        points: 0,
      };
    }).sort((a, b) => {
      if (a.done !== b.done) return a.done ? -1 : 1;
      return (b.prog - a.prog) || (a.time - b.time);
    });
    rows.forEach((r, i) => { r.place = i + 1; });
    const event = normalizeEvent({
      key: 'comp:' + comp.id + ':' + heat.id,
      source: 'comp',
      compId: comp.id,
      title: comp.title,
      classId: comp.classId,
      className: comp.className,
      track: heat.track || comp.track,
      mode: comp.mode,
      model: sanitizeDrone(comp.model) || 'mini2',
      motor: sanitizeMotor(comp.motor) || '2306',
      prop: sanitizeProp(comp.prop) || '3',
      battery: sanitizeBattery(comp.battery) || '4s',
      format: comp.format,
      rated: false,
      heatId: heat.id,
      round: round.index,
      label: heat.label,
      finishedAt: Date.now(),
      reason: reason || 'closed',
      rows,
    });
    if (addEvent(event)) changed = true;
  }
  return changed;
}

function syncConfigured() {
  return !!(state.syncToken && state.syncUrl);
}

function syncStatus() {
  return {
    configured: syncConfigured(),
    pending: state.pending.size,
    rejected: state.dead.size,
    total: state.archive.events.length,
    lastSyncAt: state.lastSyncAt,
    lastSyncOk: state.lastSyncOk,
    lastSyncError: state.lastSyncError,
  };
}
/* Отклонённое событие запоминаем навсегда, но не даём файлу состояния расти
   бесконечно: держим последние 2000 ключей. */
function markDeadKey(key) {
  state.dead.add(key);
  while (state.dead.size > 2000) {
    const first = state.dead.values().next().value;
    if (first === undefined) break;
    state.dead.delete(first);
  }
}

function scheduleSync(delay) {
  if (!syncConfigured()) return;
  if (state.syncTimer) clearTimeout(state.syncTimer);
  state.syncTimer = setTimeout(() => { trySync(); }, Math.max(500, Number(delay) || 1000));
}

async function trySync() {
  if (!syncConfigured() || state.syncBusy) return;
  const events = state.archive.events
    .filter((e) => state.pending.has(e.key))
    .slice(0, SYNC_BATCH);
  if (!events.length) return;
  state.syncBusy = true;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const url = state.syncUrl.replace(/\/+$/, '') + '/api/results/ingest.php';
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + state.syncToken,
        'X-Fly-Sync-Token': state.syncToken,
      },
      body: JSON.stringify({ events }),
      signal: controller.signal,
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) {}
    if (!res.ok) {
      throw new Error('HTTP ' + res.status + (data && data.error ? ': ' + data.error : ''));
    }
    if (!data || typeof data !== 'object'
      || !Array.isArray(data.accepted) || !Array.isArray(data.duplicates)
      || !Array.isArray(data.errors)) {
      throw new Error('Некорректный ответ sync: ожидались accepted/duplicates/errors');
    }
    const sentKeys = new Set(events.map((e) => String(e.key)));
    const listedKeys = new Set();
    for (const key of data.accepted.concat(data.duplicates)) listedKeys.add(String(key));
    for (const item of data.errors) {
      if (item && item.key) listedKeys.add(String(item.key));
    }
    const unaccounted = [...sentKeys].filter((key) => !listedKeys.has(key));
    if (unaccounted.length) {
      throw new Error('Sync не подтвердил ' + unaccounted.length + ' событий');
    }
    const accepted = data.accepted;
    const duplicates = data.duplicates;
    for (const key of accepted.concat(duplicates)) {
      const k = String(key);
      state.pending.delete(k);
      state.dead.delete(k);
    }
    /* Сервер может ответить 200 и перечислить отклонённые события (старая
       физика, битая трасса). Раньше такие ключи оставались в pending навсегда
       и вместе с собой блокировали всю очередь, а текст ошибки сразу затирался. */
    const rejected = [];
    const errors = Array.isArray(data && data.errors) ? data.errors : [];
    for (const item of errors) {
      if (!item || !item.key) continue;
      const k = String(item.key);
      state.pending.delete(k);
      markDeadKey(k);
      rejected.push(k + ': ' + String(item.error || 'rejected'));
    }
    state.lastSyncAt = Date.now();
    state.lastSyncOk = true;
    state.lastSyncError = rejected.length
      ? ('отклонено ' + rejected.length + ' — ' + rejected.slice(0, 3).join('; '))
      : '';
    saveSyncState();
    /* Не ждём 30-секундный интервал, если в очереди остался следующий батч. */
    if (state.pending.size) scheduleSync(700);
  } catch (err) {
    state.lastSyncAt = Date.now();
    state.lastSyncOk = false;
    state.lastSyncError = err && err.message ? err.message : String(err);
    saveSyncState();
  } finally {
    clearTimeout(timer);
    state.syncBusy = false;
  }
}

function initResults(opts) {
  /* Повторная инициализация (тесты, переключение каталога) не должна
     оставлять таймеры/интервалы от прошлого каталога (TST-02). */
  if (state.syncTimer) { clearTimeout(state.syncTimer); state.syncTimer = null; }
  if (state.soloSaveTimer) { clearTimeout(state.soloSaveTimer); state.soloSaveTimer = null; }
  if (state.archiveSaveTimer) { clearTimeout(state.archiveSaveTimer); state.archiveSaveTimer = null; }
  if (state.syncInterval) { clearInterval(state.syncInterval); state.syncInterval = null; }
  state.syncBusy = false;
  const dataDir = (opts && opts.dataDir) || path.join(__dirname, 'data');
  state.dataDir = dataDir;
  state.syncUrl = String((opts && opts.syncUrl) || 'https://fly.nayanovaacademy.ru');
  let token = String((opts && opts.syncToken) || '').trim();
  if (!token) {
    try {
      token = fs.readFileSync(path.join(dataDir, 'sync-token'), 'utf8').trim();
    } catch (_) {}
  }
  state.syncToken = token;

  fs.mkdirSync(dataDir, { recursive: true });
  const raw = readJson(filePath('results.json'), null);
  const rawEvents = raw && Array.isArray(raw.events) ? raw.events.filter(validEvent) : [];
  let archiveChanged = false;
  const eventFields = [
    ['model', sanitizeDrone],
    ['motor', sanitizeMotor],
    ['prop', sanitizeProp],
    ['battery', sanitizeBattery],
  ];
  const events = rawEvents.map((e) => {
    let needsDefaults = false;
    for (const [field, sanitize] of eventFields) {
      const rows = Array.isArray(e.rows) ? e.rows : [];
      const hasAny = !!sanitize(e[field]) || rows.some((r) => !!sanitize(r && r[field]));
      const hasBlankRow = rows.some((r) => !sanitize(r && r[field]));
      if (!hasAny || hasBlankRow) needsDefaults = true;
    }
    if (needsDefaults) archiveChanged = true;
    return normalizeEvent(e);
  });
  state.archive = { version: 1, updatedAt: Number(raw && raw.updatedAt) || Date.now(), events };
  state.eventKeys = new Set(events.map((e) => e.key));

  try {
    const rawMin = Math.max(0, Number(fs.readFileSync(filePath('min_finished_at'), 'utf8')) || 0);
    /* В файле могут быть и секунды (старый формат), и миллисекунды. */
    state.minTs = rawMin > 0 && rawMin < 1e12 ? rawMin * 1000 : rawMin;
  } catch (_) {
    state.minTs = 0;
  }

  const soloRaw = readJson(filePath('solo.json'), null);
  state.solo = new Map();
  state.soloUpdatedAt = Number(soloRaw && soloRaw.updatedAt) || 0;
  let soloChanged = false;
  for (const rec of (soloRaw && Array.isArray(soloRaw.records) ? soloRaw.records : [])) {
    if (!rec || !rec.name || !RECORD_TRACKS.includes(rec.track)) continue;
    const mode = rec.mode === 'acro' ? 'acro' : 'angle';
    const rawModel = sanitizeDrone(rec.model);
    const rawMotor = sanitizeMotor(rec.motor);
    const rawProp = sanitizeProp(rec.prop);
    const rawBattery = sanitizeBattery(rec.battery);
    if (!rawModel || !rawMotor || !rawProp || !rawBattery) soloChanged = true;
    const model = rawModel || RELAY_DEFAULT_BUILD.model;
    const motor = rawMotor || RELAY_DEFAULT_BUILD.motor;
    const prop = rawProp || RELAY_DEFAULT_BUILD.prop;
    const battery = rawBattery || RELAY_DEFAULT_BUILD.battery;
    const key = soloKey(rec.name, rec.track, mode, model, motor, prop, battery);
    const next = {
      name: String(rec.name).slice(0, 60),
      class_name: String(rec.class_name || '').slice(0, 60),
      track: rec.track,
      mode,
      model,
      motor,
      prop,
      battery,
      time: Number(rec.time) || 0,
      stars: Math.max(0, Math.min(3, Number(rec.stars) || 0)),
      attempts: Math.max(1, Number(rec.attempts) || 1),
      best_at: Number(rec.best_at) || 0,
      last_at: Number(rec.last_at) || 0,
    };
    const prev = state.solo.get(key);
    if (!prev) {
      state.solo.set(key, next);
      continue;
    }
    soloChanged = true;
    prev.attempts += next.attempts;
    if (next.time < prev.time) {
      prev.time = next.time;
      prev.stars = next.stars;
      prev.best_at = next.best_at;
    }
    if (!prev.class_name && next.class_name) prev.class_name = next.class_name;
    if (!prev.name && next.name) prev.name = next.name;
    prev.last_at = Math.max(prev.last_at, next.last_at);
    state.solo.set(key, prev);
  }

  const sync = readJson(filePath('sync-state.json'), null);
  const lanKeys = new Set(events.filter((e) => e.source === 'lan').map((e) => e.key));
  if (sync && Array.isArray(sync.dead)) {
    state.dead = new Set(sync.dead.map((k) => String(k)).filter((k) => state.eventKeys.has(k)));
  }
  if (sync && Array.isArray(sync.pending)) {
    state.pending = new Set(sync.pending
      .map((k) => String(k))
      .filter((k) => state.eventKeys.has(k) && !lanKeys.has(k) && !state.dead.has(k)));
    state.lastSyncAt = Number(sync.lastSyncAt) || 0;
    state.lastSyncOk = !!sync.lastSyncOk;
    state.lastSyncError = String(sync.lastSyncError || '');
  } else {
    state.pending = new Set(events
      .filter((e) => e.source !== 'lan' && !state.dead.has(e.key))
      .map((e) => e.key));
  }

  rebuildRatings();
  if (archiveChanged) saveArchive();
  if (soloChanged) saveSolo();
  if (syncConfigured()) {
    scheduleSync(2500);
    if (state.syncInterval) clearInterval(state.syncInterval);
    state.syncInterval = setInterval(() => { trySync(); }, SYNC_INTERVAL_MS);
    state.syncInterval.unref?.();
  }
  console.log('[results] archive:', events.length, 'events, ratings:', state.ratings.size,
    syncConfigured() ? '(sync on)' : '(local only)');
}

/* ─── доска рекордов (локальный архив релея) ───────────────────────────
   На релее нет PHP/auth-web, поэтому доска строится по локальному архиву
   соревнований, сетевых заездов и одиночным рекордам (solo.json, личность —
   имя ученика). Рекорды сайта сюда не попадают: они хранятся на сервере и
   доступны на fly.nayanovaacademy.ru. */

/* Дата фильтра доски рекордов — по школьному поясу (Самара, UTC+4), как в
   PHP (Europe/Samara): иначе на ПК с другим TZ границы дня на релее и сайте
   расходятся (UX-04). */
const SCHOOL_TZ_OFFSET_MS = 4 * 3600 * 1000;
function parseSchoolDateStart(raw) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(raw == null ? '' : raw).trim());
  if (!m) return 0;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const utc = Date.UTC(y, mo - 1, d);
  if (!Number.isFinite(utc)) return 0;
  return utc - SCHOOL_TZ_OFFSET_MS;
}

function records(urlObj) {
  const params = urlObj.searchParams;
  const kindRaw = String(params.get('kind') || '');
  const kind = ['solo', 'comp', 'training', 'rated'].includes(kindRaw) ? kindRaw : '';
  const trackRaw = String(params.get('track') || '');
  const track = RECORD_TRACKS.includes(trackRaw) ? trackRaw : '';
  const modeRaw = String(params.get('mode') || '');
  const mode = modeRaw === 'angle' || modeRaw === 'acro' ? modeRaw : '';
  const modelRaw = String(params.get('model') || '').trim().toLowerCase();
  const model = modelRaw === '__none__' ? '__none__' : (RECORD_DRONES.includes(modelRaw) ? modelRaw : '');
  const className = String(params.get('class') || '').trim();
  const q = String(params.get('q') || '').trim().toLowerCase();
  const per = Math.max(1, Math.min(50, Number(params.get('per')) || 10));
  const fromRaw = String(params.get('from') || '');
  const toRaw = String(params.get('to') || '');
  const fromTs = fromRaw ? parseSchoolDateStart(fromRaw) : 0;
  const toTs = toRaw ? parseSchoolDateStart(toRaw) : 0;
  const toEndTs = toTs ? toTs + 24 * 3600 * 1000 - 1 : 0;

  const best = new Map();
  const summary = { runs: 0, solo: 0, training: 0, rated: 0 };
  const replayIndex = kind === 'solo' ? new Map() : replayEventIndex();

  /* На релее нет auth-id, поэтому личность — имя. Одинаковые имена
     объединяются: так одиночный рекорд и результат соревнования одного
     ученика попадают в одну строку доски. */
  function pushCandidate(candidate) {
    const entryKey = candidate.track + '|' + candidate.mode + '|n' +
      String(candidate.name).trim().toLowerCase();
    const cur = best.get(entryKey);
    if (!cur) {
      best.set(entryKey, candidate);
      return;
    }
    cur.attempts += candidate.attempts;
    const better = candidate.time < cur.time - 0.005
      || (Math.abs(candidate.time - cur.time) <= 0.005
        && (KIND_PRIORITY[candidate.kind] || 0) > (KIND_PRIORITY[cur.kind] || 0));
    if (better) {
      candidate.attempts = cur.attempts;
      if (!candidate.class_name && cur.class_name) candidate.class_name = cur.class_name;
      best.set(entryKey, candidate);
    } else {
      if (!cur.class_name && candidate.class_name) cur.class_name = candidate.class_name;
      /* replayId не переносим: повтор принадлежит только победившему кандидату. */
    }
  }

  if (kind !== 'solo') {
    for (const event of state.archive.events) {
      if (!event || !Array.isArray(event.rows) || !event.track) continue;
      if (track && event.track !== track) continue;
      if (mode && (event.mode || 'angle') !== mode) continue;
      if (kind === 'training' && event.rated) continue;
      if (kind === 'rated' && !event.rated) continue;
      /* kind=comp — именно соревнования (source comp), а не LAN-заезды. */
      if (kind === 'comp' && event.source !== 'comp') continue;
      const ts = Number(event.finishedAt) || 0;
      if (fromTs && ts < fromTs) continue;
      if (toEndTs && ts > toEndTs) continue;
      const eventKind = event.rated ? 'rated' : 'training';
      for (const row of event.rows) {
        if (!row || !row.done || row.failed || row.fin == null) continue;
        const time = Number(row.fin);
        if (!(time > 0)) continue;
        const rowClass = String(row.class_name || event.className || '');
        if (className === '__none__') {
          if (rowClass) continue;
        } else if (className && rowClass !== className) {
          continue;
        }
        const name = String(row.name || '');
        if (q && !name.toLowerCase().includes(q)) continue;
        const rowModel = String(row.model || event.model || '');
        const rowMotor = String(row.motor || event.motor || '');
        const rowProp = String(row.prop || event.prop || '');
        const rowBattery = String(row.battery || event.battery || '');
        if (model === '__none__') {
          if (rowModel) continue;
        } else if (model && rowModel !== model) {
          continue;
        }
        summary.runs += 1;
        summary[eventKind] += 1;
        pushCandidate({
          user_id: Number(row.user_id) || 0,
          name: name || ('Участник ' + (Number(row.user_id) || 0)),
          class_name: rowClass,
          track: event.track,
          mode: event.mode || 'angle',
          model: rowModel,
          motor: rowMotor,
          prop: rowProp,
          battery: rowBattery,
          time,
          stars: 0,
          ts,
          kind: eventKind,
          attempts: 1,
          replayId: replayIndex.get(String(event.key)) || '',
        });
      }
    }
  }

  if (kind === '' || kind === 'solo') {
    for (const rec of state.solo.values()) {
      if (track && rec.track !== track) continue;
      if (mode && rec.mode !== mode) continue;
      if (className === '__none__') {
        if (rec.class_name) continue;
      } else if (className && rec.class_name !== className) {
        continue;
      }
      if (q && !String(rec.name).toLowerCase().includes(q)) continue;
      const recModel = String(rec.model || '');
      const recMotor = String(rec.motor || '');
      const recProp = String(rec.prop || '');
      const recBattery = String(rec.battery || '');
      if (model === '__none__') {
        if (recModel) continue;
      } else if (model && recModel !== model) {
        continue;
      }
      const time = Number(rec.time);
      if (!(time > 0)) continue;
      const ts = Number(rec.best_at) || 0;
      if (fromTs && ts < fromTs) continue;
      if (toEndTs && ts > toEndTs) continue;
      const attempts = Math.max(1, Number(rec.attempts) || 1);
      summary.runs += attempts;
      summary.solo += attempts;
      pushCandidate({
        user_id: 0,
        name: rec.name,
        class_name: rec.class_name || '',
        track: rec.track,
        mode: rec.mode,
        model: recModel,
        motor: recMotor,
        prop: recProp,
        battery: recBattery,
        time,
        stars: Math.max(0, Math.min(3, Number(rec.stars) || 0)),
        ts,
        kind: 'solo',
        attempts,
        replayId: '',
      });
    }
  }

  const grouped = new Map();
  for (const rec of best.values()) {
    const key = rec.track + '|' + rec.mode;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(rec);
  }
  const groups = [];
  for (const list of grouped.values()) {
    list.sort((a, b) => (a.time - b.time) || String(a.name).localeCompare(String(b.name), 'ru'));
    const total = list.length;
    const rows = list.slice(0, per).map((r, i) => Object.assign({}, r, { rank: i + 1 }));
    groups.push({
      track: rows[0].track,
      mode: rows[0].mode,
      record: rows[0].time,
      total,
      rows,
    });
  }
  groups.sort((a, b) => {
    const ta = RECORD_TRACKS.indexOf(a.track);
    const tb = RECORD_TRACKS.indexOf(b.track);
    if (ta !== tb) return (ta < 0 ? 999 : ta) - (tb < 0 ? 999 : tb);
    return (a.mode === 'angle' ? 0 : 1) - (b.mode === 'angle' ? 0 : 1);
  });

  const classes = new Set();
  for (const event of state.archive.events) {
    for (const row of event.rows || []) {
      const cls = String(row.class_name || event.className || '');
      if (cls) classes.add(cls);
    }
  }
  const classList = [...classes].sort((a, b) => a.localeCompare(b, 'ru'));

  return {
    source: 'local',
    updatedAt: Math.max(Number(state.archive.updatedAt) || 0, Number(state.soloUpdatedAt) || 0),
    groups,
    total: best.size,
    summary,
    facets: {
      classes: classList,
      tracks: RECORD_TRACKS,
      modes: ['angle', 'acro'],
      models: RECORD_DRONES,
      motors: RECORD_MOTORS,
      props: RECORD_PROPS,
      batteries: RECORD_BATTERIES,
      kinds: ['solo', 'comp', 'training', 'rated'],
    },
  };
}

function writeJson(res, code, data) {
  try {
    res.writeHead(code, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
    });
    res.end(JSON.stringify(data));
  } catch (_) {}
}

function handleHttp(req, res, urlObj) {
  const pathname = urlObj.pathname;
  if (!pathname.startsWith('/api/results/')) return false;
  if (req.method !== 'GET') {
    writeJson(res, 405, { error: 'Method not allowed' });
    return true;
  }
  if (pathname === '/api/results/leaderboard') {
    const limit = Math.max(1, Math.min(200, Number(urlObj.searchParams.get('limit')) || 50));
    writeJson(res, 200, {
      source: 'local',
      updatedAt: state.archive.updatedAt,
      leaderboard: leaderboard(limit),
    });
    return true;
  }
  if (pathname === '/api/results/history') {
    const limit = Math.max(1, Math.min(200, Number(urlObj.searchParams.get('limit')) || 30));
    writeJson(res, 200, {
      source: 'local',
      updatedAt: state.archive.updatedAt,
      events: history(limit),
    });
    return true;
  }
  if (pathname === '/api/results/records') {
    writeJson(res, 200, records(urlObj));
    return true;
  }
  if (pathname === '/api/results/student') {
    const sid = Number(urlObj.searchParams.get('sid')) || 0;
    writeJson(res, 200, { rating: ratingFor(sid) ? {
      user_id: Number(sid),
      name: ratingFor(sid).name,
      class_name: ratingFor(sid).class_name,
      rating: Math.round(ratingFor(sid).rating),
      races: ratingFor(sid).races,
      wins: ratingFor(sid).wins,
      podiums: ratingFor(sid).podiums,
    } : null });
    return true;
  }
  if (pathname === '/api/results/status') {
    writeJson(res, 200, syncStatus());
    return true;
  }
  if (pathname === '/api/results/export') {
    /* Полный архив не должен быть публичным на открытой LAN. Разрешаем
       sync-токен (или FLY_EXPORT_TOKEN), а без токенов — только loopback. */
    const expected = String(process.env.FLY_EXPORT_TOKEN || state.syncToken || '');
    const given = String(
      (req.headers && (req.headers['x-fly-sync-token'] || req.headers.authorization || '')) || '',
    ).replace(/^Bearer\s+/i, '');
    const remote = String((req.socket && req.socket.remoteAddress) || '');
    const loopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
    if (expected ? given !== expected : !loopback) {
      writeJson(res, 403, { error: 'Forbidden' });
      return true;
    }
    writeJson(res, 200, state.archive);
    return true;
  }
  writeJson(res, 404, { error: 'Not found' });
  return true;
}

function compRatingPublic() {
  const top = leaderboard(10);
  const byId = {};
  for (const r of top) byId[r.user_id] = r;
  return { leaderboard: top, byId };
}

module.exports = {
  initResults,
  handleHttp,
  archiveCompHeat,
  archiveAllDone,
  archiveInterrupted,
  archiveNetEvent,
  archiveSoloResult,
  purgeBefore,
  flushArchive,
  flushSolo,
  flushAll,
  leaderboard,
  history,
  records,
  ratingFor,
  ratingTop: leaderboard,
  compRatingPublic,
  syncStatus,
  trySync,
  RATING_START,
  RATING_PROV_RACES,
  RACE_LIMITS,
  RECORD_DRONES,
  RECORD_MOTORS,
  RECORD_PROPS,
  RECORD_BATTERIES,
  raceMinTime,
  raceGateCount,
  validateFinishTime,
};
