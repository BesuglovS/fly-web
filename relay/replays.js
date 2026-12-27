'use strict';

/**
 * Запись сетевых заездов локального LAN-релея и 3D-повтор по телеметрии.
 *
 * Формат: по каждому заезду в relay/data/replays/ сохраняется gzip-JSON:
 *   {
 *     v: 2, id, kind, title, startedAt, finishedAt, durationMs,
 *     track, map, mode, model, motor, prop, battery,
 *     compId, heatId, heatLabel, round, className, interrupted, reason,
 *     pilots: [{
 *       id, name, station, color,
 *       samples: [[t,x,y,z,qx,qy,qz,qw], ...],
 *       timeline?: [[t, prog, timeMs, flags, finMs?], ...],
 *       gt?: [gateMs, ...]
 *     }],
 *     results: [{ pilotId, name, place, fin, time, prog, done, failed, dns }],
 *     events?: [[t, kind, priority, idsCsv], ...]
 *   }
 * samples: [t,x,y,z,qx,qy,qz,qw, vx?,vy?,vz?,ct?, lx?,ly?,rx?,ry?] — хвост
 * скорости/наклона камеры (BD-13) и положения стиков пилота (ст. 12..15:
 * левый X/Y, правый X/Y, −1…1) опционален; старые 8- и 12-элементные выборки
 * читаются как раньше. t — миллисекунды от старта заезда. Позиция округлена
 * до см, кватернион — до 0.001 (при проигрывании нормализуется), стики — до
 * 0.01. timeline — изменения race-состояния борта (prog, время заезда, флаги
 * done=1/failed=2, финиш) для режиссёрского вида в 3D-повторе; gt — времена
 * пересечения ворот в мс от старта заезда. Старые записи без timeline/gt
 * остаются совместимыми. Список записей без телеметрии лежит в index.json;
 * старые записи вытесняются по числу и размеру.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const REPLAYS_VERSION = 2;
const DEFAULT_MAX_RECORDINGS = 100;
const DEFAULT_MAX_BYTES = 500 * 1024 * 1024;
const MAX_RECORD_MS = 20 * 60 * 1000;
const MAX_SAMPLES_PER_PILOT = 60000;   // 50 Гц × 20 минут с запасом
const MAX_TIMELINE_PER_PILOT = 12000;  // ~3.3 Гц × 20 минут с большим запасом
const MAX_GATE_TIMES = 1000;
const MAX_RACE_CLOCK_MS = 3600 * 1000;
const MAX_PILOTS = 12;
const TRACKS = [
  'utt1', 'utt2', 'utt5', 'utt4', 'forest', 'city', 'village',
  'quarry', 'port', 'alpine', 'metro', 'skyport', 'foundry',
  'city17', 'ravenholm',
];
const MAPS = ['meadow', 'city', 'canyon', 'forest'];
const MODELS = ['mini2', 'base', 'racing', 'hexa'];
const MOTORS = ['0802', '2306', '2807'];
const PROPS = ['2', '3', '5'];
const BATTERIES = ['2s', '3s', '4s', '6s'];
const KINDS = ['comp', 'pair', 'director', 'room'];

const SITE_STATES = ['pending', 'uploaded', 'quota_full', 'error'];
const SYNC_POLL_MS = 30000;

const state = {
  initialized: false,
  dataDir: '',
  dir: '',
  indexFile: '',
  recordings: [],
  active: new Map(),        // roomId -> активная сессия записи
  pendingWrites: [],        // несохранённые повторы: ждут повтора записи на диск
  onError: null,            // уведомление доски админа об ошибке записи (NEW-05)
  maxRecordings: DEFAULT_MAX_RECORDINGS,
  maxBytes: DEFAULT_MAX_BYTES,
  maxRecordMs: MAX_RECORD_MS,
  updatedAt: 0,
  syncUrl: '',
  syncToken: '',
  syncTimer: null,
  syncBusy: false,
  siteStatus: {
    configured: false,
    online: false,
    lastCheckAt: 0,
    limitBytes: 0,
    usedBytes: 0,
    freeBytes: 0,
    warnBytes: 0,
    near: false,
    full: false,
    error: '',
  },
};

function warn(...args) {
  try { console.warn('[replays]', ...args); } catch (_) {}
}

function sanitizeText(v, max) {
  return String(v == null ? '' : v)
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim()
    .slice(0, max);
}
function sanitizeKey(v) {
  return String(v == null ? '' : v)
    .replace(/[^A-Za-z0-9:_\-.]/g, '')
    .slice(0, 80);
}
function sanitizeChoice(list, v, fallback) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  return list.includes(s) ? s : (fallback || '');
}
function sanitizeKind(v) { return sanitizeChoice(KINDS, v, 'room'); }
function sanitizeTrack(v) { return sanitizeChoice(TRACKS, v, ''); }
function sanitizeMap(v) { return sanitizeChoice(MAPS, v, ''); }
function sanitizeMode(v) { return String(v || '').toLowerCase() === 'acro' ? 'acro' : 'angle'; }
function sanitizeStation(v) {
  const s = String(v == null ? '' : v).trim().toUpperCase();
  return /^R(109|110|114)-\d{1,2}$/.test(s) ? s : '';
}
function sanitizeResume(v) {
  return String(v == null ? '' : v).replace(/[^A-Za-z0-9_\-]/g, '').slice(0, 80);
}
function round(v, mul) {
  const n = Math.round(Number(v) * mul) / mul;
  return Number.isFinite(n) ? n : 0;
}
function maxNonNegInt(v) {
  const n = Math.floor(Number(v) || 0);
  return Number.isFinite(n) && n > 0 ? Math.min(1000000000, n) : 0;
}
function validVec(v, n) {
  return Array.isArray(v) && v.length >= n
    && v.slice(0, n).every((x) => typeof x === 'number' && Number.isFinite(x));
}
function detailPath(id) {
  return path.join(state.dir, id + '.json.gz');
}
function validId(id) {
  return /^[a-z0-9_-]{4,80}$/i.test(String(id || ''));
}
function makeId(startedAt, roomId) {
  const ts = Math.max(0, Math.floor(Number(startedAt) || Date.now())).toString(36);
  const room = Math.max(0, Math.floor(Number(roomId) || 0)).toString(36);
  const rand = crypto.randomBytes(3).toString('hex');
  return ('r' + ts + '-' + room + '-' + rand).toLowerCase();
}

function writeJsonAtomic(file, data) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
    try {
      fs.renameSync(tmp, file);
    } catch (_) {
      /* На Windows rename может не пройти, если файл на миг занят
         антивирусом/индексатором: копируем поверх, .tmp оставляем для
         восстановления при обрыве. */
      fs.copyFileSync(tmp, file);
      try { fs.unlinkSync(tmp); } catch (__) {}
    }
    return true;
  } catch (err) {
    warn('write failed:', file, err && err.message ? err.message : err);
    return false;
  }
}

function readJson(file, fallback) {
  for (const candidate of [file, file + '.tmp']) {
    try {
      if (!fs.existsSync(candidate)) continue;
      const text = fs.readFileSync(candidate, 'utf8');
      if (!text.trim()) continue;
      return JSON.parse(text);
    } catch (err) {
      warn('read failed:', candidate, err && err.message ? err.message : err);
    }
  }
  return fallback;
}

function normalizeEntry(e) {
  if (!e || typeof e !== 'object' || !validId(e.id)) return null;
  const startedAt = Number(e.startedAt) || 0;
  if (!startedAt) return null;
  return {
    id: String(e.id),
    kind: sanitizeKind(e.kind),
    title: sanitizeText(e.title, 80) || 'Сетевая гонка',
    startedAt,
    finishedAt: Number(e.finishedAt) || startedAt,
    durationMs: Math.max(0, Math.min(state.maxRecordMs, Number(e.durationMs) || 0)),
    track: sanitizeTrack(e.track),
    map: sanitizeMap(e.map),
    mode: sanitizeMode(e.mode),
    model: sanitizeChoice(MODELS, e.model, ''),
    motor: sanitizeChoice(MOTORS, e.motor, ''),
    prop: sanitizeChoice(PROPS, e.prop, ''),
    battery: sanitizeChoice(BATTERIES, e.battery, ''),
    compId: sanitizeText(e.compId, 80),
    heatId: Number(e.heatId) || 0,
    heatLabel: sanitizeText(e.heatLabel, 40),
    round: Number(e.round) || 0,
    className: sanitizeText(e.className, 60),
    roomId: maxNonNegInt(e.roomId),
    raceKey: sanitizeKey(e.raceKey),
    interrupted: !!e.interrupted,
    reason: sanitizeText(e.reason, 40),
    pilots: (Array.isArray(e.pilots) ? e.pilots : []).slice(0, MAX_PILOTS).map((p, i) => ({
      id: Number(p && p.id) || (i + 1),
      name: sanitizeText(p && p.name, 60) || ('Пилот ' + (i + 1)),
      station: sanitizeStation(p && p.station),
      color: Number(p && p.color) || i,
      sampleCount: Number(p && p.sampleCount) || 0,
    })),
    results: normalizePublicResults(e.results),
    sizeBytes: Math.max(0, Number(e.sizeBytes) || 0),
    siteState: sanitizeChoice(SITE_STATES, e.siteState, e.uploadedAt ? 'uploaded' : 'pending'),
    uploadedAt: Number(e.uploadedAt) || 0,
    siteError: sanitizeText(e.siteError, 160),
    syncAttempts: Math.max(0, Number(e.syncAttempts) || 0),
  };
}

function normalizePublicResults(raw) {
  return (Array.isArray(raw) ? raw : []).slice(0, MAX_PILOTS).map((r) => ({
    pilotId: Number(r && r.pilotId) || 0,
    name: sanitizeText(r && r.name, 60) || 'Участник',
    place: Number(r && r.place) || 0,
    fin: r && r.fin != null && Number.isFinite(Number(r.fin)) ? Number(r.fin) : null,
    time: Math.max(0, Number(r && r.time) || 0),
    prog: Math.max(0, Number(r && r.prog) || 0),
    done: !!(r && r.done),
    failed: !!(r && r.failed),
    dns: !!(r && r.dns),
  }));
}

function loadIndex() {
  const raw = readJson(state.indexFile, null);
  const list = raw && Array.isArray(raw.recordings) ? raw.recordings : [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const entry = normalizeEntry(item);
    if (!entry || seen.has(entry.id)) continue;
    if (!fs.existsSync(detailPath(entry.id))) continue;
    seen.add(entry.id);
    out.push(entry);
  }
  out.sort((a, b) => (b.startedAt - a.startedAt) || (b.finishedAt - a.finishedAt));
  state.recordings = out;
  state.updatedAt = Number(raw && raw.updatedAt) || 0;
}

function saveIndex() {
  state.updatedAt = Date.now();
  return writeJsonAtomic(state.indexFile, {
    version: REPLAYS_VERSION,
    updatedAt: state.updatedAt,
    recordings: state.recordings,
  });
}

function removeDetail(id) {
  for (const f of [detailPath(id), detailPath(id) + '.tmp']) {
    try { fs.rmSync(f, { force: true }); } catch (_) {}
  }
}

function pruneRecordings() {
  state.recordings.sort((a, b) => (b.startedAt - a.startedAt) || (b.finishedAt - a.finishedAt));
  const kept = state.recordings.slice();
  let bytes = kept.reduce((sum, r) => sum + Math.max(0, Number(r.sizeBytes) || 0), 0);
  while (kept.length > 1 && (kept.length > state.maxRecordings || bytes > state.maxBytes)) {
    /* Сначала освобождаем место за счёт уже отправленных на сайт старых
       записей; неотправленные удаляем только если иначе лимит не удержать. */
    let idx = -1;
    for (let i = kept.length - 1; i >= 0; i--) {
      if (kept[i].siteState === 'uploaded' || kept[i].uploadedAt) { idx = i; break; }
    }
    if (idx < 0) idx = kept.length - 1;
    const rec = kept.splice(idx, 1)[0];
    bytes -= Math.max(0, Number(rec.sizeBytes) || 0);
    removeDetail(rec.id);
  }
  state.recordings = kept;
}

/* ─── Синхронизация повторов на сайт ─────────────────────────────────── */

function syncConfigured() {
  return !!(state.initialized && state.syncUrl && state.syncToken);
}

function siteStatusPublic() {
  const s = state.siteStatus;
  return {
    configured: syncConfigured(),
    online: !!s.online,
    lastCheckAt: Number(s.lastCheckAt) || 0,
    limitBytes: Number(s.limitBytes) || 0,
    usedBytes: Number(s.usedBytes) || 0,
    freeBytes: Number(s.freeBytes) || 0,
    warnBytes: Number(s.warnBytes) || 0,
    near: !!s.near,
    full: !!s.full,
    error: sanitizeText(s.error, 160),
  };
}

function applyStatusPayload(data) {
  if (!data || typeof data !== 'object') return;
  const limit = Math.max(0, Number(data.limitBytes) || 0);
  const used = Math.max(0, Number(data.usedBytes) || 0);
  const free = data.freeBytes != null ? Math.max(0, Number(data.freeBytes) || 0) : Math.max(0, limit - used);
  state.siteStatus = {
    configured: syncConfigured(),
    online: true,
    lastCheckAt: Date.now(),
    limitBytes: limit,
    usedBytes: used,
    freeBytes: free,
    warnBytes: Math.max(0, Number(data.warnBytes) || 0),
    near: !!data.near || (limit > 0 && used >= Math.max(1, Math.floor(limit * 0.9))),
    full: !!data.full || free <= 0,
    error: '',
  };
}

function syncDebugState() {
  return {
    configured: syncConfigured(),
    busy: !!state.syncBusy,
    site: siteStatusPublic(),
    pending: state.recordings.filter((r) => r.siteState === 'pending' || r.siteState === 'quota_full').length,
  };
}

function scheduleSync(delay) {
  if (!syncConfigured()) return;
  if (state.syncTimer) clearTimeout(state.syncTimer);
  state.syncTimer = setTimeout(() => {
    state.syncTimer = null;
    syncTick().catch((err) => warn('sync tick failed:', err && err.message ? err.message : err));
  }, Math.max(500, Number(delay) || 1000));
  if (state.syncTimer.unref) state.syncTimer.unref();
}

function syncHeaders() {
  return {
    'Authorization': 'Bearer ' + state.syncToken,
    'X-Fly-Sync-Token': state.syncToken,
  };
}

async function refreshSiteStatus() {
  if (!syncConfigured()) return siteStatusPublic();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const url = state.syncUrl.replace(/\/+$/, '') + '/api/results/replays_status.php';
    const res = await fetch(url, { headers: syncHeaders(), signal: controller.signal });
    let data = null;
    try { data = await res.json(); } catch (_) {}
    if (!res.ok || !data || typeof data !== 'object') {
      throw new Error('HTTP ' + res.status);
    }
    applyStatusPayload(data);
  } catch (err) {
    state.siteStatus = Object.assign({}, state.siteStatus, {
      configured: true,
      online: false,
      lastCheckAt: Date.now(),
      error: err && err.message ? err.message : 'network error',
    });
  } finally {
    clearTimeout(timer);
  }
  return siteStatusPublic();
}

function saveIndexSoon() {
  return saveIndex();
}

async function uploadReplay(entry) {
  const file = detailPath(entry.id);
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch (err) {
    entry.siteState = 'error';
    entry.siteError = 'local file missing';
    return 'error';
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const url = state.syncUrl.replace(/\/+$/, '') + '/api/results/replays_upload.php';
    const res = await fetch(url, {
      method: 'POST',
      headers: Object.assign({
        'Content-Type': 'application/gzip',
      }, syncHeaders()),
      body: buf,
      signal: controller.signal,
    });
    let data = null;
    const text = await res.text();
    try { data = text ? JSON.parse(text) : null; } catch (_) {}
    if (res.ok && data && (data.status === 'accepted' || data.status === 'duplicate')) {
      entry.siteState = 'uploaded';
      entry.uploadedAt = Date.now();
      entry.siteError = '';
      if (data.limitBytes != null) applyStatusPayload(data);
      else if (data.statusInfo) applyStatusPayload(data.statusInfo);
      return 'uploaded';
    }
    if (res.status === 507 || (data && data.error === 'quota_exceeded')) {
      entry.siteState = 'quota_full';
      entry.siteError = 'quota_exceeded';
      if (data && (data.limitBytes != null || data.statusInfo)) {
        applyStatusPayload(data.statusInfo || data);
      } else {
        state.siteStatus = Object.assign({}, state.siteStatus, {
          configured: true, online: true, lastCheckAt: Date.now(), near: true, full: true,
        });
      }
      state.siteStatus.full = true;
      state.siteStatus.near = true;
      return 'quota_full';
    }
    const errText = (data && data.error ? String(data.error) : ('HTTP ' + res.status)).slice(0, 160);
    entry.syncAttempts = (Number(entry.syncAttempts) || 0) + 1;
    entry.siteError = errText;
    if (res.status === 400 || res.status === 409 || res.status === 413 || res.status === 415 || res.status === 422) {
      entry.siteState = 'error';
      return 'error';
    }
    if (res.status === 401 || res.status === 403) {
      state.siteStatus = Object.assign({}, state.siteStatus, {
        configured: true, online: false, lastCheckAt: Date.now(), error: 'auth',
      });
    }
    entry.siteState = 'pending';
    return 'transient';
  } catch (err) {
    entry.syncAttempts = (Number(entry.syncAttempts) || 0) + 1;
    entry.siteError = (err && err.message ? err.message : 'network error').slice(0, 160);
    state.siteStatus = Object.assign({}, state.siteStatus, {
      configured: true, online: false, lastCheckAt: Date.now(), error: entry.siteError,
    });
    return 'transient';
  } finally {
    clearTimeout(timer);
  }
}

async function syncTick() {
  if (!syncConfigured() || state.syncBusy) return;
  state.syncBusy = true;
  let nextDelay = SYNC_POLL_MS;
  try {
    const stale = !state.siteStatus.lastCheckAt
      || Date.now() - state.siteStatus.lastCheckAt > 15000;
    if (stale || state.siteStatus.full) {
      await refreshSiteStatus();
    }
    if (!state.siteStatus.online && state.siteStatus.lastCheckAt > 0) {
      nextDelay = 15000;
      return;
    }
    const pending = state.recordings
      .filter((r) => r.siteState === 'pending' || r.siteState === 'quota_full')
      .sort((a, b) => (a.startedAt - b.startedAt) || (a.finishedAt - b.finishedAt));
    let changed = false;
    for (const rec of pending) {
      if (state.siteStatus.full) {
        if (rec.siteState !== 'quota_full') {
          rec.siteState = 'quota_full';
          rec.siteError = 'quota_exceeded';
          changed = true;
        }
        nextDelay = SYNC_POLL_MS;
        break;
      }
      const outcome = await uploadReplay(rec);
      changed = true;
      if (outcome === 'quota_full') {
        nextDelay = SYNC_POLL_MS;
        break;
      }
      if (outcome === 'transient') {
        nextDelay = 15000;
        break;
      }
      if (outcome === 'uploaded') {
        nextDelay = 1200;
      }
    }
    if (changed) saveIndexSoon();
    const stillPending = state.recordings.some((r) => r.siteState === 'pending' || r.siteState === 'quota_full');
    if (stillPending && !state.siteStatus.full && nextDelay > 3000) nextDelay = 3000;
  } finally {
    state.syncBusy = false;
    scheduleSync(nextDelay);
  }
}

function initReplays(opts) {
  const o = opts || {};
  const dataDir = path.resolve(String(o.dataDir || process.env.FLY_DATA_DIR || path.join(__dirname, 'data')));
  /* При повторной инициализации (тесты) не оставляем старые таймеры. */
  for (const s of state.active.values()) {
    if (s.timer) clearTimeout(s.timer);
    if (s.retryTimer) clearTimeout(s.retryTimer);
  }
  for (const pw of state.pendingWrites) {
    if (pw.timer) clearTimeout(pw.timer);
  }
  if (state.syncTimer) { clearTimeout(state.syncTimer); state.syncTimer = null; }
  state.active = new Map();
  state.pendingWrites = [];
  state.onError = typeof o.onError === 'function' ? o.onError : null;
  state.syncBusy = false;
  state.dataDir = dataDir;
  state.dir = path.join(dataDir, 'replays');
  state.indexFile = path.join(state.dir, 'index.json');
  state.syncUrl = String(
    o.syncUrl != null ? o.syncUrl : (process.env.FLY_SYNC_URL || 'https://fly.nayanovaacademy.ru')
  ).trim().replace(/\/+$/, '');
  let token = String(o.syncToken || '').trim();
  if (!token) {
    try {
      token = fs.readFileSync(path.join(dataDir, 'sync-token'), 'utf8').trim();
    } catch (_) {}
  }
  state.syncToken = token;
  state.siteStatus = {
    configured: false,
    online: false,
    lastCheckAt: 0,
    limitBytes: 0,
    usedBytes: 0,
    freeBytes: 0,
    warnBytes: 0,
    near: false,
    full: false,
    error: '',
  };
  const keep = parseInt(o.maxRecordings != null ? o.maxRecordings : process.env.FLY_REPLAY_KEEP, 10);
  state.maxRecordings = Number.isFinite(keep) ? Math.max(1, Math.min(5000, keep)) : DEFAULT_MAX_RECORDINGS;
  const maxMb = Number(o.maxBytesMb != null ? o.maxBytesMb : process.env.FLY_REPLAY_MAX_MB);
  state.maxBytes = Number.isFinite(maxMb) && maxMb > 0
    ? Math.max(1024 * 1024, Math.min(1024 * 1024 * 1024, Math.round(maxMb * 1024 * 1024)))
    : DEFAULT_MAX_BYTES;
  const maxMs = Number(o.maxRecordMs);
  state.maxRecordMs = Number.isFinite(maxMs) && maxMs > 0 ? maxMs : MAX_RECORD_MS;
  try { fs.mkdirSync(state.dir, { recursive: true }); } catch (err) {
    warn('mkdir failed:', state.dir, err && err.message ? err.message : err);
  }
  loadIndex();
  pruneRecordings();
  state.initialized = true;
  state.siteStatus.configured = syncConfigured();
  if (syncConfigured()) scheduleSync(1500);
  return state.initialized;
}

function begin(opts) {
  if (!state.initialized) return null;
  try {
    const o = opts || {};
    const roomId = Number(o.roomId) || 0;
    if (!roomId) return null;
    /* Новая попытка в той же комнате закрывает предыдущую запись как
       прерванную. */
    if (state.active.has(roomId)) finish(roomId, { reason: 'restart', interrupted: true });

    const pilots = [];
    const seen = new Set();
    for (const raw of (Array.isArray(o.pilots) ? o.pilots : [])) {
      if (!raw || pilots.length >= MAX_PILOTS) continue;
      const key = sanitizeText(raw.key, 80);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      pilots.push({
        id: pilots.length + 1,
        key,
        sid: Number(raw.sid) || 0,
        userId: Number(raw.userId || raw.clientId) || 0,
        resume: sanitizeResume(raw.resume),
        name: sanitizeText(raw.name, 60) || ('Пилот ' + (pilots.length + 1)),
        station: sanitizeStation(raw.station),
        color: pilots.length,
        samples: [],
        timeline: [],
        gt: [],
      });
    }
    if (!pilots.length) return null;

    const startedAt = Number(o.startedAt) || Date.now();
    const session = {
      id: makeId(startedAt, roomId),
      roomId,
      kind: sanitizeKind(o.kind),
      title: sanitizeText(o.title, 80) || 'Сетевая гонка',
      compId: sanitizeText(o.compId, 80),
      heatId: Number(o.heatId) || 0,
      heatLabel: sanitizeText(o.heatLabel, 40),
      round: Number(o.round) || 0,
      className: sanitizeText(o.className, 60),
      raceKey: sanitizeKey(o.raceKey),
      track: sanitizeTrack(o.track),
      map: sanitizeMap(o.map),
      mode: sanitizeMode(o.mode),
      model: sanitizeChoice(MODELS, o.model, ''),
      motor: sanitizeChoice(MOTORS, o.motor, ''),
      prop: sanitizeChoice(PROPS, o.prop, ''),
      battery: sanitizeChoice(BATTERIES, o.battery, ''),
      startedAt,
      createdAt: Date.now(),
      finishedAt: 0,
      events: [],
      pilots,
      pilotByKey: new Map(pilots.map((p) => [p.key, p])),
      clientToPilot: new Map(),
      maxT: 0,
      finished: false,
      timer: null,
    };
    /* Для обычных комнат сразу знаем соответствие user_id -> пилот. */
    for (const p of pilots) {
      if (p.userId) session.clientToPilot.set(p.userId, p);
    }
    state.active.set(roomId, session);

    const capMs = Math.max(1000, Math.min(state.maxRecordMs, 24 * 60 * 60 * 1000));
    session.timer = setTimeout(() => {
      if (state.active.get(roomId) === session) {
        finish(roomId, { reason: 'timeout', interrupted: true });
      }
    }, capMs);
    if (session.timer.unref) session.timer.unref();
    return session.id;
  } catch (err) {
    warn('begin failed:', err && err.message ? err.message : err);
    return null;
  }
}

function resolvePilot(session, info) {
  const pilotKey = sanitizeText(info && info.pilotKey, 80);
  if (pilotKey && session.pilotByKey.has(pilotKey)) return session.pilotByKey.get(pilotKey);
  const clientId = Number(info && info.clientId) || 0;
  if (clientId && session.clientToPilot.has(clientId)) return session.clientToPilot.get(clientId);
  if (!clientId) return null;
  /* Переподключение в обычной комнате: resume-token (тот же, что сервер
     использует для замены полуоткрытого сокета) надёжнее имени. Если токен
     передан, но никому не подошёл — по имени не подхватываем: иначе
     одноимённый клиент «унаследовал» бы чужой слот (NEW-04). */
  const mapped = new Set(session.clientToPilot.values());
  const token = sanitizeResume(info && info.resumeToken);
  if (token) {
    const byToken = session.pilots.filter((p) => p.resume && p.resume === token);
    const pilot = byToken.find((p) => !mapped.has(p)) || byToken[0] || null;
    if (pilot) session.clientToPilot.set(clientId, pilot);
    return pilot;
  }
  const name = sanitizeText(info && info.name, 60);
  if (!name) return null;
  const candidates = session.pilots.filter((p) => p.name === name);
  if (!candidates.length) return null;
  const pilot = candidates.find((p) => !mapped.has(p)) || null;
  if (pilot) session.clientToPilot.set(clientId, pilot);
  return pilot;
}

function addSample(roomId, info, p, q, now, extras) {
  if (!state.initialized) return false;
  try {
    const session = state.active.get(Number(roomId) || 0);
    if (!session || session.finished) return false;
    if (!validVec(p, 3) || !validVec(q, 4)) return false;
    const pilot = resolvePilot(session, info);
    if (!pilot) return false;
    if (pilot.samples.length >= MAX_SAMPLES_PER_PILOT) return false;

    const ts = Number(now) || Date.now();
    let t = Math.max(0, Math.min(state.maxRecordMs, Math.round(ts - session.startedAt)));
    const prev = pilot.samples.length ? pilot.samples[pilot.samples.length - 1] : null;
    if (prev && t < prev[0]) t = prev[0];

    let qx = Number(q[0]) || 0, qy = Number(q[1]) || 0;
    let qz = Number(q[2]) || 0, qw = Number(q[3]) || 0;
    let e = extras && typeof extras === 'object' ? extras : null;
    let tail = null;
    if (e) {
      let ev = Array.isArray(e.v) && e.v.length >= 3
        && e.v.slice(0, 3).every((x) => Number.isFinite(Number(x)));
      let vel = ev ? e.v : null;
      /* F-06: старый клиент шлёт ct/стики без v — не фабрикуем нули,
         а выводим скорость из разности соседних позиций (или не пишем хвост). */
      if (!ev && prev) {
        const dt = (t - Number(prev[0])) / 1000;
        if (dt > 0.005) {
          vel = [
            (Number(p[0]) - Number(prev[1])) / dt,
            (Number(p[1]) - Number(prev[2])) / dt,
            (Number(p[2]) - Number(prev[3])) / dt,
          ];
          ev = vel.every((x) => Number.isFinite(x));
        }
      }
      const ect = e.ct != null && Number.isFinite(Number(e.ct));
      /* Стики пилота (левый X/Y, правый X/Y): клампим −1…1, до 0.01. */
      const es = Array.isArray(e.s) && e.s.length >= 4
        && e.s.slice(0, 4).every((x) => Number.isFinite(Number(x)));
      if (ev) {
        tail = [
          round(Math.max(-80, Math.min(80, Number(vel[0]))), 100),
          round(Math.max(-80, Math.min(80, Number(vel[1]))), 100),
          round(Math.max(-80, Math.min(80, Number(vel[2]))), 100),
          ect ? Math.max(-0.8, Math.min(1.1, round(Number(e.ct), 1000))) : 0,
        ];
        if (es) {
          for (let i = 0; i < 4; i++) {
            tail.push(round(Math.max(-1, Math.min(1, Number(e.s[i]))), 100));
          }
        }
      }
    }
    const len = Math.hypot(qx, qy, qz, qw);
    if (len > 1e-6) {
      qx /= len; qy /= len; qz /= len; qw /= len;
    } else {
      qx = 0; qy = 0; qz = 0; qw = 1;
    }
    const row = [
      t,
      round(p[0], 100), round(p[1], 100), round(p[2], 100),
      round(qx, 1000), round(qy, 1000), round(qz, 1000), round(qw, 1000),
    ];
    if (tail) row.push(...tail);
    pilot.samples.push(row);
    if (t > session.maxT) session.maxT = t;
    return true;
  } catch (err) {
    warn('sample failed:', err && err.message ? err.message : err);
    return false;
  }
}

function sanitizeReplayGateTimes(raw) {
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_GATE_TIMES) return null;
  const out = [];
  let prev = -1;
  for (const v of raw) {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0 || n > MAX_RACE_CLOCK_MS || n < prev) return null;
    out.push(Math.round(n));
    prev = n;
  }
  return out;
}

/* Таймлайн race-состояния для режиссёрского вида в 3D-повторе: пишем только
   изменения (prog / время / флаги / финиш), а не каждый st-сэмпл. t — время
   записи (мс от старта), timeMs — гоночное время, flags: 1=done, 2=failed. */
function addRace(roomId, info, race, now) {
  if (!state.initialized) return false;
  try {
    const session = state.active.get(Number(roomId) || 0);
    if (!session || session.finished) return false;
    const pilot = resolvePilot(session, info);
    if (!pilot) return false;
    const r = race || {};
    const ts = Number(now) || Date.now();
    let t = Math.max(0, Math.min(state.maxRecordMs, Math.round(ts - session.startedAt)));
    const list = pilot.timeline || (pilot.timeline = []);
    const prev = list.length ? list[list.length - 1] : null;
    if (prev && t < prev[0]) t = prev[0];
    const prog = Math.max(0, Math.min(1000, Math.round(Number(r.prog) || 0)));
    const timeMs = Math.max(0, Math.min(MAX_RACE_CLOCK_MS,
      Math.round((Number(r.time) || 0) * 1000)));
    const flags = (r.done ? 1 : 0) | (r.failed ? 2 : 0);
    const finMs = r.done && r.fin != null && Number.isFinite(Number(r.fin))
      ? Math.max(0, Math.min(MAX_RACE_CLOCK_MS, Math.round(Number(r.fin) * 1000)))
      : null;
    const gt = sanitizeReplayGateTimes(r.gt);
    if (gt) pilot.gt = gt;
    const rec = finMs != null ? [t, prog, timeMs, flags, finMs] : [t, prog, timeMs, flags];
    const changed = !prev || prev[1] !== rec[1] || prev[2] !== rec[2]
      || prev[3] !== rec[3] || (prev[4] == null ? null : prev[4]) !== (rec[4] == null ? null : rec[4]);
    /* D-02: heartbeat таймлайна раз в 2 с — ревизия повтора (dataRev) растёт
       даже на статичном участке; запись дублирует состояние, а не gt (gt
       хранится отдельно в pilot.gt и обновляется всегда). */
    const heartbeat = !!prev && (t - Number(prev[0] || 0)) >= 2000;
    if ((changed || heartbeat) && list.length < MAX_TIMELINE_PER_PILOT) list.push(rec);
    if (t > session.maxT) session.maxT = t;
    return true;
  } catch (err) {
    warn('race timeline failed:', err && err.message ? err.message : err);
    return false;
  }
}

/* Опциональный канал событий эфира (BD-13): [t, kind, priority, idsCsv]. */
function addEvent(roomId, event, now) {
  if (!state.initialized) return false;
  try {
    const session = state.active.get(Number(roomId) || 0);
    if (!session || session.finished) return false;
    const ev = event && typeof event === 'object' ? event : {};
    if (!Array.isArray(session.events)) session.events = [];
    if (session.events.length >= 2000) return false;
    const ts = Number(now) || Date.now();
    const t = Math.max(0, Math.min(state.maxRecordMs, Math.round(ts - session.startedAt)));
    const kind = sanitizeText(ev.kind, 24);
    if (!kind) return false;
    const priority = Math.max(0, Math.min(20, Math.round(Number(ev.priority) || 1)));
    const ids = Array.isArray(ev.ids)
      ? ev.ids.map((x) => sanitizeText(x, 20)).filter(Boolean).join(',')
      : sanitizeText(ev.ids, 200);
    session.events.push([t, kind, priority, ids.slice(0, 200)]);
    return true;
  } catch (err) {
    warn('event failed:', err && err.message ? err.message : err);
    return false;
  }
}

function clientLeft(roomId, clientId) {
  const session = state.active.get(Number(roomId) || 0);
  if (!session) return;
  const cid = Number(clientId) || 0;
  if (cid) session.clientToPilot.delete(cid);
}

const WRITE_RETRY_MS = 4000;
const WRITE_MAX_ATTEMPTS = 30;

function writeReplayFile(id, gz) {
  const file = detailPath(id);
  fs.mkdirSync(state.dir, { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, gz);
  try {
    fs.renameSync(tmp, file);
  } catch (_) {
    fs.copyFileSync(tmp, file);
    try { fs.unlinkSync(tmp); } catch (__) {}
  }
  return gz.length;
}

function reportWriteError(message) {
  warn('replay write failed:', message);
  try {
    if (typeof state.onError === 'function') {
      state.onError({
        code: 'replay_write_failed',
        message: String(message || 'replay_write_failed').slice(0, 160),
      });
    }
  } catch (_) {}
}

function schedulePendingWrite(pw) {
  if (pw.timer) clearTimeout(pw.timer);
  if (pw.attempts >= WRITE_MAX_ATTEMPTS) {
    state.pendingWrites = state.pendingWrites.filter((x) => x !== pw);
    reportWriteError('replay_write_failed: ' + pw.attempts + ' attempts');
    return;
  }
  const delay = Math.min(30000, WRITE_RETRY_MS * Math.pow(1.5, Math.min(6, pw.attempts - 1)));
  pw.timer = setTimeout(() => {
    pw.timer = null;
    if (state.pendingWrites.indexOf(pw) >= 0) persistPendingWrite(pw);
  }, delay);
  if (pw.timer.unref) pw.timer.unref();
}

function persistPendingWrite(pw) {
  pw.attempts = (pw.attempts || 0) + 1;
  try {
    writeReplayFile(pw.entry.id, pw.gz);
  } catch (err) {
    if (pw.attempts === 1 || pw.attempts % 5 === 0) {
      reportWriteError(err && err.message ? err.message : 'disk write failed');
    }
    schedulePendingWrite(pw);
    return false;
  }
  state.pendingWrites = state.pendingWrites.filter((x) => x !== pw);
  if (pw.timer) { clearTimeout(pw.timer); pw.timer = null; }
  state.recordings.push(pw.entry);
  pruneRecordings();
  saveIndex();
  if (syncConfigured()) scheduleSync(800);
  return true;
}

function scheduleFinishRetry(rid, session, opts) {
  if (session.retryTimer) clearTimeout(session.retryTimer);
  session.retryCount = (session.retryCount || 0) + 1;
  if (session.retryCount > 5) {
    state.active.delete(rid);
    reportWriteError('replay finalize failed: ' + session.retryCount + ' attempts');
    return;
  }
  session.retryTimer = setTimeout(() => {
    session.retryTimer = null;
    if (state.active.get(rid) !== session) return;
    finish(rid, opts);
  }, 3000 * session.retryCount);
  if (session.retryTimer.unref) session.retryTimer.unref();
}

function finish(roomId, opts) {
  const rid = Number(roomId) || 0;
  const session = state.active.get(rid);
  if (!session || session.finished) return null;
  if (session.timer) { clearTimeout(session.timer); session.timer = null; }
  session.finished = true;
  try {
    const o = opts || {};
    if (o.raceKey) session.raceKey = sanitizeKey(o.raceKey);
    const reason = sanitizeText(o.reason, 40);
    const interrupted = !!o.interrupted;
    const rawResults = Array.isArray(o.results) ? o.results : [];
    const results = rawResults.slice(0, MAX_PILOTS).map((r) => {
      const sid = Number(r && (r.sid != null ? r.sid : r.user_id)) || 0;
      let pilot = sid ? session.pilots.find((p) => p.sid === sid) : null;
      if (!pilot && sid) pilot = session.pilots.find((p) => p.userId === sid) || null;
      if (!pilot) {
        const name = sanitizeText(r && r.name, 60);
        if (name) pilot = session.pilots.find((p) => p.name === name) || null;
      }
      return {
        pilotId: pilot ? pilot.id : 0,
        name: sanitizeText(r && r.name, 60) || (pilot ? pilot.name : 'Участник'),
        place: Number(r && r.place) || 0,
        fin: r && r.fin != null && Number.isFinite(Number(r.fin)) ? Number(r.fin) : null,
        time: Math.max(0, Number(r && r.time) || 0),
        prog: Math.max(0, Math.min(1000, Number(r && r.prog) || 0)),
        done: !!(r && r.done),
        failed: !!(r && r.failed),
        dns: !!(r && r.dns),
      };
    });

    const pilotsOut = [];
    let totalSamples = 0;
    let maxT = 0;
    for (const p of session.pilots) {
      const samples = p.samples;
      if (!samples.length) continue;
      totalSamples += samples.length;
      const lastT = samples[samples.length - 1][0];
      if (lastT > maxT) maxT = lastT;
      const pilotOut = {
        id: p.id,
        name: p.name,
        station: p.station,
        color: p.color,
        samples,
      };
      if (Array.isArray(p.timeline) && p.timeline.length) pilotOut.timeline = p.timeline;
      if (Array.isArray(p.gt) && p.gt.length) pilotOut.gt = p.gt;
      pilotsOut.push(pilotOut);
    }
    /* Пустой заезд (bye/технический сбой до старта) не сохраняем. */
    if (!totalSamples) {
      state.active.delete(rid);
      return null;
    }

    let resultMaxMs = 0;
    for (const r of results) {
      const sec = r.fin != null ? Number(r.fin) : (r.done ? Number(r.time) : 0);
      if (Number.isFinite(sec) && sec > 0) resultMaxMs = Math.max(resultMaxMs, Math.round(sec * 1000));
    }
    const durationMs = Math.max(0, Math.min(state.maxRecordMs, Math.max(maxT, resultMaxMs)));
    const finishedAt = Date.now();
    const full = {
      v: REPLAYS_VERSION,
      id: session.id,
      kind: session.kind,
      title: session.title,
      startedAt: session.startedAt,
      finishedAt,
      durationMs,
      track: session.track,
      map: session.map,
      mode: session.mode,
      model: session.model,
      motor: session.motor,
      prop: session.prop,
      battery: session.battery,
      compId: session.compId,
      heatId: session.heatId,
      heatLabel: session.heatLabel,
      round: session.round,
      className: session.className,
      roomId: maxNonNegInt(session.roomId),
      raceKey: sanitizeKey(session.raceKey),
      interrupted,
      reason,
      pilots: pilotsOut,
      results,
    };
    if (Array.isArray(session.events) && session.events.length) full.events = session.events;
    const gz = zlib.gzipSync(Buffer.from(JSON.stringify(full), 'utf8'), { level: 6 });
    const entry = normalizeEntry({
      id: full.id,
      kind: full.kind,
      title: full.title,
      startedAt: full.startedAt,
      finishedAt: full.finishedAt,
      durationMs: full.durationMs,
      track: full.track,
      map: full.map,
      mode: full.mode,
      model: full.model,
      motor: full.motor,
      prop: full.prop,
      battery: full.battery,
      compId: full.compId,
      heatId: full.heatId,
      heatLabel: full.heatLabel,
      round: full.round,
      className: full.className,
      roomId: full.roomId,
      raceKey: full.raceKey,
      interrupted: full.interrupted,
      reason: full.reason,
      pilots: pilotsOut.map((p) => ({
        id: p.id, name: p.name, station: p.station, color: p.color,
        sampleCount: p.samples.length,
      })),
      results: full.results,
      sizeBytes: gz.length,
    });
    if (!entry) {
      removeDetail(full.id);
      state.active.delete(rid);
      return null;
    }
    /* Сборка удалась: сессия больше не принимает выборки. Файл пишем без
       потери записи при сбое диска — с повтором и уведомлением доски (NEW-05);
       entry возвращаем сразу, чтобы доска соревнования получила replayId. */
    state.active.delete(rid);
    const pw = { entry, gz, attempts: 0, timer: null };
    state.pendingWrites.push(pw);
    persistPendingWrite(pw);
    return entry;
  } catch (err) {
    /* Сбой сборки/сериализации: сессию не теряем, пробуем ещё раз позже. */
    session.finished = false;
    scheduleFinishRetry(rid, session, opts);
    reportWriteError(err && err.message ? err.message : 'finish failed');
    return null;
  }
}

/* Завершить все активные записи (штатная остановка релея/тесты).
   Пустая сессия (сэмплов ещё нет — например, Ctrl+C в отсчёте соревнования)
   — это не ошибка: finish() возвращает null и удаляет её из active (RLY-14). */
function flushActive(reason) {
  let ok = true;
  for (const [roomId, session] of [...state.active.entries()]) {
    const hadSamples = Array.isArray(session.pilots)
      && session.pilots.some((p) => p && Array.isArray(p.samples) && p.samples.length > 0);
    const res = finish(roomId, { reason: reason || 'shutdown', interrupted: true });
    if (!res && hadSamples) ok = false;
  }
  for (const pw of [...state.pendingWrites]) {
    if (pw.timer) { clearTimeout(pw.timer); pw.timer = null; }
    if (!persistPendingWrite(pw)) ok = false;
  }
  if (state.active.size || state.pendingWrites.length) ok = false;
  return ok;
}

function list(opts) {
  const o = opts || {};
  const limit = Math.max(1, Math.min(500, Number(o.limit) || 200));
  const kind = sanitizeChoice(KINDS, o.kind, '');
  const track = sanitizeTrack(o.track);
  let items = state.recordings.slice();
  if (kind) items = items.filter((r) => r.kind === kind);
  if (track) items = items.filter((r) => r.track === track);
  return items.slice(0, limit);
}

function get(id) {
  const key = String(id || '').toLowerCase();
  if (!validId(key)) return null;
  if (!state.recordings.some((r) => r.id === key)) return null;
  try {
    const file = detailPath(key);
    if (!fs.existsSync(file)) return null;
    const buf = fs.readFileSync(file);
    const data = JSON.parse(zlib.gunzipSync(buf).toString('utf8'));
    if (!data || typeof data !== 'object' || !Array.isArray(data.pilots)) return null;
    return data;
  } catch (err) {
    warn('read detail failed:', key, err && err.message ? err.message : err);
    return null;
  }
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
  if (pathname !== '/api/replays' && !pathname.startsWith('/api/replays/')) return false;
  if (req.method !== 'GET') {
    writeJson(res, 405, { error: 'Method not allowed' });
    return true;
  }
  if (pathname === '/api/replays' || pathname === '/api/replays/') {
    writeJson(res, 200, {
      source: 'local',
      updatedAt: state.updatedAt,
      site: siteStatusPublic(),
      recordings: list({
        limit: urlObj.searchParams.get('limit'),
        kind: urlObj.searchParams.get('kind'),
        track: urlObj.searchParams.get('track'),
      }),
    });
    return true;
  }
  const m = /^\/api\/replays\/([a-z0-9_-]{4,80})$/i.exec(pathname);
  if (!m) {
    writeJson(res, 404, { error: 'Not found' });
    return true;
  }
  const data = get(m[1]);
  if (!data) {
    writeJson(res, 404, { error: 'Replay not found' });
    return true;
  }
  writeJson(res, 200, data);
  return true;
}

module.exports = {
  initReplays,
  handleHttp,
  begin,
  addSample,
  addRace,
  addEvent,
  clientLeft,
  finish,
  flushActive,
  list,
  get,
  siteStatusPublic,
  refreshSiteStatus,
  syncDebug: syncDebugState,
  syncNow: syncTick,
  _state: state,
};
