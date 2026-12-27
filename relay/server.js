'use strict';

/**
 * LAN-релей для сетевой игры fly-web.
 *
 * Что делает:
 *  - отдаёт статику игры (../public) — одна машина в локальной сети поднимает всё;
 *  - по WebSocket /ws принимает состояние игроков и раздаёт его всем в комнате.
 *
 * Топология «звезда»: у каждого клиента ОДНО соединение (с релеем), число
 * соединений O(N) — стабильно для десятков участников в в локальной сети.
 * Без auth-web/TURN и без интернета: всё локально, идентификация по имени.
 *
 * Протокол (JSON):
 *   клиент → релей: hello{name,admin?,station?,compadmin?,compview?} | lobby | create{title,max,pair?,director?}
 *                   | join{roomId} | quick | control{map,mode,started,max,title,race?}
 *                   | comp_create{title,classId,className,track,adminName,students[],stations[]}
 *                   | comp_sync | comp_start | comp_finish | comp_next
 *                   | comp_set_track{track} | comp_set_next_track{track,heatId?}
 *                   | comp_set_stations{stations[]} | comp_add_student{name,className?}
 *                   | comp_remove_student{sid}
 *                   | comp_assign{heatId,station,sid} | comp_close | st{p,q} | leave
 *   релей → клиент: lobby{rooms,maps,races,maxOptions,maxHard,self}
 *                   | welcome{self,room,participants,maps,races,maxOptions,maxHard,isAdmin}
 *                   | room{room,participants} | st{id,p,q}
 *                   | comp{comp,self} (состояние турнира; comp=null — турнира нет)
 *                   | error{message,code?} | ready/go/reset/race
 *
 * Соревнование (competition) — отдельный режим комнаты-наблюдателя:
 *   - админ создаёт турнир, сервер строит сетку заездов (до 6 гонщиков в заезде);
 *   - ученики подключаются по метке компьютера (?station=R109-01) без логина;
 *   - перед заездом сервер назначает ученика на подключённый компьютер;
 *   - старт/завершение/следующий заезд — только с экрана администратора.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const results = require('./results');
const replays = require('./replays');

/* Последняя линия обороны: релей живёт на машине в классе, где падение
   процесса = конец урока. Неизвестное исключение логируем и продолжаем;
   состояние турнира пишется на диск атомарно, поэтому продолжить безопасно.
   До старта сервера глотать исключения нельзя: иначе EADDRINUSE (второй
   запуск) или ошибка восстановления турнира оставят «живой» процесс,
   который ничего не обслуживает и не пишет внятной ошибки. */
let relayStarted = false;
function shutdown(code, reason) {
  if (reason) console.error('[relay] shutdown:', reason);
  try {
    if (!relayStarted) {
      process.exit(code);
    }
    const replaysOk = replays.flushActive('shutdown');
    const flushed = results.flushAll();
    if (!flushed.archive || !flushed.solo || !flushed.sync || !replaysOk) {
      console.error('[relay] shutdown flush incomplete:', Object.assign({ replays: replaysOk }, flushed));
      code = 1;
    }
  } catch (err) {
    console.error('[relay] shutdown flush failed:', err && err.stack ? err.stack : err);
    code = 1;
  }
  process.exit(code);
}
process.on('uncaughtException', (err) => {
  console.error('[relay] uncaught exception:', err && err.stack ? err.stack : err);
  /* После старта нельзя продолжать с потенциально повреждённым in-memory
     состоянием: сохраняем всё, что можем, и выходим под supervisor. */
  shutdown(1, 'uncaught exception');
});
process.on('unhandledRejection', (err) => {
  console.error('[relay] unhandled rejection:', err && err.stack ? err.stack : err);
});
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => shutdown(0, sig));
}

const PORT = parseInt(process.env.PORT || '8080', 10);
const PUBDIR = path.join(__dirname, '..', 'public');
/* Каталог изменяемого состояния. В тестах и при нескольких релеях его можно
   вынести через FLY_DATA_DIR; по умолчанию остаётся relay/data. */
const DATA_DIR = process.env.FLY_DATA_DIR
  ? path.resolve(String(process.env.FLY_DATA_DIR))
  : path.join(__dirname, 'data');

const MAPS = ['meadow', 'city', 'canyon', 'forest'];
const MODES = ['angle', 'acro'];
const DRONES = ['mini2', 'base', 'racing', 'hexa'];
const MOTORS = ['0802', '2306', '2807'];
const PROPS = ['2', '3', '5'];
const BATTERIES = ['2s', '3s', '4s', '6s'];
/* Гоночные трассы: стадионные UTT и лесная. ID общие с public/app.js. */
const RACES = ['utt1', 'utt2', 'utt5', 'utt4', 'forest', 'city', 'village', 'quarry', 'port', 'alpine', 'metro', 'skyport', 'foundry', 'city17', 'ravenholm'];
const MAX_OPTIONS = [2, 4, 6, 8];
const MAX_HARD = 8;
const PUBLIC_MAX = 4;                 // больше — только администратор
const PAIR_MAX = 3;                   // парная гонка: наблюдатель-админ + 2 гонщика
const DIRECTOR_MAX = 7;               // гонка с наблюдателем: админ + до 6 гонщиков
const DIRECTOR_RACERS = 6;
/* Соревнование: к комнате организатора могут подключаться наблюдатели
   (только просмотр). Они занимают отдельные слоты, не отнимая места у гонщиков. */
const COMP_VIEWERS_MAX = 8;
const COMP_ROOM_MAX = DIRECTOR_MAX + COMP_VIEWERS_MAX;
const ADMIN_KEY = process.env.ADMIN_KEY || ''; // ключ админа (если задан)
/* Необязательный allowlist для недоверенной LAN: список origin через запятую.
   Пусто — прежнее поведение (принимаем любой origin). */
const ALLOWED_ORIGINS = String(process.env.FLY_ALLOWED_ORIGINS || '')
  .split(',').map((s) => s.trim()).filter(Boolean);
const NAME_MAX = 24;
const ST_RATE = 40;        // st-сообщений в секунду на клиента
const CTRL_RATE = 30;      // прочих в секунду
const PING_MS = 30000;
const MAX_CLIENTS = 256;
/* 37 станций (6+7+24) могут прийти с одного NAT/прокси; лимит выше. */
const MAX_CLIENTS_PER_IP = 64;

/* Компьютеры аудиторий: метка передаётся в ?station=... (без логина ученика).
   В аудитории 109 — 6 машин, в 110 — 7, в 114 — 24. */
const STATIONS = ['R114-01', 'R114-02', 'R114-03', 'R114-17', 'R114-18', 'R114-19'];
const STATION_ROOMS = ['109', '110', '114'];
const STATION_ROOM_MAX = { '109': 6, '110': 7, '114': 24 };
function stationSortKey(id) {
  const m = /^R(109|110|114)-(\d{1,2})$/.exec(String(id || ''));
  if (!m) return 99999;
  return STATION_ROOMS.indexOf(m[1]) * 1000 + Number(m[2]);
}
const COMP_MAX = 6;                 // одновременно в заезде
const COMP_STUDENTS_MAX = 64;       // предохранитель для класса
const COMP_ROSTER_MAX = 1500;       // список auth-web для добавления между заездами
const COMP_CAMERA_PICK_MS = 10000;  // выбор камеры (C) перед отсчётом
const COMP_COUNTDOWN_MS = 5000;     // общий отсчёт до старта
const COMP_REBIND_GRACE_MS = 10000; // время на переподключение (F5/Wi-Fi) до DNF
const COMP_NAME_MAX = 60;
/* Форматы турнира:
   heats   — отборочные заезды с проходом лучших (режим по умолчанию);
   olympic — олимпийская сетка 1×1: в каждом заезде двое, проходит победитель;
   points  — накопление очков: заданное число раундов, все летают в каждом. */
const COMP_FORMATS = ['heats', 'olympic', 'points'];
const COMP_ROUNDS_MIN = 1;
const COMP_ROUNDS_MAX = 12;
const COMP_ROUNDS_DEFAULT = 3;
function sanitizeCompFormat(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  return COMP_FORMATS.includes(s) ? s : 'heats';
}
function sanitizeCompRounds(v) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return COMP_ROUNDS_DEFAULT;
  return Math.max(COMP_ROUNDS_MIN, Math.min(COMP_ROUNDS_MAX, n));
}
/* Набор трасс турнира: только известные ID, без повторов. Для «накопления
   очков» сервер назначает трассу каждому заезду случайно из этого набора. */
function compSanitizeTracks(raw) {
  const out = [];
  for (const v of (Array.isArray(raw) ? raw : [])) {
    const r = sanitizeRace(v);
    if (r && out.indexOf(r) < 0) out.push(r);
  }
  return out;
}
function compTrackPool() {
  if (!comp) return [];
  const list = compSanitizeTracks(comp.tracks);
  if (!list.length && sanitizeRace(comp.track)) list.push(comp.track);
  return list;
}
/* Список auth-web, переданный сайтом при создании турнира: из него
   администратор может добавлять участников между заездами. */
function compSanitizeRoster(raw) {
  const out = [];
  const seen = new Set();
  for (const item of (Array.isArray(raw) ? raw : [])) {
    if (!item || typeof item !== 'object') continue;
    const id = Number(item.id);
    if (!Number.isFinite(id) || id === 0 || seen.has(id)) continue;
    const name = sanitizeName(item.name, COMP_NAME_MAX);
    if (!name) continue;
    seen.add(id);
    out.push({
      id,
      name,
      className: sanitizeName(item.className || item.class_name || '', 60),
    });
    if (out.length >= COMP_ROSTER_MAX) break;
  }
  return out;
}
const COMP_TIMEOUT = {             // страховка на случай «зависшего» заезда
  utt1: 130000, utt2: 110000, utt5: 120000, utt4: 120000,
  forest: 330000, city: 350000, village: 370000,
  quarry: 390000, port: 350000, alpine: 410000,
  metro: 330000, skyport: 320000, foundry: 360000,
  city17: 310000, ravenholm: 410000,
};
/* Турнир сохраняется между перезапусками релея (каталог data/ в .gitignore). */
const COMP_STATE_DIR = DATA_DIR;
const COMP_STATE_FILE = path.join(COMP_STATE_DIR, 'competition.json');

/* ───────────────────────── HTTP: статика игры ───────────────────────── */
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; "
    + "img-src 'self' data:; connect-src 'self' ws: wss: https://auth.nayanovaacademy.ru; "
    + "font-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'self'; "
    + "form-action 'self'; frame-ancestors 'none'",
};
function withSecurity(headers) {
  return Object.assign({}, SECURITY_HEADERS, headers || {});
}
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

/* Запрос через HTTP-прокси приходит в absolute-form:
   «GET http://10.12.114.100:8080/style.css HTTP/1.1». Статический сервер и
   WebSocket-маршрут ждут origin-form «/style.css», поэтому нормализуем цель
   запроса до разбора пути и до проверки /ws. */
function normalizeRequestTarget(raw) {
  const text = String(raw == null ? '/' : raw);
  if (!/^(?:https?|wss?):\/\//i.test(text)) return text;
  try {
    const u = new URL(text);
    return (u.pathname || '/') + (u.search || '');
  } catch (_) {
    return text;
  }
}

function serveStatic(req, res) {
  /* decodeURIComponent кидает URIError на битой %-последовательности, а запрос
     приходит от кого угодно: без перехвата один GET /%E0%A4%A ронял релей
     (необработанное исключение → процесс). */
  let rel;
  try {
    rel = decodeURIComponent((normalizeRequestTarget(req.url) || '/').split('?')[0]);
  } catch (_) {
    res.writeHead(400, withSecurity({ 'Content-Type': 'text/plain; charset=utf-8' }));
    res.end('Bad request');
    return;
  }
  if (rel === '/' || rel === '') rel = '/index.html';
  /* NUL и управляющие символы в пути — сразу 400: fs.readFile синхронно
     бросает ERR_INVALID_ARG_VALUE на нулевом байте (RLY-12), и один
     GET /%00 ронял процесс. Также оборачиваем path/fs-вызовы в try/catch
     как страховку от любых синхронных throw. */
  if (/[\u0000-\u001F\u007F]/.test(rel)) {
    res.writeHead(400, withSecurity({ 'Content-Type': 'text/plain; charset=utf-8' }));
    res.end('Bad request');
    return;
  }
  let filePath;
  try {
    filePath = path.normalize(path.join(PUBDIR, rel));
  } catch (_) {
    res.writeHead(400, withSecurity({ 'Content-Type': 'text/plain; charset=utf-8' }));
    res.end('Bad request');
    return;
  }
  if (filePath !== PUBDIR && !filePath.startsWith(PUBDIR + path.sep)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  const readSafe = (file, cb) => {
    try {
      fs.readFile(file, cb);
    } catch (err) {
      cb(err || new Error('read failed'));
    }
  };
  readSafe(filePath, (err, data) => {
    if (err) {
      // SPA-фолбэк на index.html для несуществующих путей без расширения
      if (!path.extname(filePath)) {
        const indexFile = path.join(PUBDIR, 'index.html');
        readSafe(indexFile, (e2, d2) => {
          if (e2) { res.writeHead(404); res.end('Not found'); return; }
          res.writeHead(200, withSecurity({
            'Content-Type': MIME['.html'],
            'Cache-Control': 'no-cache, must-revalidate',
          }));
          res.end(d2);
        });
        return;
      }
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
    res.writeHead(200, withSecurity({
      'Content-Type': type,
      'Cache-Control': 'no-cache, must-revalidate',
    }));
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  req.url = normalizeRequestTarget(req.url);
  if (req.url === '/healthz') {
    res.writeHead(200, withSecurity({ 'Content-Type': 'text/plain' }));
    res.end('ok');
    return;
  }
  let urlObj = null;
  try { urlObj = new URL(req.url || '/', 'http://relay.local'); } catch (_) {}
  if (urlObj && results.handleHttp(req, res, urlObj)) return;
  if (urlObj && replays.handleHttp(req, res, urlObj)) return;
  serveStatic(req, res);
});

/* ───────────────────────── Состояние ───────────────────────── */
let userSeq = 0;
let roomSeq = 0;
const clients = new Map(); // ws -> client
const rooms = new Map();   // roomId -> room
let comp = null;           // активное соревнование (одно на релей)
let compHeatSeq = 0;

function sanitizeName(v, max = NAME_MAX) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, max);
}
/* Наклон FPV-камеры пилота (рад): игра ограничивает −40°…+60°, в эфире
   режиссёра применяется в «честном FPV» (DIR-01). */
function sanitizeCamTilt(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(-0.8, Math.min(1.1, Math.round(n * 1000) / 1000)) : 0;
}
/* Положение обоих стиков пилота: 4 числа −1…1 (левый X/Y, правый X/Y).
   Невалидный массив отбрасываем целиком, иначе клампим и округляем до 0.01. */
function sanitizeSticks(v) {
  if (!Array.isArray(v) || v.length < 4) return null;
  const out = [];
  for (let i = 0; i < 4; i++) {
    const n = Number(v[i]);
    if (!Number.isFinite(n)) return null;
    out.push(Math.max(-1, Math.min(1, Math.round(n * 100) / 100)));
  }
  return out;
}
function sanitizeResumeToken(v) {
  return String(v == null ? '' : v).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80);
}
function sanitizeMap(v) { return MAPS.includes(v) ? v : 'meadow'; }
function sanitizeMode(v) { return MODES.includes(v) ? v : 'angle'; }
function sanitizeChoice(list, v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  return list.includes(s) ? s : '';
}
function sanitizeDrone(v) { return sanitizeChoice(DRONES, v); }
function sanitizeMotor(v) { return sanitizeChoice(MOTORS, v); }
function sanitizeProp(v) { return sanitizeChoice(PROPS, v); }
function sanitizeBattery(v) { return sanitizeChoice(BATTERIES, v); }
function sanitizeCompDrone(v) { return sanitizeDrone(v) || 'mini2'; }
function sanitizeCompMotor(v) { return sanitizeMotor(v) || '2306'; }
function sanitizeCompProp(v) { return sanitizeProp(v) || '3'; }
function sanitizeCompBattery(v) { return sanitizeBattery(v) || '4s'; }
function sanitizeRace(v) { return RACES.includes(v) ? v : ''; }
function sanitizeStation(v) {
  const s = String(v == null ? '' : v).trim().toUpperCase();
  const m = /^R(109|110|114)-(\d{1,2})$/.exec(s);
  if (!m) return '';
  const num = Number(m[2]);
  const max = STATION_ROOM_MAX[m[1]] || 0;
  if (!Number.isFinite(num) || num < 1 || num > max) return '';
  return 'R' + m[1] + '-' + String(num).padStart(2, '0');
}
function allowedOptions(isAdmin) { return isAdmin ? MAX_OPTIONS : MAX_OPTIONS.filter((n) => n <= PUBLIC_MAX); }
function sanitizeMax(v, isAdmin) {
  let n = parseInt(v, 10);
  if (!MAX_OPTIONS.includes(n)) n = 4;
  if (!isAdmin && n > PUBLIC_MAX) n = PUBLIC_MAX;
  return n;
}
function newWatchToken() {
  return crypto.randomBytes(24).toString('hex');
}
function watchTokenMatches(raw) {
  const expected = comp && String(comp.watchToken || '');
  const got = String(raw || '');
  if (!expected || !got || expected.length !== got.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(got));
  } catch (_) {
    return false;
  }
}
/* Заезд с bye/пустым служебным heat не означает, что турнир уже стартовал:
   до первой реальной гонки можно менять трассу и тип. */
function compTournamentStarted() {
  if (!comp) return false;
  return compAllHeats().some((h) => {
    if (h.startToken) return true;
    if (h.status === 'pending' || h.status === 'running') return false;
    if (h.finishReason === 'bye' || h.finishReason === 'empty' || h.kind === 'skipped') return false;
    return (h.results || []).some((r) => r.done || r.failed);
  });
}
function compRaceElapsed(heat) {
  const started = Number(heat && heat.startedAt) || 0;
  return started > 0 ? Math.max(0, (Date.now() - started) / 1000) : 0;
}
/* Предупреждение о синхронизации повторов на сайт: показывается при старте
   заезда и на доске. Локальная запись при этом продолжается всегда. */
function replaySiteWarning() {
  const s = replays.siteStatusPublic();
  if (!s.configured) {
    return {
      code: 'replay_sync_disabled',
      message: 'Синхронизация повторов с сайтом не настроена — заезд будет записан только на локальном релее.',
    };
  }
  if (!s.online && s.lastCheckAt > 0) {
    return {
      code: 'replay_site_offline',
      message: 'Сайт недоступен — повторы останутся на локальном релее и отправятся позже.',
    };
  }
  if (s.full) {
    const mb = Number(s.limitBytes) > 0
      ? Math.max(1, Math.round(Number(s.limitBytes) / (1024 * 1024)))
      : 500;
    return {
      code: 'replay_site_full',
      message: 'На сайте закончилось место для повторов (' + mb + ' МБ) — этот заезд будет записан только на локальном релее. Скачайте и удалите старые записи на сайте.',
    };
  }
  if (s.near) {
    return {
      code: 'replay_site_near',
      message: 'На сайте осталось мало места для повторов — скачайте и удалите старые записи, иначе новые перестанут туда попадать.',
    };
  }
  return null;
}

/* ═══════════════════════════════════════════════════════════════════
   СОРЕВНОВАНИЕ
   Сервер строит турнирную сетку, назначает учеников на подключённые
   компьютеры и ведёт заезды (не более COMP_MAX гонщиков одновременно).
   ═══════════════════════════════════════════════════════════════════ */

function compFindHeat(heatId) {
  if (!comp) return null;
  const id = Number(heatId);
  for (const round of comp.rounds) {
    for (const heat of round.heats) {
      if (heat.id === id) return heat;
    }
  }
  return null;
}
function compAllHeats() {
  if (!comp) return [];
  const out = [];
  for (const round of comp.rounds) out.push(...round.heats);
  return out;
}
/* ─── Сохранение турнира между перезапусками релея ─── */
function compStateSnapshot() {
  if (!comp) return null;
  return {
    version: 1,
    savedAt: Date.now(),
    comp: {
      id: comp.id,
      title: comp.title,
      classId: comp.classId,
      className: comp.className,
      track: comp.track,
      tracks: compTrackPool(),
      mode: comp.mode,
      model: sanitizeCompDrone(comp.model),
      motor: sanitizeCompMotor(comp.motor),
      prop: sanitizeCompProp(comp.prop),
      battery: sanitizeCompBattery(comp.battery),
      format: comp.format || 'heats',
      roundCount: Number(comp.roundCount) || 0,
      rated: !!comp.rated,
      watchToken: String(comp.watchToken || ''),
      adminName: comp.adminName,
      createdAt: comp.createdAt,
      stationIds: (comp.stationIds || STATIONS).slice(),
      heatSize: Number(comp.heatSize) || COMP_MAX,
      seatMap: Object.assign({}, comp.seatMap || {}),
      students: comp.students.map((s) => ({
        id: Number(s.id),
        name: String(s.name),
        className: String(s.className || ''),
      })),
      roster: (comp.roster || []).map((s) => ({
        id: Number(s.id),
        name: String(s.name),
        className: String(s.className || ''),
      })),
      removedStudents: (comp.removedStudents || []).map((s) => ({
        id: Number(s.id),
        name: String(s.name),
        className: String(s.className || ''),
      })),
      rounds: comp.rounds.map((r) => ({
        index: Number(r.index) || 1,
        name: String(r.name || ''),
        qualify: Number(r.qualify) || 0,
        heats: r.heats.map((h) => ({
          id: Number(h.id),
          number: Number(h.number) || Number(h.id),
          round: Number(h.round) || Number(r.index) || 1,
          index: Number(h.index) || 1,
          label: String(h.label || ''),
          track: String(h.track || ''),
          participants: h.participants.slice(),
          extras: (h.extras || []).slice(),
          sources: h.sources.map((s) => ({ heatId: Number(s.heatId), place: Number(s.place) })),
          results: h.results.map((x) => ({
            sid: Number(x.sid),
            place: Number(x.place) || 0,
            fin: x.fin == null ? null : Number(x.fin),
            time: Number(x.time) || 0,
            prog: Number(x.prog) || 0,
            done: !!x.done,
            failed: !!x.failed,
            dns: !!x.dns,
          })),
          status: h.status,
          startedAt: Number(h.startedAt) || 0,
          assignments: h.assignments ? Object.assign({}, h.assignments) : null,
          qualifiers: h.qualifiers.slice(),
          kind: String(h.kind || ''),
          skipped: !!h.skipped,
          finishedAt: Number(h.finishedAt) || 0,
          finishReason: String(h.finishReason || ''),
          replayId: String(h.replayId || ''),
        })),
      })),
      currentHeatId: Number(comp.currentHeatId) || 0,
      nextHeatId: Number(comp.nextHeatId) || 0,
      activeHeatId: Number(comp.activeHeatId) || 0,
      lastHeatId: Number(comp.lastHeatId) || 0,
      phase: comp.phase,
      startAt: Number(comp.startAt) || 0,
      startsIn: Number(comp.startsIn) || 0,
    },
  };
}
function compClearState() {
  let ok = true;
  for (const file of [COMP_STATE_FILE, COMP_STATE_FILE + '.tmp']) {
    try { fs.rmSync(file, { force: true }); } catch (err) {
      ok = false;
      console.warn('[comp] state clear failed:', file, err && err.message ? err.message : err);
    }
  }
  return ok;
}
function compSaveState() {
  try {
    if (!comp) return compClearState();
    fs.mkdirSync(COMP_STATE_DIR, { recursive: true });
    const text = JSON.stringify(compStateSnapshot());
    const tmp = COMP_STATE_FILE + '.tmp';
    fs.writeFileSync(tmp, text, 'utf8');
    try {
      fs.renameSync(tmp, COMP_STATE_FILE);
    } catch (_) {
      /* Цель не удаляем: если rename не удался, копируем поверх, чтобы не
         потерять состояние турнира из-за секундной блокировки файла. */
      fs.copyFileSync(tmp, COMP_STATE_FILE);
      try { fs.unlinkSync(tmp); } catch (__) {}
    }
    return true;
  } catch (err) {
    console.warn('[comp] state save failed:', err && err.message ? err.message : err);
    return false;
  }
}
/* Восстановление турнира при старте релея. Незавершённый заезд (countdown/
   running) перезапускается с подготовки: результаты такого заезда не считаем. */
function compRestoreState() {
  if (comp) return false;
  let data = null;
  /* Если основной файл не успел появиться (kill во время записи), пробуем
     .tmp: compSaveState пишет именно туда перед rename. */
  for (const file of [COMP_STATE_FILE, COMP_STATE_FILE + '.tmp']) {
    try {
      if (!fs.existsSync(file)) continue;
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
      break;
    } catch (err) {
      console.warn('[comp] state restore skipped:', file, err && err.message ? err.message : err);
    }
  }
  if (!data) return false;
  const saved = data && data.comp;
  if (!saved || !Array.isArray(saved.students) || !saved.students.length
    || !Array.isArray(saved.rounds) || !saved.rounds.length) {
    console.warn('[comp] state restore skipped: empty/invalid file');
    return false;
  }

  const students = [];
  const seen = new Set();
  for (const s of saved.students) {
    const id = Number(s && s.id);
    if (!Number.isFinite(id) || id === 0 || seen.has(id)) continue;
    const name = sanitizeName(s.name, COMP_NAME_MAX);
    if (!name) continue;
    seen.add(id);
    students.push({ id, name, className: sanitizeName(s.className || s.class_name || '', 60) });
  }
  if (!students.length) {
    console.warn('[comp] state restore skipped: no valid students');
    return false;
  }
  const removedStudents = [];
  const removedSeen = new Set();
  for (const s of (Array.isArray(saved.removedStudents) ? saved.removedStudents : [])) {
    const id = Number(s && s.id);
    if (!Number.isFinite(id) || id === 0 || seen.has(id) || removedSeen.has(id)) continue;
    const name = sanitizeName(s.name, COMP_NAME_MAX);
    if (!name) continue;
    removedSeen.add(id);
    removedStudents.push({ id, name, className: sanitizeName(s.className || s.class_name || '', 60) });
  }
  const roster = compSanitizeRoster(saved.roster);

  const rounds = [];
  let maxHeatId = 0;
  for (const r of saved.rounds) {
    if (!r || !Array.isArray(r.heats)) continue;
    const heats = [];
    for (const h of r.heats) {
      if (!h) continue;
      const id = Number(h.id);
      if (!Number.isFinite(id) || id <= 0) continue;
      maxHeatId = Math.max(maxHeatId, id);
      const status = ['pending', 'running', 'done'].includes(h.status) ? h.status : 'pending';
      const participants = (Array.isArray(h.participants) ? h.participants : [])
        .map(Number).filter((sid) => seen.has(sid));
      const extras = (Array.isArray(h.extras) ? h.extras : [])
        .map(Number).filter((sid) => seen.has(sid));
      const sources = (Array.isArray(h.sources) ? h.sources : [])
        .map((s) => ({ heatId: Number(s && s.heatId), place: Number(s && s.place) }))
        .filter((s) => Number.isFinite(s.heatId) && s.heatId > 0 && Number.isFinite(s.place) && s.place > 0);
      const historySeen = new Set([...seen, ...removedSeen]);
      const results = (Array.isArray(h.results) ? h.results : []).map((x) => {
        const sid = Number(x && x.sid);
        if (!historySeen.has(sid)) return null;
        return {
          sid,
          place: Number(x.place) || 0,
          fin: x.fin == null ? null : (Number(x.fin) || 0),
          time: Number(x.time) || 0,
          prog: Number(x.prog) || 0,
          done: !!x.done,
          failed: !!x.failed,
          dns: !!x.dns,
        };
      }).filter(Boolean);
      let assignments = null;
      if (h.assignments && typeof h.assignments === 'object') {
        assignments = {};
        for (const [sid, station] of Object.entries(h.assignments)) {
          const n = Number(sid);
          const st = sanitizeStation(station);
          if (seen.has(n) && st) assignments[n] = st;
        }
      }
      const qualifiers = (Array.isArray(h.qualifiers) ? h.qualifiers : [])
        .map(Number).filter((sid) => seen.has(sid));
      heats.push({
        id,
        number: Number(h.number) || id,
        round: Number(h.round) || Number(r.index) || 1,
        index: Number(h.index) || heats.length + 1,
        label: sanitizeName(h.label, 30) || ('Заезд ' + id),
        track: sanitizeRace(h.track) || '',
        participants,
        extras,
        sources,
        results,
        live: {},
        status,
        startedAt: Number(h.startedAt) || 0,
        assignments,
        qualifiers,
        startToken: '',
        kind: sanitizeName(h.kind, 20),
        skipped: !!h.skipped,
        finishedAt: Number(h.finishedAt) || 0,
        finishReason: sanitizeName(h.finishReason, 40),
        replayId: /^[a-z0-9_-]{4,80}$/i.test(String(h.replayId || '')) ? String(h.replayId) : '',
        finishScheduled: false,
      });
    }
    if (heats.length) {
      rounds.push({
        index: Number(r.index) || rounds.length + 1,
        name: sanitizeName(r.name, 40) || ('Раунд ' + (rounds.length + 1)),
        qualify: Number(r.qualify) || 0,
        heats,
      });
    }
  }
  if (!rounds.length) {
    console.warn('[comp] state restore skipped: no valid heats');
    return false;
  }

  const stationIds = [];
  const rawStations = Array.isArray(saved.stationIds) ? saved.stationIds : STATIONS;
  for (const raw of rawStations) {
    const id = sanitizeStation(raw);
    if (id && stationIds.indexOf(id) < 0) stationIds.push(id);
  }
  stationIds.sort((a, b) => stationSortKey(a) - stationSortKey(b));
  if (!stationIds.length) stationIds.push(...STATIONS);
  let heatSize = Number(saved.heatSize) || Math.min(COMP_MAX, stationIds.length, students.length);
  heatSize = Math.max(1, Math.min(COMP_MAX, stationIds.length, students.length, heatSize));

  comp = {
    id: Number(saved.id) || Date.now(),
    title: sanitizeName(saved.title, 60) || 'Соревнование',
    classId: sanitizeName(saved.classId, 40),
    className: sanitizeName(saved.className, 60) || 'Класс',
    track: sanitizeRace(saved.track) || 'utt1',
    tracks: compSanitizeTracks(saved.tracks),
    mode: sanitizeMode(saved.mode),
    model: sanitizeCompDrone(saved.model),
    motor: sanitizeCompMotor(saved.motor),
    prop: sanitizeCompProp(saved.prop),
    battery: sanitizeCompBattery(saved.battery),
    format: sanitizeCompFormat(saved.format),
    roundCount: sanitizeCompRounds(saved.roundCount),
    rated: !!saved.rated,
    watchToken: /^[a-f0-9]{48}$/i.test(String(saved.watchToken || ''))
      ? String(saved.watchToken) : newWatchToken(),
    adminId: 0,
    adminName: sanitizeName(saved.adminName, COMP_NAME_MAX) || 'Учитель',
    createdAt: Number(saved.createdAt) || Date.now(),
    stationIds,
    heatSize,
    students,
    removedStudents,
    roster,
    rounds,
    seatMap: {},
    currentHeatId: Number(saved.currentHeatId) || 0,
    nextHeatId: Number(saved.nextHeatId) || 0,
    activeHeatId: Number(saved.activeHeatId) || 0,
    lastHeatId: Number(saved.lastHeatId) || 0,
    phase: ['prep', 'countdown', 'running', 'heat_done', 'finished'].includes(saved.phase)
      ? saved.phase : 'prep',
    startAt: 0,
    startsIn: 0,
    roomId: 0,
    phaseTimer: null,
    heatTimer: null,
  };
  /* Постоянные места участников: ученик остаётся за своим ПК между заездами. */
  if (saved.seatMap && typeof saved.seatMap === 'object') {
    const allowed = new Set(comp.stationIds);
    const taken = new Set();
    for (const [rawSid, rawStation] of Object.entries(saved.seatMap)) {
      const sid = Number(rawSid);
      const station = sanitizeStation(rawStation);
      if (!seen.has(sid) || !station || !allowed.has(station) || taken.has(station)) continue;
      comp.seatMap[sid] = station;
      taken.add(station);
    }
  }

  compHeatSeq = Math.max(compHeatSeq, maxHeatId);
  compResolveAdvances();
  compSkipEmptyLaterHeats();
  results.archiveAllDone(comp);

  /* Прерванный заезд нельзя честно продолжить после перезапуска релея. */
  let interrupted = null;
  if (comp.phase === 'countdown' || comp.phase === 'running') {
    interrupted = compFindHeat(comp.activeHeatId) || compFindHeat(comp.currentHeatId);
  }
  if (!interrupted) {
    for (const h of compAllHeats()) {
      if (h.status === 'running') { interrupted = h; break; }
    }
  }
  if (interrupted) {
    interrupted.status = 'pending';
    interrupted.live = {};
    interrupted.results = [];
    interrupted.assignments = null;
    interrupted.qualifiers = [];
    interrupted.startToken = '';
    interrupted.startedAt = 0;
    interrupted.skipped = false;
    interrupted.finishScheduled = false;
    if (comp.lastHeatId === interrupted.id) comp.lastHeatId = 0;
    comp.phase = 'prep';
    comp.currentHeatId = interrupted.id;
    comp.nextHeatId = interrupted.id;
    comp.activeHeatId = 0;
    comp.startAt = 0;
    comp.startsIn = 0;
  }

  if (!['prep', 'heat_done', 'finished'].includes(comp.phase)) comp.phase = 'prep';
  if (!compFindHeat(comp.currentHeatId)) comp.currentHeatId = 0;
  if (!compFindHeat(comp.nextHeatId)) comp.nextHeatId = 0;
  if (!compFindHeat(comp.lastHeatId)) comp.lastHeatId = 0;

  if (comp.phase === 'prep') {
    const cur = compFindHeat(comp.currentHeatId);
    if (!cur || cur.status !== 'pending') {
      const next = compNextPendingHeat();
      if (next) {
        comp.currentHeatId = next.id;
        comp.nextHeatId = next.id;
      } else {
        comp.phase = compAllHeatsDone() ? 'finished' : 'heat_done';
        comp.currentHeatId = 0;
        comp.nextHeatId = 0;
      }
    } else {
      comp.nextHeatId = cur.id;
    }
  }
  if (comp.phase === 'heat_done') {
    if (!comp.lastHeatId) {
      const done = compAllHeats().filter((h) => h.status === 'done');
      if (done.length) comp.lastHeatId = done[done.length - 1].id;
    }
    const next = compNextPendingHeat();
    comp.nextHeatId = next ? next.id : 0;
    if (!comp.nextHeatId && compAllHeatsDone()) comp.phase = 'finished';
  }
  if (comp.phase === 'finished') {
    comp.currentHeatId = 0;
    comp.nextHeatId = 0;
    comp.activeHeatId = 0;
  }
  comp.activeHeatId = 0;
  comp.startAt = 0;
  comp.startsIn = 0;

  const prepHeat = compFindHeat(comp.currentHeatId) || compFindHeat(comp.nextHeatId);
  if (prepHeat && sanitizeRace(prepHeat.track)) comp.track = prepHeat.track;

  const room = {
    id: ++roomSeq,
    title: comp.title,
    map: 'meadow',
    params: {
      mode: comp.mode,
      model: sanitizeCompDrone(comp.model),
      motor: sanitizeCompMotor(comp.motor),
      prop: sanitizeCompProp(comp.prop),
      battery: sanitizeCompBattery(comp.battery),
      director: true,
      competition: true,
      racersMax: COMP_MAX,
      race: comp.track,
    },
    pair: false,
    director: true,
    started: comp.phase !== 'prep',
    max: COMP_ROOM_MAX,
    hostId: 0,
    createdAt: Date.now(),
    members: new Map(),
  };
  rooms.set(room.id, room);
  comp.roomId = room.id;
  console.log('[comp] restored:', comp.title, '·', comp.phase, '·', comp.students.length, 'уч.');
  compSaveState();
  return true;
}
function compStudentName(sid) {
  if (!comp) return 'Ученик';
  const id = Number(sid);
  const s = comp.students.find((x) => Number(x.id) === id)
    || (comp.removedStudents || []).find((x) => Number(x.id) === id);
  return s ? s.name : ('Ученик ' + id);
}
function compStudentExists(sid) {
  return !!(comp && comp.students.some((s) => Number(s.id) === Number(sid)));
}
function compStationClient(station) {
  for (const c of clients.values()) {
    if (c.station === station && c.ws && c.ws.readyState === 1) return c;
  }
  return null;
}
function compConnectedStations() {
  const room = comp && rooms.get(comp.roomId);
  const allowed = (comp && Array.isArray(comp.stationIds) && comp.stationIds.length)
    ? comp.stationIds : STATIONS;
  return allowed.map((id) => {
    const client = compStationClient(id);
    return {
      id,
      connected: !!(client && room && client.roomId === room.id),
      client: client || null,
    };
  });
}
/* Разбить список на группы не больше COMP_MAX (по возможности равные). */
function compChunk(items, max) {
  const n = items.length;
  if (!n) return [];
  const count = Math.ceil(n / max);
  const base = Math.floor(n / count);
  const rem = n % count;
  const out = [];
  let pos = 0;
  for (let i = 0; i < count; i++) {
    const size = base + (i < rem ? 1 : 0);
    out.push(items.slice(pos, pos + size));
    pos += size;
  }
  return out;
}
function compNewHeat(round, index, participants, sources) {
  const number = ++compHeatSeq;
  return {
    id: number,
    number,
    round,
    index,
    label: 'Заезд ' + number,
    participants: participants.slice(),
    extras: [],
    sources: (sources || []).slice(),
    kind: '',
    results: [],
    live: {},
    status: 'pending',
    startedAt: 0,
    assignments: null,
    qualifiers: [],
    startToken: '',
    finishReason: '',
  };
}
/* Сетка «заезды с отбором»: группы по heatSize, из каждого проходит
   floor(heatSize / число заездов) лучших; каждый выбывший получает место. */
function compBuildHeats(students) {
  compHeatSeq = 0;
  const ids = students.map((s) => s.id);
  let cap = Math.max(1, Math.min(COMP_MAX, Number(comp && comp.heatSize) || COMP_MAX));
  if (cap < 2 && ids.length > 1) cap = 2;   // защита от зацикливания; старт всё равно потребует 2 ПК
  const firstGroups = compChunk(ids, cap);
  const firstHeats = firstGroups.map((parts, i) => compNewHeat(1, i + 1, parts, []));
  const rounds = [{
    index: 1,
    name: firstHeats.length > 1 ? 'Отборочные заезды' : 'Финал',
    heats: firstHeats,
  }];
  let prev = firstHeats;
  let roundIndex = 1;
  while (prev.length > 1) {
    const q = Math.max(1, Math.floor(cap / prev.length));
    /* Фиксируем число проходящих на раунд: heatSize может измениться
       (добавили участника), и пересчёт q на финише разошёлся бы с сеткой. */
    rounds[rounds.length - 1].qualify = q;
    const sources = [];
    for (const heat of prev) {
      for (let place = 1; place <= q; place++) sources.push({ heatId: heat.id, place });
    }
    const groups = compChunk(sources, cap);
    const heats = groups.map((srcs, i) => compNewHeat(roundIndex + 1, i + 1, [], srcs));
    const isFinal = heats.length === 1;
    rounds.push({
      index: roundIndex + 1,
      name: isFinal ? 'Финал' : ('Раунд ' + (roundIndex + 1)),
      heats,
    });
    prev = heats;
    roundIndex++;
    if (isFinal) break;
  }
  return { rounds, heats: rounds.flatMap((r) => r.heats) };
}
/* Название раунда олимпийской сетки по числу заездов в нём. */
function compOlympicRoundName(heatsCount, round) {
  if (heatsCount <= 1) return 'Финал';
  if (heatsCount === 2) return '1/2 финала';
  if (heatsCount === 4) return '1/4 финала';
  if (heatsCount === 8) return '1/8 финала';
  return 'Раунд ' + (round || 1);
}
/* Олимпийская сетка 1×1: в заезде двое, дальше идёт только победитель.
   При нечётном числе участников один проходит без гонки (bye). */
function compBuildOlympic(students) {
  compHeatSeq = 0;
  const ids = students.map((s) => s.id);
  const rounds = [];
  let prev = [];
  for (let i = 0; i < ids.length; i += 2) {
    prev.push(compNewHeat(1, prev.length + 1, ids.slice(i, i + 2), []));
  }
  if (!prev.length) return { rounds: [], heats: [] };
  rounds.push({ index: 1, name: compOlympicRoundName(prev.length, 1), heats: prev });
  let round = 1;
  while (prev.length > 1) {
    round++;
    const next = [];
    for (let i = 0; i < prev.length; i += 2) {
      const srcs = [{ heatId: prev[i].id, place: 1 }];
      if (prev[i + 1]) srcs.push({ heatId: prev[i + 1].id, place: 1 });
      next.push(compNewHeat(round, next.length + 1, [], srcs));
    }
    rounds.push({ index: round, name: compOlympicRoundName(next.length, round), heats: next });
    prev = next;
  }
  /* Матч за 3-е место: между проигравшими полуфиналов, перед финалом. */
  if (rounds.length >= 2) {
    const finalRound = rounds[rounds.length - 1];
    const semiRound = rounds[rounds.length - 2];
    if (finalRound.heats.length === 1 && semiRound.heats.length === 2) {
      const bronze = compNewHeat(semiRound.index + 1, 1, [], [
        { heatId: semiRound.heats[0].id, place: 2 },
        { heatId: semiRound.heats[1].id, place: 2 },
      ]);
      bronze.kind = 'bronze';
      bronze.label = 'Заезд за 3-е место';
      finalRound.index += 1;
      finalRound.heats[0].round = finalRound.index;
      finalRound.heats[0].kind = 'final';
      finalRound.heats[0].label = 'Финал';
      rounds.splice(rounds.length - 1, 0, {
        index: bronze.round,
        name: 'За 3-е место',
        heats: [bronze],
      });
    }
  }
  return { rounds, heats: rounds.flatMap((r) => r.heats) };
}
/* Ключ пары участников — чтобы помнить, кто с кем уже летал. */
function compPairKey(a, b) {
  const x = Number(a);
  const y = Number(b);
  return x < y ? x + ':' + y : y + ':' + x;
}
/* Разбить участников на группы так, чтобы в этом раунде было как можно
   меньше повторных соперников: каждый следующий участник идёт в группу,
   где он меньше всех встречался, при равных условиях — в меньшую. */
function compPointsGroups(ids, cap, met) {
  const count = Math.max(1, Math.ceil(ids.length / cap));
  const groups = Array.from({ length: count }, () => []);
  for (const sid of ids) {
    let best = -1;
    let bestScore = Infinity;
    for (let gi = 0; gi < groups.length; gi++) {
      const g = groups[gi];
      if (g.length >= cap) continue;
      let repeats = 0;
      for (const other of g) {
        if (met.has(compPairKey(sid, other))) repeats++;
      }
      const score = repeats * 100 + g.length / cap;
      if (score < bestScore) { bestScore = score; best = gi; }
    }
    if (best < 0) {
      best = 0;
      for (let gi = 1; gi < groups.length; gi++) {
        if (groups[gi].length < groups[best].length) best = gi;
      }
    }
    groups[best].push(sid);
  }
  return groups.filter((g) => g.length);
}
/* Локальное улучшение групп: меняем участников местами между группами,
   пока это уменьшает число повторных соперников в этом раунде. */
function compSwapImprove(groups, met) {
  const groupCost = (g) => {
    let c = 0;
    for (let i = 0; i < g.length; i++) {
      for (let j = i + 1; j < g.length; j++) {
        const n = (met.get(compPairKey(g[i], g[j])) || 0) + 1;
        c += n * n;   // выпуклая цена: третья встреча дороже двух вторых
      }
    }
    return c;
  };
  for (let pass = 0; pass < 20; pass++) {
    let improved = false;
    for (let a = 0; a < groups.length; a++) {
      for (let b = a + 1; b < groups.length; b++) {
        for (let i = 0; i < groups[a].length; i++) {
          for (let j = 0; j < groups[b].length; j++) {
            const before = groupCost(groups[a]) + groupCost(groups[b]);
            const p = groups[a][i];
            const q = groups[b][j];
            groups[a][i] = q;
            groups[b][j] = p;
            if (groupCost(groups[a]) + groupCost(groups[b]) < before) {
              improved = true;
            } else {
              groups[a][i] = p;
              groups[b][j] = q;
            }
          }
        }
      }
    }
    if (!improved) break;
  }
  return groups;
}
/* Глобальная донастройка расписания: перестановки между группами одного
   раунда, уменьшающие число повторных встреч (выпуклая цена c²). */
function compOptimizePoints(rounds) {
  const counts = new Map();
  const bump = (a, b, d) => {
    const k = compPairKey(a, b);
    const c = (counts.get(k) || 0) + d;
    if (c <= 0) counts.delete(k); else counts.set(k, c);
  };
  for (const round of rounds) {
    for (const h of round.heats) {
      const p = h.participants;
      for (let i = 0; i < p.length; i++) {
        for (let j = i + 1; j < p.length; j++) bump(p[i], p[j], +1);
      }
    }
  }
  let seed = 1234567;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const cost = (c) => c * c;
  let idle = 0;
  for (let attempt = 0; attempt < 20000 && idle < 4000; attempt++) {
    const round = rounds[Math.floor(rnd() * rounds.length)];
    if (!round || round.heats.length < 2) { idle++; continue; }
    const ai = Math.floor(rnd() * round.heats.length);
    let bi = Math.floor(rnd() * round.heats.length);
    if (bi === ai) bi = (bi + 1) % round.heats.length;
    const A = round.heats[ai].participants;
    const B = round.heats[bi].participants;
    if (!A.length || !B.length) { idle++; continue; }
    const i = Math.floor(rnd() * A.length);
    const j = Math.floor(rnd() * B.length);
    const p = A[i];
    const q = B[j];
    const moves = [];
    for (const x of A) if (x !== p) moves.push([p, x, -1]);
    for (const y of B) if (y !== q) moves.push([q, y, -1]);
    for (const x of A) if (x !== p) moves.push([q, x, +1]);
    for (const y of B) if (y !== q) moves.push([p, y, +1]);
    let delta = 0;
    for (const [u, v, d] of moves) {
      const c = counts.get(compPairKey(u, v)) || 0;
      delta += cost(c + d) - cost(c);
    }
    if (delta < 0) {
      for (const [u, v, d] of moves) bump(u, v, d);
      A[i] = q;
      B[j] = p;
      idle = 0;
    } else {
      idle++;
    }
  }
  return rounds;
}
/* Накопление очков: заданное число раундов, в каждом летают все участники.
   Группы пересобираются от раунда к раунду так, чтобы соперники менялись. */
function compBuildPoints(students) {
  compHeatSeq = 0;
  const cap = Math.max(2, Math.min(COMP_MAX, Number(comp && comp.heatSize) || COMP_MAX));
  const roundCount = Math.max(COMP_ROUNDS_MIN,
    Math.min(COMP_ROUNDS_MAX, Number(comp && comp.roundCount) || COMP_ROUNDS_DEFAULT));
  const ids = students.map((s) => s.id);
  const met = new Map();
  const rounds = [];
  for (let r = 1; r <= roundCount; r++) {
    let groups;
    if (r === 1) {
      groups = compChunk(ids, cap);
    } else {
      groups = compPointsGroups(ids, cap, met);
      compSwapImprove(groups, met);
    }
    const heats = groups.map((parts, i) => compNewHeat(r, i + 1, parts, []));
    rounds.push({ index: r, name: roundCount > 1 ? ('Раунд ' + r) : 'Заезды', heats });
    for (const g of groups) {
      for (let i = 0; i < g.length; i++) {
        for (let j = i + 1; j < g.length; j++) {
          const k = compPairKey(g[i], g[j]);
          met.set(k, (met.get(k) || 0) + 1);
        }
      }
    }
  }
  compOptimizePoints(rounds);
  /* «Накопление очков»: каждой гонке — случайная трасса из выбранных.
     Колода перетасовывается заново, когда исчерпана, поэтому при достаточном
     числе заездов успевают выпасть все трассы, а подряд одна и та же не идёт. */
  const tracks = compTrackPool();
  if (tracks.length > 1) {
    let deck = [];
    let prev = '';
    for (const round of rounds) {
      for (const heat of round.heats) {
        if (!deck.length) {
          deck = tracks.slice();
          for (let i = deck.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            const t = deck[i];
            deck[i] = deck[j];
            deck[j] = t;
          }
          if (deck.length > 1 && deck[0] === prev) {
            const t = deck[0];
            deck[0] = deck[1];
            deck[1] = t;
          }
        }
        heat.track = deck.shift();
        prev = heat.track;
      }
    }
  }
  return { rounds, heats: rounds.flatMap((x) => x.heats) };
}
function compBuildBracket(students) {
  const format = (comp && comp.format) || 'heats';
  if (format === 'olympic') return compBuildOlympic(students);
  if (format === 'points') return compBuildPoints(students);
  return compBuildHeats(students);
}
/* Заполнить участников следующего раунда по результатам source-заездов.
   Возвращает true, если состав какого-то заезда изменился. */
function compHeatCapacity() {
  if (!comp) return COMP_MAX;
  const seats = (Array.isArray(comp.stationIds) && comp.stationIds.length
    ? comp.stationIds : STATIONS).length;
  return Math.max(1, Math.min(COMP_MAX, seats, Number(comp.heatSize) || COMP_MAX));
}
function compHeatReserved(heat) {
  return Array.isArray(heat && heat.sources) ? heat.sources.length : 0;
}
function compHeatHasRoom(heat, cap) {
  if (!heat) return false;
  const limit = Math.max(1, Number(cap) || compHeatCapacity());
  /* Источники ещё не сыграны, но каждое место в них уже зарезервировано:
     extras не должны занять будущие места квалифицировавшихся. */
  return (heat.participants || []).length + compHeatReserved(heat) < limit;
}
function compFillSourcesOnce() {
  if (!comp) return false;
  let changed = false;
  const cap = compHeatCapacity();
  for (const heat of compAllHeats()) {
    if (!heat.sources.length) continue;
    if (!Array.isArray(heat.extras)) heat.extras = [];
    /* «Добавленные между заездами» участники остаются в заезде, даже если
       его состав ещё добирается по результатам предыдущих заездов. */
    const extras = heat.extras.filter((sid) => compStudentExists(sid));
    if (extras.length !== heat.extras.length) {
      heat.extras = extras;
      changed = true;
    }
    const maxExtras = Math.max(0, cap - heat.sources.length);
    if (extras.length > maxExtras) {
      heat.extras = extras.slice(0, maxExtras);
      changed = true;
    }
    const sourceHeats = heat.sources.map((s) => compFindHeat(s.heatId));
    if (!sourceHeats.every((h) => h && h.status === 'done')) {
      const pendingParts = heat.extras.slice(0, maxExtras);
      if (heat.participants.join(',') !== pendingParts.join(',')) {
        heat.participants = pendingParts;
        changed = true;
      }
      continue;
    }
    const parts = [];
    for (const src of heat.sources) {
      const sh = compFindHeat(src.heatId);
      const res = sh && sh.results.find((r) => r.place === src.place);
      if (res && !res.failed && compStudentExists(res.sid)
        && parts.indexOf(res.sid) < 0 && parts.length < cap) parts.push(res.sid);
    }
    for (const sid of heat.extras) {
      if (parts.indexOf(sid) < 0 && parts.length < cap) parts.push(sid);
    }
    if (parts.join(',') !== heat.participants.join(',')) {
      heat.participants = parts;
      changed = true;
    }
  }
  return changed;
}
/* Олимпийская сетка: если в заезде остался один участник — он проходит без гонки. */
function compAutoFinishByes() {
  if (!comp || (comp.format || 'heats') !== 'olympic') return false;
  let changed = false;
  for (const heat of compAllHeats()) {
    if (heat.status !== 'pending' || heat.participants.length !== 1) continue;
    const sid = heat.participants[0];
    heat.status = 'done';
    heat.finishedAt = Date.now();
    heat.finishReason = 'bye';
    heat.results = [{ sid, place: 1, fin: null, time: 0, prog: 0, done: true, failed: false }];
    heat.qualifiers = [sid];
    changed = true;
  }
  return changed;
}
/* Досчитать проходы и bye-заезды до устойчивого состояния. */
function compResolveAdvances() {
  if (!comp) return;
  for (let guard = 0; guard < 100; guard++) {
    const filled = compFillSourcesOnce();
    const byes = compAutoFinishByes();
    if (!filled && !byes) break;
  }
}
function compNextPendingHeat() {
  if (!comp) return null;
  for (const round of comp.rounds) {
    for (const heat of round.heats) {
      if (heat.status === 'pending' && heat.participants.length) return heat;
    }
  }
  return null;
}
/* Пересчитать указатели текущего/следующего заезда после изменения состава
   (добавление/удаление участника могло опустошить или добавить заезд). */
function compRefreshQueue() {
  if (!comp) return;
  if (comp.phase === 'prep') {
    const cur = compFindHeat(comp.currentHeatId);
    if (!cur || cur.status !== 'pending') {
      const next = compNextPendingHeat();
      comp.currentHeatId = next ? next.id : 0;
      comp.nextHeatId = comp.currentHeatId;
      if (!next) comp.phase = 'finished';
    }
  } else if (comp.phase === 'heat_done') {
    const next = compNextPendingHeat();
    comp.nextHeatId = next ? next.id : 0;
    if (!next && compAllHeatsDone()) comp.phase = 'finished';
  }
  if (comp.phase === 'finished') {
    comp.currentHeatId = 0;
    comp.nextHeatId = 0;
    comp.activeHeatId = 0;
  }
}
/* Пропустить заезд, в который никто не прошёл (все источники завершены,
   но участников нет). Иначе турнир зависнет на пустом финале. */
function compSkipEmptyLaterHeats() {
  if (!comp) return;
  for (const h of compAllHeats()) {
    if (h.status !== 'pending' || !h.sources.length || h.participants.length) continue;
    const sourcesDone = h.sources.every((src) => {
      const sh = compFindHeat(src.heatId);
      return !!(sh && sh.status === 'done');
    });
    if (!sourcesDone) continue;
    h.status = 'done';
    h.skipped = true;
    h.results = [];
    h.qualifiers = [];
  }
}
function compAllHeatsDone() {
  return compAllHeats().every((h) => h.status === 'done');
}
/* ─── Постоянные места: участник сидит за своим ПК во всех заездах ─── */
/* Компьютеров, выделенных соревнованию (в т.ч. временно отключённых). */
function compSeatCount() {
  if (!comp) return 0;
  const ids = Array.isArray(comp.stationIds) && comp.stationIds.length
    ? comp.stationIds : STATIONS;
  return ids.length;
}
/* Места имеет смысл закреплять, когда участников не больше, чем компьютеров:
   каждому ученику хватает отдельного ПК на весь турнир. */
function compSeatsStable() {
  return !!comp && comp.students.length <= compSeatCount();
}
/* Запомнить, кто за каким ПК сидел в заезде. При ручной пересадке занятый ПК
   меняет владельцев местами, чтобы постоянные места не конфликтовали. */
function compRememberSeats(assignments) {
  if (!comp || !assignments) return;
  const seats = Object.assign({}, comp.seatMap || {});
  for (const [rawSid, rawStation] of Object.entries(assignments)) {
    const sid = Number(rawSid);
    const station = sanitizeStation(rawStation);
    if (!sid || !station) continue;
    const prevStation = sanitizeStation(seats[sid]);
    const holder = Object.keys(seats).find((other) => Number(other) !== sid && seats[other] === station);
    if (holder != null) {
      if (prevStation) seats[holder] = prevStation;
      else delete seats[holder];
    }
    seats[sid] = station;
  }
  comp.seatMap = seats;
}
/* Предварительное назначение учеников на подключённые ПК (до старта).
   Если админ уже расставил участников вручную (heat.assignments), уважаем
   его выбор: недостающие места не заполняем автоматически, пока он сам
   не посадит всех участников заезда. */
function compPreviewAssignments(heat) {
  const connected = compConnectedStations().filter((s) => s.connected);
  const map = {};
  const missing = [];
  if (heat) {
    const manual = heat.assignments && typeof heat.assignments === 'object' ? heat.assignments : null;
    if (manual) {
      const used = new Set();
      heat.participants.forEach((sid) => {
        const st = sanitizeStation(manual[sid]);
        if (st && connected.some((s) => s.id === st) && !used.has(st)) {
          map[sid] = st;
          used.add(st);
        } else {
          missing.push(sid);
        }
      });
    } else {
      const used = new Set();
      const seats = compSeatsStable() ? (comp.seatMap || {}) : {};
      /* Сначала — прежние места участников этого заезда. */
      heat.participants.forEach((sid) => {
        const st = sanitizeStation(seats[sid]);
        if (st && !used.has(st) && connected.some((s) => s.id === st)) {
          map[sid] = st;
          used.add(st);
        }
      });
      /* Остальным — свободные компьютеры по порядку. */
      heat.participants.forEach((sid) => {
        if (map[sid]) return;
        const free = connected.find((s) => !used.has(s.id));
        if (free) {
          map[sid] = free.id;
          used.add(free.id);
        } else {
          missing.push(sid);
        }
      });
    }
  }
  return { map, missing, ready: !!heat && heat.participants.length > 0 && missing.length === 0, connected };
}
function compHeatAssignments(heat) {
  if (!heat) return {};
  if (heat.status === 'pending') return compPreviewAssignments(heat).map;
  if (heat.assignments) return heat.assignments;
  return {};
}
function compAssignmentForStation(station) {
  if (!comp) return 0;
  let heat = compFindHeat(comp.activeHeatId);
  if (!heat && comp.phase === 'prep') heat = compFindHeat(comp.currentHeatId);
  if (!heat) heat = compFindHeat(comp.lastHeatId);
  let map = compHeatAssignments(heat);
  for (const [sid, st] of Object.entries(map)) {
    if (st === station) return Number(sid);
  }
  /* После заезда/финала: последний ученик, который сидел за этим ПК. */
  if (comp.phase === 'heat_done' || comp.phase === 'finished') {
    let bestHeat = null;
    let bestSid = 0;
    for (const h of compAllHeats()) {
      if (!h.assignments) continue;
      for (const [sid, st] of Object.entries(h.assignments)) {
        if (st === station && (!bestHeat || h.id > bestHeat.id)) {
          bestHeat = h;
          bestSid = Number(sid);
        }
      }
    }
    if (bestSid) return bestSid;
  }
  return 0;
}
function compParticipantName(room, client) {
  if (!comp) return client.name;
  if (client.id === comp.adminId) return comp.adminName || client.name;
  if (!client.station) return client.name;
  const sid = compAssignmentForStation(client.station);
  return sid ? compStudentName(sid) : client.station;
}
function compClearClientAssignments() {
  if (!comp) return;
  const room = rooms.get(comp.roomId);
  if (!room) return;
  for (const c of room.members.values()) {
    c.compHeatId = 0;
    c.compSid = 0;
  }
}
function compClientActive(client, room) {
  return !!(comp && comp.activeHeatId && room && client.roomId === room.id
    && client.compHeatId === comp.activeHeatId && client.compSid);
}
/* Перепривязка станции к активному заезду после переподключения: compSid
   выдаётся только в compStartHeat, поэтому обновление страницы или обрыв
   Wi-Fi оставляли ученика без права прислать результат (заезд ждал таймаут).
   Сход, записанный обрывом связи, снимаем — ученик вернулся в заезд. */
function compRebindStation(client) {
  if (!comp || !client || !client.station) return;
  if (comp.phase !== 'countdown' && comp.phase !== 'running') return;
  const heat = compFindHeat(comp.activeHeatId);
  if (!heat || heat.status !== 'running') return;
  const map = compHeatAssignments(heat) || {};
  for (const [sid, station] of Object.entries(map)) {
    if (station !== client.station) continue;
    const n = Number(sid);
    if (!n || !heat.participants.includes(n)) return;
    client.compSid = n;
    client.compHeatId = heat.id;
    const live = heat.live && heat.live[n];
    /* Снимаем только провизорный DNF этого участника. Явно присланный
       сход и финиш остаются терминальными. */
    if (live && live.disconnected && !live.done) delete heat.live[n];
    if (heat.finishTimer) { clearTimeout(heat.finishTimer); heat.finishTimer = null; }
    heat.finishScheduled = false;
    const remaining = compNextRebindDelay(heat);
    const allDone = (heat.participants || []).every((sid) => {
      const r = heat.live && heat.live[sid];
      return !!(r && (r.done || r.failed));
    });
    if (allDone) compScheduleFinish(heat, 'rebind-all-done', Math.max(150, remaining));
    return;
  }
}
/* Очки в режиме накопления: фиксированная таблица по месту в заезде,
   чтобы нечётные по размеру заезды не давали преимущества. */
const COMP_POINTS = [25, 22, 20, 18, 16, 15];
function compPointsForPlace(place) {
  const p = Math.max(1, Math.round(Number(place) || 99));
  return COMP_POINTS[p - 1] != null ? COMP_POINTS[p - 1] : 10;
}
function compPointsStandings() {
  if (!comp) return [];
  const totals = new Map();
  for (const heat of compAllHeats()) {
    if (heat.status !== 'done') continue;
    for (const r of heat.results) {
      const t = totals.get(r.sid) || { points: 0, time: 0, races: 0, wins: 0, dnf: 0 };
      t.races += 1;
      if (r.failed) {
        t.dnf += 1;
      } else {
        t.points += compPointsForPlace(r.place);
        if (r.fin != null) t.time += Number(r.fin) || 0;
        if (Number(r.place) === 1) t.wins += 1;
      }
      totals.set(r.sid, t);
    }
  }
  const rows = comp.students.map((s) => {
    const t = totals.get(s.id) || { points: 0, time: 0, races: 0, wins: 0, dnf: 0 };
    return {
      sid: s.id,
      name: s.name,
      status: 'points',
      note: t.points + ' очк.',
      points: t.points,
      time: t.time,
      races: t.races,
      wins: t.wins,
      dnf: t.dnf,
      fin: null,
    };
  });
  rows.sort((a, b) => (b.points - a.points)
    || (a.dnf - b.dnf)
    || (a.time - b.time)
    || a.name.localeCompare(b.name, 'ru'));
  return rows.map((r, i) => Object.assign(r, { place: i + 1 }));
}
function compStandings() {
  if (!comp) return [];
  if ((comp.format || 'heats') === 'points') return compPointsStandings();
  return compElimStandings();
}
function compElimStandings() {
  if (!comp) return [];
  const finalRound = comp.rounds[comp.rounds.length - 1];
  const finalHeat = finalRound && finalRound.heats[0];
  const finalDone = !!(finalHeat && finalHeat.status === 'done');
  const finalSids = new Set(finalDone ? finalHeat.results.map((r) => r.sid) : []);

  /* Последний завершённый результат и следующий (незавершённый) заезд. */
  const latest = new Map();
  const pending = new Map();
  for (const heat of compAllHeats()) {
    if (heat.status === 'done') {
      for (const r of heat.results) {
        const prev = latest.get(r.sid);
        if (!prev || heat.id > prev.heat.id) latest.set(r.sid, { result: r, heat });
      }
    } else {
      for (const sid of heat.participants) {
        if (!pending.has(sid)) pending.set(sid, heat);
      }
    }
  }

  const rows = [];
  for (const student of comp.students) {
    const sid = student.id;
    const name = student.name;
    if (finalDone && finalSids.has(sid)) {
      const r = finalHeat.results.find((x) => x.sid === sid);
      rows.push({
        sid, name,
        status: 'final',
        note: r && r.failed ? 'сход в финале' : 'финал',
        fin: r ? r.fin : null,
        time: r ? r.time : 0,
        prog: r ? r.prog : 0,
        _s: { kind: 0, round: finalHeat.round, place: r ? r.place : 99, fin: r ? r.fin : null, prog: r ? r.prog : 0 },
      });
      continue;
    }

    const p = pending.get(sid);
    const last = latest.get(sid);
    if (p) {
      const live = p.live && p.live[sid];
      const livePlace = live ? (live.done ? 1 : (live.failed ? 99 : 10)) : (last ? last.result.place : 99);
      rows.push({
        sid, name,
        status: 'active',
        note: live ? (live.done ? 'финиш' : (live.failed ? 'сход' : 'в игре'))
          : (p.status === 'running' ? 'в игре' : 'ожидание'),
        fin: live ? live.fin : (last ? last.result.fin : null),
        time: live ? live.time : 0,
        prog: live ? live.prog : 0,
        _s: { kind: 0, round: p.round, place: livePlace, fin: live ? live.fin : null, prog: live ? live.prog : 0 },
      });
      continue;
    }

    const qualified = !finalDone && last && last.heat.qualifiers
      && last.heat.qualifiers.some((q) => Number(q) === Number(sid));
    if (qualified) {
      rows.push({
        sid, name,
        status: 'active',
        note: 'прошёл дальше',
        fin: last.result.fin,
        time: last.result.time,
        prog: last.result.prog,
        _s: { kind: 0, round: last.heat.round + 1, place: last.result.place, fin: last.result.fin, prog: last.result.prog },
      });
      continue;
    }

    if (last) {
      const bronze = last.heat.kind === 'bronze';
      const olympic = (comp.format || 'heats') === 'olympic';
      const roundMeta = comp.rounds.find((r) => r.heats.some((h) => h.id === last.heat.id));
      const roundName = olympic
        ? ((roundMeta && roundMeta.name) || ('раунд ' + last.heat.round))
        : (last.heat.round === 1 ? 'отбор' : ('раунд ' + last.heat.round));
      rows.push({
        sid, name,
        status: 'out',
        note: bronze
          ? (last.result.place === 1 ? '3-е место' : '4-е место')
          : ('выбыл · ' + roundName + ' · ' + last.result.place + '-е'),
        fin: last.result.fin,
        time: last.result.time,
        prog: last.result.prog,
        _s: { kind: 1, round: last.heat.round, place: last.result.place, fin: last.result.fin, prog: last.result.prog },
      });
      continue;
    }

    rows.push({
      sid, name,
      status: 'active',
      note: 'ожидание',
      fin: null, time: 0, prog: 0,
      _s: { kind: 0, round: 0, place: 99, fin: null, prog: 0 },
    });
  }

  rows.sort((a, b) => a._s.kind - b._s.kind
    || b._s.round - a._s.round
    || a._s.place - b._s.place
    || ((a._s.fin == null ? 1e9 : a._s.fin) - (b._s.fin == null ? 1e9 : b._s.fin))
    || (b._s.prog - a._s.prog));
  return rows.map((r, i) => ({
    sid: r.sid,
    name: r.name,
    place: i + 1,
    status: r.status,
    note: r.note,
    fin: r.fin,
    time: r.time,
    prog: r.prog,
  }));
}
function compHeatPublic(heat) {
  if (!heat) return null;
  const preview = (heat.status === 'pending' && (heat.id === comp.currentHeatId || heat.id === comp.nextHeatId))
    ? compPreviewAssignments(heat) : null;
  return {
    id: heat.id,
    number: heat.number,
    round: heat.round,
    index: heat.index,
    label: heat.label,
    track: heat.track || '',
    kind: heat.kind || '',
    status: heat.status,
    finishedAt: Number(heat.finishedAt) || 0,
    gateCount: results.raceGateCount(heat.track || comp.track) || 0,
    official: heat.status === 'done',
    participants: heat.participants.slice(),
    sources: heat.sources.map((s) => ({ heatId: s.heatId, place: s.place })),
    results: heat.results.map((r) => ({
      sid: r.sid, place: r.place, fin: r.fin, time: r.time,
      prog: r.prog, done: r.done, failed: r.failed, dns: !!r.dns,
    })),
    qualifiers: heat.qualifiers.slice(),
    assignments: Object.assign({}, heat.assignments || (preview ? preview.map : {})),
    assignmentsReady: preview ? preview.ready : heat.status !== 'pending',
    missingStations: preview ? preview.missing : [],
    startToken: heat.startToken,
    startedAt: Number(heat.startedAt) || 0,
    replayId: String(heat.replayId || ''),
  };
}
function compPublic(opts) {
  if (!comp) return null;
  /* Список школы нужен доске и наблюдателям, секрет watch-ссылки — только
     действующей доске организатора. */
  const withRoster = !!(opts && opts.withRoster);
  const withAdmin = !!(opts && opts.withAdmin);
  const current = compFindHeat(comp.currentHeatId);
  const active = compFindHeat(comp.activeHeatId);
  const next = compFindHeat(comp.nextHeatId);
  const last = compFindHeat(comp.lastHeatId);
  const stations = compConnectedStations().map((s) => ({
    id: s.id,
    connected: s.connected,
    sid: compAssignmentForStation(s.id) || 0,
  }));
  const startedOnce = compTournamentStarted();
  const activeStartedAt = Number(active && active.startedAt) || 0;
  return {
    id: comp.id,
    watchToken: withAdmin ? String(comp.watchToken || '') : '',
    title: comp.title,
    classId: comp.classId,
    className: comp.className,
    track: comp.track,
    tracks: compTrackPool(),
    model: sanitizeCompDrone(comp.model),
    motor: sanitizeCompMotor(comp.motor),
    prop: sanitizeCompProp(comp.prop),
    battery: sanitizeCompBattery(comp.battery),
    mode: comp.mode,
    format: comp.format || 'heats',
    roundCount: Number(comp.roundCount) || 0,
    rated: !!comp.rated,
    phase: comp.phase,
    capacity: COMP_MAX,
    heatSize: Number(comp.heatSize) || COMP_MAX,
    stationIds: (comp.stationIds || STATIONS).slice(),
    createdAt: comp.createdAt,
    startedAt: comp.phase === 'running' ? activeStartedAt : 0,
    raceElapsed: comp.phase === 'running' ? compRaceElapsed(active) : 0,
    /* Общий старт: абсолютные времена в часах сервера + его текущее время.
       Клиент считает остаток от дедлайна, а не от момента получения снимка,
       поэтому сборка сцены и задержка доставки больше не сдвигают старт. */
    serverNow: Date.now(),
    startAtMs: comp.phase === 'countdown' ? (Number(comp.startAt) || 0) : 0,
    raceStartedAtMs: comp.phase === 'running' ? activeStartedAt : 0,
    startsInMs: comp.phase === 'countdown' ? Math.max(0, comp.startAt - Date.now()) : 0,
    pickMs: COMP_CAMERA_PICK_MS,
    countdownMs: COMP_COUNTDOWN_MS,
    picking: comp.phase === 'countdown' && comp.startAt - Date.now() > COMP_COUNTDOWN_MS,
    pickLeftMs: comp.phase === 'countdown'
      ? Math.max(0, comp.startAt - Date.now() - COMP_COUNTDOWN_MS) : 0,
    startedOnce,
    rounds: comp.rounds.map((r) => ({
      index: r.index,
      name: r.name,
      heats: r.heats.map((h) => compHeatPublic(h)),
    })),
    students: comp.students.map((s) => ({
      id: s.id,
      name: s.name,
      className: s.className || '',
      rating: results.ratingFor(s.id),
    })),
    removedStudents: withRoster
      ? (comp.removedStudents || []).map((s) => ({
        id: s.id,
        name: s.name,
        className: s.className || '',
      }))
      : [],
    /* roster — только доске/наблюдателям (см. withRoster выше). */
    roster: withRoster
      ? (comp.roster || []).map((s) => ({
        id: s.id,
        name: s.name,
        className: s.className || '',
      }))
      : [],
    ratingTop: results.ratingTop(10),
    currentHeat: compHeatPublic(current || active),
    activeHeat: compHeatPublic(active),
    nextHeat: compHeatPublic(next),
    lastHeat: compHeatPublic(last),
    /* Пустой последний раунд (все заезды вычищены) не должен ронять
       построение снапшота: без id доска просто не подсветит финал. */
    finalHeatId: (comp.rounds.length
      && comp.rounds[comp.rounds.length - 1].heats.length)
      ? comp.rounds[comp.rounds.length - 1].heats[comp.rounds[comp.rounds.length - 1].heats.length - 1].id
      : 0,
    standings: compStandings(),
    stations,
    replaySite: replays.siteStatusPublic(),
  };
}
function compSelfFor(client) {
  const base = {
    id: client.id,
    station: client.station || '',
    role: client.isAdmin ? 'admin' : 'student',
    sid: 0,
    name: client.station || client.name,
    active: false,
    allowed: true,
    heatId: 0,
    heatLabel: '',
  };
  if (!comp) return base;
  if (client.compViewer) {
    return Object.assign(base, {
      role: 'observer',
      name: comp.adminName || client.name,
      station: '',
      allowed: true,
      observer: true,
      canControl: false,
    });
  }
  if (client.id === comp.adminId) {
    return Object.assign(base, {
      role: 'admin',
      name: comp.adminName || client.name,
      station: '',
      allowed: true,
    });
  }
  base.allowed = !!client.station
    && (!comp.stationIds || !comp.stationIds.length || comp.stationIds.indexOf(client.station) >= 0);
  let heat = compFindHeat(comp.activeHeatId);
  if (!heat && comp.phase === 'prep') heat = compFindHeat(comp.currentHeatId);
  if (!heat) heat = compFindHeat(comp.lastHeatId);
  if (heat) {
    const map = compHeatAssignments(heat);
    for (const [sid, st] of Object.entries(map)) {
      if (st === (client.station || '')) {
        base.sid = Number(sid);
        base.name = compStudentName(base.sid);
        break;
      }
    }
    base.heatId = heat.id;
    base.heatLabel = heat.label;
  }
  base.active = compClientActive(client, rooms.get(comp.roomId))
    && (comp.phase === 'countdown' || comp.phase === 'running');
  base.role = base.active ? 'racer' : 'idle';
  if (base.sid) {
    const row = compStandings().find((r) => Number(r.sid) === Number(base.sid));
    if (row) {
      base.place = row.place;
      base.status = row.status;
      base.note = row.note;
    }
  }
  return base;
}
function compSendState(client) {
  if (!client || !client.ws || client.ws.readyState !== 1) return;
  if (comp) {
    const withAdmin = client.isAdmin && client.id === comp.adminId;
    const withRoster = withAdmin || !!client.compViewer;
    send(client.ws, {
      t: 'comp',
      comp: compPublic({ withRoster, withAdmin }),
      self: compSelfFor(client),
    });
  } else if (client.station || client.isAdmin) {
    send(client.ws, {
      t: 'comp',
      comp: null,
      self: {
        id: client.id,
        station: client.station || '',
        role: client.isAdmin ? 'admin' : 'student',
        sid: 0,
        name: client.station || client.name,
        active: false,
      },
    });
  }
}
function compBroadcast() {
  if (!comp) return;
  const room = rooms.get(comp.roomId);
  const targets = new Set();
  if (room) for (const c of room.members.values()) targets.add(c);
  for (const c of clients.values()) {
    if (c.station || c.compViewer || (c.isAdmin && c.id === comp.adminId)) targets.add(c);
  }
  /* Снимок собираем ОДИН раз на рассылку: compPublic() обходит все заезды,
     считает таблицу и рейтинг, а раньше это повторялось для каждого
     получателя (при 15 клиентах — 15 одинаковых сборок на один клик). */
  const base = compPublic();
  const roster = (comp.roster || []).map((s) => ({
    id: s.id,
    name: s.name,
    className: s.className || '',
  }));
  for (const c of targets) {
    if (!c.ws || c.ws.readyState !== 1) continue;
    const withAdmin = !!(c.isAdmin && c.id === comp.adminId);
    const withRoster = withAdmin || !!c.compViewer;
    let snap = base;
    if (withRoster) snap = Object.assign({}, snap, { roster });
    if (withAdmin) snap = Object.assign({}, snap, { watchToken: String(comp.watchToken || '') });
    send(c.ws, { t: 'comp', comp: snap, self: compSelfFor(c) });
  }
}
function compViewerCount(room) {
  if (!room) return 0;
  let n = 0;
  for (const c of room.members.values()) if (c.compViewer) n++;
  return n;
}
/* Подключить наблюдателя (только просмотр) к комнате соревнования. */
function compJoinViewer(client, room, quiet, wantsControl) {
  const already = client.roomId === room.id && room.members.has(client.id);
  if (!already) {
    if (compViewerCount(room) >= COMP_VIEWERS_MAX) {
      /* Роль не назначаем: отклонённый сокет не должен получать roster и
         эфир турнира, даже если останется подключён к релею. */
      client.compViewer = false;
      client.compWantsControl = false;
      send(client.ws, {
        t: 'error',
        code: 'comp_viewers_full',
        message: 'Достигнут предел наблюдателей (' + COMP_VIEWERS_MAX + ')',
      });
      return false;
    }
    if (room.members.size >= room.max) {
      client.compViewer = false;
      client.compWantsControl = false;
      send(client.ws, { t: 'error', code: 'comp_full', message: 'Нет свободного места в соревновании' });
      return false;
    }
    if (!joinRoom(client, room)) {
      client.compViewer = false;
      client.compWantsControl = false;
      send(client.ws, { t: 'error', code: 'comp_full', message: 'Не удалось войти в соревнование' });
      return false;
    }
  }
  client.compViewer = true;
  client.compWantsControl = !!wantsControl;
  if (!already) {
    welcome(client.ws, client, room);
    pushRoom(room);
  }
  compSendState(client);
  if (!quiet) compBroadcast();
  return true;
}
function compTryJoin(client, quiet) {
  if (!comp || !comp.roomId) return false;
  const room = rooms.get(comp.roomId);
  if (!room) return false;
  if (client.compViewer) {
    /* Явная ссылка наблюдателя: управление не запрашиваем. */
    return compJoinViewer(client, room, quiet, false);
  }
  if (client.isAdmin && client.compAdmin && client.id !== comp.adminId) {
    const oldAdmin = comp.adminId
      ? [...clients.values()].find((c) => c.id === comp.adminId && c.ws && c.ws.readyState === 1)
      : null;
    if (oldAdmin && oldAdmin.id !== client.id) {
      /* Организатор уже за доской: это подключение открываем только для
         просмотра. Если организатор уйдёт — управление перейдёт сюда. */
      return compJoinViewer(client, room, quiet, true);
    }
    /* Переподключение доски: организатор отключён/перезагружает страницу —
       забираем управление (как и раньше). */
    if (client.roomId !== room.id && !joinRoom(client, room)) {
      send(client.ws, { t: 'error', code: 'comp_full', message: 'Нет свободного места в соревновании' });
      return false;
    }
    comp.adminId = client.id;
    client.compViewer = false;
    client.compWantsControl = false;
    if (!comp.adminName) comp.adminName = client.name;
    room.hostId = client.id;
    welcome(client.ws, client, room);
    pushRoom(room);
    compSendState(client);
    if (!quiet) compBroadcast();
    compSaveState();
    return true;
  }
  if (client.isAdmin && !client.compAdmin && client.id !== comp.adminId) return false;
  if (client.id === comp.adminId) {
    client.compViewer = false;
    if (!quiet) compSendState(client);
    return true;
  }
  if (client.station && comp.stationIds && comp.stationIds.length
    && comp.stationIds.indexOf(client.station) < 0) {
    send(client.ws, {
      t: 'error',
      code: 'comp_station_inactive',
      message: 'Этот компьютер не задействован в соревновании',
    });
    return false;
  }
  if (client.roomId === room.id) {
    compRebindStation(client);
    if (!quiet) compSendState(client);
    return true;
  }
  if (room.members.size >= room.max) {
    send(client.ws, { t: 'error', code: 'comp_full', message: 'Нет свободного места в соревновании' });
    return false;
  }
  if (!joinRoom(client, room)) {
    send(client.ws, { t: 'error', code: 'comp_full', message: 'Не удалось войти в соревнование' });
    return false;
  }
  compRebindStation(client);
  welcome(client.ws, client, room);
  pushRoom(room);
  compSendState(client);
  if (!quiet) compBroadcast();
  return true;
}
function compEnterPrep(heatId) {
  if (!comp) return;
  if (comp.phaseTimer) { clearTimeout(comp.phaseTimer); comp.phaseTimer = null; }
  if (comp.heatTimer) { clearTimeout(comp.heatTimer); comp.heatTimer = null; }
  comp.phase = 'prep';
  comp.currentHeatId = Number(heatId) || 0;
  comp.nextHeatId = comp.currentHeatId;
  comp.activeHeatId = 0;
  comp.startAt = 0;
  comp.startsIn = 0;
  const heat = compFindHeat(comp.currentHeatId);
  const heatTrack = heat && sanitizeRace(heat.track);
  if (heatTrack) {
    comp.track = heatTrack;
    const room = rooms.get(comp.roomId);
    if (room) {
      room.params.race = heatTrack;
      pushRoom(room);
    }
  }
  compClearClientAssignments();
  compSaveState();
  compBroadcast();
}
function compClose(reason, exceptId) {
  if (!comp) return;
  const old = comp;
  if (old.phaseTimer) { clearTimeout(old.phaseTimer); old.phaseTimer = null; }
  if (old.heatTimer) { clearTimeout(old.heatTimer); old.heatTimer = null; }
  for (const h of compAllHeats()) {
    if (h.finishTimer) { clearTimeout(h.finishTimer); h.finishTimer = null; }
    h.finishScheduled = false;
  }
  results.archiveAllDone(old);
  results.archiveInterrupted(old, 'closed');
  replays.finish(old.roomId, { reason: 'closed', interrupted: true });
  /* Закрытие удаляет competition.json: результаты должны быть уже на
     диске, иначе следующий запуск не сможет их восстановить. */
  const flushed = results.flushAll();
  if (!flushed.archive || !flushed.solo || !flushed.sync) {
    console.error('[comp] flush failed while closing competition:', flushed);
  }
  const room = rooms.get(old.roomId);
  if (room) {
    for (const c of room.members.values()) {
      c.roomId = 0;
      c.slot = -1;
      c.compHeatId = 0;
      c.compSid = 0;
      if (exceptId == null || c.id !== exceptId) {
        send(c.ws, {
          t: 'error',
          code: 'comp_closed',
          message: reason || 'Соревнование закрыто администратором',
        });
      }
    }
    rooms.delete(room.id);
  }
  comp = null;
  for (const c of clients.values()) {
    if (c.station || c.isAdmin) compSendState(c);
  }
  broadcastLobby();
  compClearState();
}
function compCreate(adminClient, msg) {
  if (!adminClient || !adminClient.isAdmin || !adminClient.compAdmin || adminClient.compViewer) {
    send(adminClient.ws, {
      t: 'error',
      code: 'comp_create_denied',
      message: 'Создать соревнование может только доска организатора',
    });
    return;
  }
  if (comp && comp.phase !== 'finished') {
    compSendState(adminClient);
    send(adminClient.ws, {
      t: 'error',
      code: 'comp_exists',
      message: 'Соревнование уже создано. Закройте его, чтобы начать новое.',
    });
    return;
  }

  const raw = Array.isArray(msg.students) ? msg.students : [];
  const seen = new Set();
  const students = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const id = Number(item.id);
    if (!Number.isFinite(id) || id === 0 || seen.has(id)) continue;
    const name = sanitizeName(item.name, COMP_NAME_MAX);
    if (!name) continue;
    seen.add(id);
    const className = sanitizeName(item.className || item.class_name || '', 60);
    students.push({ id, name, className });
    if (students.length >= COMP_STUDENTS_MAX) break;
  }
  if (!students.length) {
    send(adminClient.ws, { t: 'error', message: 'В соревновании нет ни одного участника' });
    return;
  }
  const stationIds = [];
  const hasStationSelection = Array.isArray(msg.stations);
  const rawStations = hasStationSelection ? msg.stations : STATIONS;
  for (const rawStation of rawStations) {
    const id = sanitizeStation(rawStation);
    if (id && stationIds.indexOf(id) < 0) stationIds.push(id);
  }
  stationIds.sort((a, b) => stationSortKey(a) - stationSortKey(b));
  if (!stationIds.length) {
    send(adminClient.ws, {
      t: 'error',
      code: 'comp_bad_stations',
      message: 'Выберите хотя бы один компьютер для соревнования',
    });
    return;
  }
  if (stationIds.length > COMP_MAX) {
    send(adminClient.ws, {
      t: 'error',
      code: 'comp_bad_stations',
      message: 'Можно выбрать не более ' + COMP_MAX + ' компьютеров',
    });
    return;
  }
  if (students.length > 1 && stationIds.length < 2) {
    send(adminClient.ws, {
      t: 'error',
      code: 'comp_bad_stations',
      message: 'Для нескольких участников нужно минимум два компьютера',
    });
    return;
  }
  const heatSize = Math.max(1, Math.min(COMP_MAX, stationIds.length, students.length));
  const format = sanitizeCompFormat(msg.format);
  const roundCount = format === 'points'
    ? sanitizeCompRounds(msg.rounds != null ? msg.rounds : msg.roundCount)
    : 0;
  if (format === 'olympic' && students.length < 2) {
    send(adminClient.ws, {
      t: 'error',
      code: 'comp_bad_format',
      message: 'Для олимпийской сетки нужно минимум два участника',
    });
    return;
  }
  const track = sanitizeRace(msg.track) || 'utt1';
  const roster = compSanitizeRoster(msg.roster);
  /* Для «накопления очков» можно выбрать несколько трасс: каждая гонка
     получит случайную из них. В остальных форматах трасса одна. */
  let tracks = compSanitizeTracks(msg.tracks);
  if (format !== 'points') tracks = [];
  if (!tracks.length) tracks = [track];
  const className = sanitizeName(msg.className, 60) || 'Класс';
  const title = sanitizeName(msg.title, 60) || ('Соревнование · ' + className);
  const classId = sanitizeName(msg.classId, 40);

  if (comp) compClose('Соревнование заменено новым', adminClient.id);
  comp = {
    id: Date.now(),
    title,
    classId,
    className,
    track,
    tracks,
    mode: sanitizeMode(msg.mode),
    model: sanitizeCompDrone(msg.model),
    motor: sanitizeCompMotor(msg.motor),
    prop: sanitizeCompProp(msg.prop),
    battery: sanitizeCompBattery(msg.battery),
    format,
    roundCount,
    rated: !!msg.rated,
    watchToken: newWatchToken(),
    adminId: adminClient.id,
    adminName: sanitizeName(msg.adminName, COMP_NAME_MAX) || adminClient.name,
    createdAt: Date.now(),
    stationIds,
    heatSize,
    students,
    removedStudents: [],
    roster,
    rounds: [],
    seatMap: {},
    currentHeatId: 0,
    nextHeatId: 0,
    activeHeatId: 0,
    lastHeatId: 0,
    phase: 'prep',
    startAt: 0,
    startsIn: 0,
    roomId: 0,
    phaseTimer: null,
    heatTimer: null,
  };
  const bracket = compBuildBracket(students);
  comp.rounds = bracket.rounds;
  compResolveAdvances();
  if (!compAllHeats().some((h) => h.status === 'pending')
    && !compAllHeats().some((h) => h.status === 'running')) {
    comp.phase = 'finished';
  }

  const room = newRoom(adminClient, title, DIRECTOR_MAX, false, true);
  room.params = {
    mode: 'angle',
    model: comp.model,
    motor: comp.motor,
    prop: comp.prop,
    battery: comp.battery,
    director: true,
    competition: true,
    racersMax: COMP_MAX,
    race: track,
  };
  room.title = title;
  room.started = false;
  room.max = COMP_ROOM_MAX;
  comp.roomId = room.id;
  joinRoom(adminClient, room);

  const first = compNextPendingHeat();
  comp.currentHeatId = first ? first.id : 0;
  comp.nextHeatId = comp.currentHeatId;
  if (first && sanitizeRace(first.track)) {
    comp.track = first.track;
    room.params.race = first.track;
  }

  compSaveState();
  welcome(adminClient.ws, adminClient, room);
  pushRoom(room);
  for (const c of [...clients.values()]) {
    if (c !== adminClient && (c.station || c.compViewer)) compTryJoin(c, true);
  }
  compBroadcast();
  broadcastLobby();
}
function compStartHeat(adminClient) {
  if (!comp) return;
  if (!adminClient.isAdmin || adminClient.id !== comp.adminId) {
    send(adminClient.ws, { t: 'error', message: 'Старт заезда доступен только администратору' });
    return;
  }
  if (comp.phase !== 'prep') {
    send(adminClient.ws, { t: 'error', message: 'Сейчас нельзя начать заезд' });
    return;
  }
  const heat = compFindHeat(comp.currentHeatId);
  if (!heat || heat.status !== 'pending') {
    send(adminClient.ws, { t: 'error', message: 'Нет подготовленного заезда' });
    return;
  }
  compResolveAdvances();
  if (!heat.participants.length) {
    send(adminClient.ws, { t: 'error', message: 'В заезде нет участников' });
    return;
  }
  const preview = compPreviewAssignments(heat);
  if (!preview.ready) {
    const names = preview.missing.map(compStudentName).join(', ');
    send(adminClient.ws, {
      t: 'error',
      code: 'comp_no_stations',
      message: 'Не распределены по компьютерам: ' + names,
    });
    compBroadcast();
    return;
  }

  const room = rooms.get(comp.roomId);
  if (!room) return;
  compClearClientAssignments();
  const assignments = {};
  const byStation = new Map(preview.connected.map((s) => [s.id, s]));
  heat.participants.forEach((sid) => {
    const station = preview.map[sid];
    if (!station) return;
    assignments[sid] = station;
    const slot = byStation.get(station);
    const client = slot && slot.client;
    if (client) {
      client.compSid = sid;
      client.compHeatId = heat.id;
    }
  });
  heat.assignments = assignments;
  compRememberSeats(assignments);
  heat.live = {};
  heat.results = [];
  heat.status = 'running';
  heat.startToken = heat.id + ':' + Date.now();
  heat.startedAt = 0;
  heat.finishReason = '';
  heat.finishScheduled = false;
  heat.rebindUntil = 0;
  if (heat.finishTimer) { clearTimeout(heat.finishTimer); heat.finishTimer = null; }

  comp.phase = 'countdown';
  comp.activeHeatId = heat.id;
  comp.currentHeatId = heat.id;
  comp.nextHeatId = 0;
  comp.lastHeatId = 0;
  const prestartMs = COMP_CAMERA_PICK_MS + COMP_COUNTDOWN_MS;
  comp.startAt = Date.now() + prestartMs;
  comp.startsIn = prestartMs;
  /* Плановый момент старта — единый для сервера и всех клиентов: таймер может
     сработать на пару мс позже, но гонка для всех начинается в startAt. */
  const plannedStartAt = comp.startAt;
  /* Для «накопления очков» трасса назначена конкретному заезду. */
  const heatTrack = sanitizeRace(heat.track) || comp.track;
  comp.track = heatTrack;
  room.params.race = heatTrack;
  room.params.mode = comp.mode;
  room.params.model = sanitizeCompDrone(comp.model);
  room.params.motor = sanitizeCompMotor(comp.motor);
  room.params.prop = sanitizeCompProp(comp.prop);
  room.params.battery = sanitizeCompBattery(comp.battery);
  room.started = true;
  heat.replayId = '';
  replays.begin({
    roomId: comp.roomId,
    kind: 'comp',
    title: comp.title,
    compId: String(comp.id),
    heatId: heat.id,
    heatLabel: heat.label,
    round: heat.round,
    className: comp.className || '',
    track: heatTrack,
    map: room.map,
    mode: comp.mode,
    model: comp.model,
    motor: comp.motor,
    prop: comp.prop,
    battery: comp.battery,
    startedAt: plannedStartAt,
    pilots: heat.participants.map((sid) => ({
      key: 'sid:' + sid,
      sid: Number(sid),
      name: compStudentName(sid),
      station: (assignments && assignments[sid]) || '',
    })),
  });
  replays.addEvent(comp.roomId, { kind: 'start', priority: 3, ids: '' }, plannedStartAt);

  const replayWarning = replaySiteWarning();
  if (replayWarning && adminClient && adminClient.ws) {
    send(adminClient.ws, Object.assign({ t: 'replay_warning' }, replayWarning));
  }
  const ownerComp = comp;
  const startToken = heat.startToken;
  if (comp.phaseTimer) clearTimeout(comp.phaseTimer);
  comp.phaseTimer = setTimeout(() => {
    if (comp !== ownerComp || comp.activeHeatId !== heat.id
      || heat.startToken !== startToken || comp.phase !== 'countdown') return;
    comp.phase = 'running';
    comp.startAt = 0;
    comp.startsIn = 0;
    heat.startedAt = plannedStartAt || Date.now();
    compSaveState();
    compBroadcast();
  }, prestartMs);

  if (comp.heatTimer) clearTimeout(comp.heatTimer);
  const timeout = (COMP_TIMEOUT[heatTrack] || 150000) + prestartMs;
  comp.heatTimer = setTimeout(() => {
    if (comp !== ownerComp || comp.activeHeatId !== heat.id
      || heat.startToken !== startToken) return;
    const h = compFindHeat(heat.id);
    if (h && h.status === 'running') compFinalizeHeat(h, 'timeout');
  }, timeout);

  compSaveState();
  compBroadcast();
  pushRoom(room);
}
function compFinalizeHeat(heat, reason) {
  if (!comp || !heat || heat.status !== 'running') return;
  if (comp.phaseTimer) { clearTimeout(comp.phaseTimer); comp.phaseTimer = null; }
  if (comp.heatTimer) { clearTimeout(comp.heatTimer); comp.heatTimer = null; }
  if (heat.finishTimer) { clearTimeout(heat.finishTimer); heat.finishTimer = null; }
  heat.finishScheduled = false;
  heat.rebindUntil = 0;

  const rows = heat.participants.map((sid) => {
    const live = (heat.live && heat.live[sid]) || {};
    const done = !!live.done;
    /* Не приславший ни одного сообщения (не подключился / не стартовал) —
       это DNS, а не «сход»: раньше он ранжировался выше честного DNF. */
    const reported = !!(heat.live && heat.live[sid]);
    const dns = !done && !reported;
    return {
      sid,
      done,
      failed: !done,
      dns,
      fin: done ? (Number(live.fin) || Number(live.time) || 0) : null,
      time: Number(live.time) || 0,
      prog: Math.max(0, Math.min(1000, Number(live.prog) || 0)),
    };
  });
  rows.sort((a, b) => {
    if (a.done !== b.done) return a.done ? -1 : 1;
    if (a.done) return (a.fin || 0) - (b.fin || 0);
    /* Порядок внизу: сначала сход, последними — не явившиеся. */
    if (a.dns !== b.dns) return a.dns ? 1 : -1;
    if (a.failed !== b.failed) return a.failed ? 1 : -1;
    return (b.prog - a.prog) || (a.time - b.time);
  });
  rows.forEach((r, i) => { r.place = i + 1; });
  heat.results = rows;
  const replayEntry = replays.finish(comp.roomId, {
    reason: reason || heat.finishReason || 'done',
    results: rows.map((r) => ({
      sid: r.sid,
      name: compStudentName(r.sid),
      place: r.place,
      fin: r.fin,
      time: r.time,
      prog: r.prog,
      done: r.done,
      failed: r.failed,
      dns: r.dns,
    })),
  });
  /* Ссылка «▶ Повтор заезда» на доске соревнования: id записи живёт в
     состоянии турнира и переживает рестарт релея. */
  heat.replayId = replayEntry && replayEntry.id ? String(replayEntry.id) : '';
  heat.status = 'done';
  heat.finishedAt = Date.now();
  heat.finishReason = reason || '';

  const format = comp.format || 'heats';
  if (format === 'olympic') {
    /* В олимпийской сетке дальше идёт только победитель заезда. */
    const winner = rows.find((r) => !r.failed && r.place === 1);
    heat.qualifiers = winner ? [winner.sid] : [];
  } else if (format === 'points') {
    /* Накопление очков: выбывших нет, каждый летает все раунды. */
    heat.qualifiers = rows.filter((r) => !r.failed).map((r) => r.sid);
  } else {
    const round = comp.rounds.find((r) => r.heats.includes(heat));
    const nextRound = round ? comp.rounds[round.index] : null;
    if (nextRound) {
      const cap = Math.max(1, Math.min(COMP_MAX, Number(comp.heatSize) || COMP_MAX));
      const q = Math.max(1, Number(round && round.qualify) || Math.floor(cap / round.heats.length));
      heat.qualifiers = rows.filter((r) => !r.failed && r.place <= q).map((r) => r.sid);
    } else {
      heat.qualifiers = rows.map((r) => r.sid);
    }
  }

  comp.activeHeatId = 0;
  comp.lastHeatId = heat.id;
  comp.currentHeatId = heat.id;
  comp.startAt = 0;
  comp.startsIn = 0;
  compClearClientAssignments();
  compResolveAdvances();
  compSkipEmptyLaterHeats();
  const next = compNextPendingHeat();
  comp.nextHeatId = next ? next.id : 0;
  comp.phase = (compAllHeatsDone() && !next) ? 'finished' : 'heat_done';
  if (comp.phase === 'finished') comp.currentHeatId = 0;

  /* Сначала состояние заезда на диске, затем архив: kill между ними не
     оставит heat «running» с уже записанным результатом. Если сетку
     сохранить не удалось, архив пока не трогаем — иначе после рестарта
     событие будет относиться к другой попытке. */
  const saved = compSaveState();
  if (saved) {
    results.archiveCompHeat(comp, heat, reason || heat.finishReason || 'admin');
  } else {
    console.error('[comp] heat finalized, but competition state was not saved');
    const admin = [...clients.values()].find((c) => c.id === comp.adminId && c.ws);
    if (admin) {
      send(admin.ws, {
        t: 'error',
        code: 'comp_save_failed',
        message: 'Заезд завершён, но состояние турнира не сохранилось на диск',
      });
    }
  }
  compBroadcast();
  const room = rooms.get(comp.roomId);
  if (room) pushRoom(room);
}
function compNext(adminClient) {
  if (!comp) return;
  if (!adminClient.isAdmin || adminClient.id !== comp.adminId) return;
  if (comp.phase !== 'heat_done') return;
  if (comp.nextHeatId) {
    compEnterPrep(comp.nextHeatId);
  } else if (compAllHeatsDone()) {
    comp.phase = 'finished';
    comp.currentHeatId = 0;
    comp.nextHeatId = 0;
    compSaveState();
    compBroadcast();
  }
}
/* Сменить тип турнира (рейтинговый/тренировка) можно только до первого старта. */
function compSetRated(adminClient, rated) {
  if (!comp) return;
  if (!adminClient.isAdmin || adminClient.id !== comp.adminId) return;
  const started = compTournamentStarted();
  if (started) {
    send(adminClient.ws, {
      t: 'error',
      message: 'Тип турнира нельзя менять после первого заезда',
    });
    return;
  }
  comp.rated = !!rated;
  compSaveState();
  compBroadcast();
}
function compSetTrack(adminClient, track) {
  if (!comp) return;
  if (!adminClient.isAdmin || adminClient.id !== comp.adminId) return;
  const started = compTournamentStarted();
  if (started) {
    send(adminClient.ws, { t: 'error', message: 'Трассу нельзя менять после первого заезда' });
    return;
  }
  const r = sanitizeRace(track);
  if (!r) return;
  comp.track = r;
  comp.tracks = [r];
  /* Ручной выбор одной трассы отменяет случайный набор у ещё не сыгранных заездов. */
  for (const h of compAllHeats()) {
    if (h.status === 'pending') h.track = '';
  }
  compSaveState();
  const room = rooms.get(comp.roomId);
  if (room) {
    room.params.race = r;
    pushRoom(room);
  }
  compBroadcast();
}
/* ─── Добавление/удаление участников между заездами ─── */
/* Локальный участник, добавленный с доски релея, получает отрицательный ID:
   он не совпадает с аккаунтами auth-web и не влияет на центральный рейтинг
   (сервер сайта пропускает строки с user_id <= 0). */
function compNewStudentId() {
  let min = 0;
  for (const s of (comp && comp.students) || []) {
    const id = Number(s.id);
    if (Number.isFinite(id)) min = Math.min(min, id);
  }
  return min <= 0 ? min - 1 : -1;
}
/* Вместимость заезда при добавлении: участников не больше, чем ПК,
   но заезд может подрасти, если учеников стало больше, чем было при старте. */
function compAddCap() {
  if (!comp) return COMP_MAX;
  const seats = (Array.isArray(comp.stationIds) && comp.stationIds.length
    ? comp.stationIds : STATIONS).length;
  const base = Number(comp.heatSize) || COMP_MAX;
  return Math.max(1, Math.min(COMP_MAX, seats, Math.max(base, comp.students.length + 1)));
}
function compPendingHeatWithRoom(cap, withSources) {
  for (const heat of compAllHeats()) {
    if (heat.status !== 'pending') continue;
    if (!withSources && heat.sources.length) continue;
    if (compHeatHasRoom(heat, cap)) return heat;
  }
  return null;
}
function compRoundPendingHeatWithRoom(round, cap) {
  if (!round) return null;
  for (const heat of round.heats) {
    if (heat.status !== 'pending' || heat.sources.length) continue;
    if (compHeatHasRoom(heat, cap)) return heat;
  }
  return null;
}
function compDropEmptyHeats() {
  if (!comp) return;
  for (const round of comp.rounds) {
    for (let i = round.heats.length - 1; i >= 0; i--) {
      const heat = round.heats[i];
      if (heat.status !== 'pending' || heat.sources.length) continue;
      if (heat.participants.length) continue;
      if (heat.results && heat.results.length) continue;
      /* Пустой заезд, на который никто не ссылается, убираем совсем (так
         удаляется «лишняя» группа, созданная для добавленного участника). */
      const referenced = compAllHeats().some((other) => other !== heat
        && other.sources.some((src) => Number(src.heatId) === Number(heat.id)));
      if (!referenced) {
        round.heats.splice(i, 1);
        continue;
      }
      heat.status = 'done';
      heat.skipped = true;
      heat.results = [];
      heat.qualifiers = [];
      heat.finishReason = 'empty';
      heat.finishedAt = Date.now();
    }
  }
}
function compAddStudent(adminClient, msg) {
  if (!comp) return;
  if (!adminClient || !adminClient.isAdmin || adminClient.id !== comp.adminId) return;
  if (comp.phase !== 'prep' && comp.phase !== 'heat_done') {
    send(adminClient.ws, {
      t: 'error',
      code: 'comp_students',
      message: 'Добавлять участников можно только между заездами',
    });
    return;
  }
  const rosterSid = Number(msg && msg.sid) || 0;
  let newStudent = null;
  if (rosterSid) {
    const entry = (comp.roster || []).find((s) => Number(s.id) === rosterSid);
    if (!entry) {
      send(adminClient.ws, {
        t: 'error',
        code: 'comp_students',
        message: 'Ученик не найден в списке auth-web',
      });
      return;
    }
    if (comp.students.some((s) => Number(s.id) === rosterSid)) {
      send(adminClient.ws, {
        t: 'error',
        code: 'comp_students',
        message: 'Этот ученик уже участвует в соревновании',
      });
      return;
    }
    newStudent = {
      id: rosterSid,
      name: entry.name,
      className: entry.className || comp.className || '',
    };
  } else {
    const name = sanitizeName(msg && msg.name, COMP_NAME_MAX);
    if (!name) {
      send(adminClient.ws, {
        t: 'error',
        code: 'comp_students',
        message: 'Выберите ученика из auth-web или укажите имя',
      });
      return;
    }
    newStudent = {
      id: compNewStudentId(),
      name,
      className: sanitizeName(msg && msg.className, 60) || comp.className || '',
    };
  }
  if (comp.students.length >= COMP_STUDENTS_MAX) {
    send(adminClient.ws, {
      t: 'error',
      code: 'comp_students',
      message: 'Достигнут предел участников (' + COMP_STUDENTS_MAX + ')',
    });
    return;
  }
  const cap = compAddCap();
  const format = comp.format || 'heats';
  /* Куда посадить нового участника: в «накоплении очков» — в каждый ещё не
     завершённый раунд, в остальных форматах — в ближайший заезд со свободным
     местом (по ходу добавляются «экстры», которые не затираются при
     заполнении состава по результатам). */
  const targets = [];
  if (format === 'points') {
    let noRoom = false;
    for (const round of comp.rounds) {
      if (!round.heats.some((h) => h.status === 'pending')) continue;
      const heat = compRoundPendingHeatWithRoom(round, cap);
      /* Не создаём «сольный» заезд: иначе добавленный в заполненном турнире
         ученик летал бы один и получал 25 очков за раунд. */
      if (!heat) { noRoom = true; break; }
      targets.push({ round, heat });
    }
    if (noRoom) {
      send(adminClient.ws, {
        t: 'error',
        code: 'comp_students',
        message: 'В следующих заездах нет свободного места для участника',
      });
      return;
    }
    if (!targets.length) {
      send(adminClient.ws, {
        t: 'error',
        code: 'comp_students',
        message: 'Все раунды уже проведены — добавлять участника поздно',
      });
      return;
    }
  } else {
    const heat = format === 'olympic'
      ? compAllHeats().find((h) => h.status === 'pending' && !h.sources.length
        && h.participants.length < 2)
      : compPendingHeatWithRoom(cap, true);
    if (!heat) {
      send(adminClient.ws, {
        t: 'error',
        code: 'comp_students',
        message: format === 'olympic'
          ? 'В олимпийской сетке пары уже сформированы — добавить участника нельзя'
          : 'В следующих заездах нет свободного места для участника',
      });
      return;
    }
    targets.push({ heat });
  }

  const capForNew = compHeatCapacity();
  for (const target of targets) {
    if (target.heat && target.heat.sources.length
      && !compHeatHasRoom(target.heat, capForNew)) {
      send(adminClient.ws, {
        t: 'error',
        code: 'comp_students',
        message: 'В следующем заезде места уже зарезервированы за проходящими участниками',
      });
      return;
    }
  }
  const sid = newStudent.id;
  comp.students.push(newStudent);
  /* Заезд может подрасти вместе с числом участников (в пределах числа ПК). */
  const seats = (Array.isArray(comp.stationIds) && comp.stationIds.length
    ? comp.stationIds : STATIONS).length;
  comp.heatSize = Math.max(Number(comp.heatSize) || 1,
    Math.min(COMP_MAX, seats, comp.students.length));
  for (const target of targets) {
    let heat = target.heat;
    if (!heat) {
      heat = compNewHeat(target.round.index, target.round.heats.length + 1, [sid], []);
      target.round.heats.push(heat);
      continue;
    }
    if (heat.sources.length) {
      if (!Array.isArray(heat.extras)) heat.extras = [];
      if (!compHeatHasRoom(heat, compHeatCapacity())) {
        send(adminClient.ws, {
          t: 'error',
          code: 'comp_students',
          message: 'В следующем заезде места уже зарезервированы за проходящими участниками',
        });
        continue;
      }
      heat.extras.push(sid);
    } else {
      heat.participants.push(sid);
    }
  }
  compResolveAdvances();
  compSkipEmptyLaterHeats();
  compRefreshQueue();
  compSaveState();
  compBroadcast();
  const room = rooms.get(comp.roomId);
  if (room) pushRoom(room);
}
function compRemoveStudent(adminClient, rawSid) {
  if (!comp) return;
  if (!adminClient || !adminClient.isAdmin || adminClient.id !== comp.adminId) return;
  if (comp.phase !== 'prep' && comp.phase !== 'heat_done') {
    send(adminClient.ws, {
      t: 'error',
      code: 'comp_students',
      message: 'Удалять участников можно только между заездами',
    });
    return;
  }
  const sid = Number(rawSid) || 0;
  const idx = comp.students.findIndex((s) => Number(s.id) === sid);
  if (idx < 0) {
    send(adminClient.ws, { t: 'error', code: 'comp_students', message: 'Участник не найден' });
    return;
  }
  if (comp.students.length <= 1) {
    send(adminClient.ws, {
      t: 'error',
      code: 'comp_students',
      message: 'Нельзя удалить последнего участника — закройте соревнование',
    });
    return;
  }
  const removedStudent = comp.students[idx];
  comp.students.splice(idx, 1);
  /* Имя удалённого сохраняем для уже сыгранных заездов и истории. */
  if (!Array.isArray(comp.removedStudents)) comp.removedStudents = [];
  const removed = {
    id: sid,
    name: removedStudent.name,
    className: removedStudent.className || '',
  };
  comp.removedStudents = comp.removedStudents.filter((s) => Number(s.id) !== sid);
  comp.removedStudents.push(removed);
  if (comp.removedStudents.length > COMP_STUDENTS_MAX * 2) {
    comp.removedStudents = comp.removedStudents.slice(-COMP_STUDENTS_MAX * 2);
  }
  delete comp.seatMap[sid];
  for (const heat of compAllHeats()) {
    if (heat.status !== 'pending') continue;
    heat.participants = heat.participants.filter((x) => Number(x) !== sid);
    heat.extras = (heat.extras || []).filter((x) => Number(x) !== sid);
    if (heat.assignments && Object.prototype.hasOwnProperty.call(heat.assignments, sid)) {
      delete heat.assignments[sid];
    }
  }
  compDropEmptyHeats();
  compResolveAdvances();
  compSkipEmptyLaterHeats();
  compRefreshQueue();
  const room = rooms.get(comp.roomId);
  if (room) {
    for (const c of room.members.values()) {
      if (Number(c.compSid) === sid) {
        c.compSid = 0;
        c.compHeatId = 0;
      }
    }
  }
  compSaveState();
  compBroadcast();
  if (room) pushRoom(room);
}
/* Трасса следующего заезда (между заездами, в т.ч. после старта турнира). */
function compSetNextTrack(adminClient, msg) {
  if (!comp) return;
  if (!adminClient.isAdmin || adminClient.id !== comp.adminId) return;
  if (comp.phase !== 'prep' && comp.phase !== 'heat_done') {
    send(adminClient.ws, {
      t: 'error',
      code: 'comp_track',
      message: 'Трассу следующего заезда выбирают между заездами',
    });
    return;
  }
  const r = sanitizeRace(msg && msg.track);
  if (!r) {
    send(adminClient.ws, { t: 'error', code: 'comp_track', message: 'Неизвестная трасса' });
    return;
  }
  let heat = compFindHeat(msg && msg.heatId);
  if (!heat || heat.status !== 'pending') {
    heat = compFindHeat(comp.phase === 'heat_done' ? comp.nextHeatId : comp.currentHeatId);
  }
  if (!heat || heat.status !== 'pending') heat = compNextPendingHeat();
  if (!heat || heat.status !== 'pending') {
    send(adminClient.ws, {
      t: 'error',
      code: 'comp_track',
      message: 'Нет следующего заезда, для которого можно выбрать трассу',
    });
    return;
  }
  heat.track = r;
  /* Глобальную трассу комнаты меняем только для ближайшего заезда. Выбор
     трассы далёкому будущему heat не должен менять текущую гонку. */
  if (heat.id === comp.currentHeatId || heat.id === comp.nextHeatId) {
    comp.track = r;
    const room = rooms.get(comp.roomId);
    if (room) {
      room.params.race = r;
      pushRoom(room);
    }
  }
  compSaveState();
  compBroadcast();
}
/* Сменить набор компьютеров между заездами (prep / heat_done). */
function compSetStations(adminClient, rawStations) {
  if (!comp) return;
  if (!adminClient.isAdmin || adminClient.id !== comp.adminId) return;
  if (comp.phase !== 'prep' && comp.phase !== 'heat_done') {
    send(adminClient.ws, {
      t: 'error',
      message: 'Менять компьютеры можно только между заездами',
    });
    return;
  }
  const ids = [];
  for (const raw of (Array.isArray(rawStations) ? rawStations : [])) {
    const id = sanitizeStation(raw);
    if (id && ids.indexOf(id) < 0) ids.push(id);
  }
  ids.sort((a, b) => stationSortKey(a) - stationSortKey(b));
  if (!ids.length) {
    send(adminClient.ws, { t: 'error', message: 'Выберите хотя бы один компьютер' });
    return;
  }
  if (ids.length > COMP_MAX) {
    send(adminClient.ws, { t: 'error', message: 'Можно выбрать не более ' + COMP_MAX + ' компьютеров' });
    return;
  }
  const pending = compAllHeats().filter((h) => h.status === 'pending' && h.participants.length);
  const need = pending.reduce((max, h) => Math.max(max, h.participants.length), 0);
  if (ids.length < need) {
    send(adminClient.ws, {
      t: 'error',
      message: 'Для заезда нужно минимум ' + need + ' компьютеров',
    });
    return;
  }

  const room = rooms.get(comp.roomId);
  if (room) {
    for (const c of [...room.members.values()]) {
      if (c.id === room.hostId) continue;
      if (c.station && ids.indexOf(c.station) < 0) {
        room.members.delete(c.id);
        c.roomId = 0;
        c.slot = -1;
        c.compHeatId = 0;
        c.compSid = 0;
        send(c.ws, {
          t: 'error',
          code: 'comp_station_inactive',
          message: 'Компьютер больше не задействован в соревновании',
        });
      }
    }
  }
  comp.stationIds = ids;
  /* Места учеников за снятыми компьютерами больше не актуальны. */
  const seatMap = {};
  for (const [sid, station] of Object.entries(comp.seatMap || {})) {
    if (ids.indexOf(station) >= 0) seatMap[sid] = station;
  }
  comp.seatMap = seatMap;
  compSaveState();
  for (const c of clients.values()) {
    if (c.station && ids.indexOf(c.station) >= 0) compTryJoin(c, true);
  }
  if (room) pushRoom(room);
  compBroadcast();
}
/* Ручная расстановка участников заезда по компьютерам (только админ).
   Если выбранный ПК занят другим участником этого заезда — они меняются
   местами; пустое значение освобождает компьютер. */
function compAssignStation(adminClient, msg) {
  if (!comp) return;
  if (!adminClient || !adminClient.isAdmin || adminClient.id !== comp.adminId) return;
  if (comp.phase !== 'prep' && comp.phase !== 'heat_done') {
    send(adminClient.ws, {
      t: 'error',
      message: 'Распределять участников можно только перед заездом',
    });
    return;
  }
  const heatId = Number(msg.heatId)
    || (comp.phase === 'heat_done' ? comp.nextHeatId : comp.currentHeatId);
  const heat = compFindHeat(heatId);
  if (!heat || heat.status !== 'pending') {
    send(adminClient.ws, { t: 'error', message: 'Этот заезд уже нельзя изменить' });
    return;
  }
  const targetHeatId = comp.phase === 'heat_done' ? comp.nextHeatId : comp.currentHeatId;
  if (heat.id !== targetHeatId) {
    send(adminClient.ws, {
      t: 'error',
      message: 'Сейчас можно распределять только участников текущего заезда',
    });
    return;
  }
  const station = sanitizeStation(msg.station);
  const allowed = Array.isArray(comp.stationIds) && comp.stationIds.length ? comp.stationIds : STATIONS;
  if (!station || allowed.indexOf(station) < 0) {
    send(adminClient.ws, { t: 'error', message: 'Этот компьютер не выбран для соревнования' });
    return;
  }
  const connectedIds = new Set(
    compConnectedStations().filter((s) => s.connected).map((s) => s.id),
  );
  if (!connectedIds.has(station)) {
    send(adminClient.ws, { t: 'error', message: 'Компьютер ' + station + ' не подключён' });
    return;
  }
  const sid = Number(msg.sid) || 0;
  if (sid && !heat.participants.includes(sid)) {
    send(adminClient.ws, { t: 'error', message: 'Участник не входит в этот заезд' });
    return;
  }

  const map = Object.assign({}, compPreviewAssignments(heat).map);
  let prevStation = '';
  for (const [rawSid, st] of Object.entries(map)) {
    if (Number(rawSid) === sid) prevStation = st;
  }
  let occupant = 0;
  for (const [rawSid, st] of Object.entries(map)) {
    if (st === station) occupant = Number(rawSid);
  }
  if (!sid) {
    if (occupant) delete map[occupant];
  } else {
    map[sid] = station;
    if (occupant && occupant !== sid) {
      if (prevStation) map[occupant] = prevStation;
      else delete map[occupant];
    }
  }

  heat.assignments = {};
  for (const [rawSid, st] of Object.entries(map)) {
    const n = Number(rawSid);
    if (heat.participants.includes(n) && sanitizeStation(st)) heat.assignments[n] = st;
  }
  compSaveState();
  const room = rooms.get(comp.roomId);
  if (room) pushRoom(room);
  compBroadcast();
}
/* Отложить финализацию заезда. Если кто-то отключился, даём время на
   переподключение (rebind отменит таймер), иначе — короткая пауза, чтобы
   успели дойти последние пакеты. */
function compScheduleFinish(heat, reason, delay) {
  if (!comp || !heat) return;
  if (heat.finishTimer) clearTimeout(heat.finishTimer);
  const ownerComp = comp;
  const startToken = heat.startToken;
  heat.finishScheduled = true;
  heat.finishTimer = setTimeout(() => {
    heat.finishTimer = null;
    heat.finishScheduled = false;
    if (comp !== ownerComp || comp.activeHeatId !== heat.id
      || heat.startToken !== startToken || comp.phase !== 'running') return;
    const h = compFindHeat(heat.id);
    if (h && h.status === 'running') compFinalizeHeat(h, reason);
  }, Math.max(0, Number(delay) || 0));
}
function compNextRebindDelay(heat) {
  if (!heat || !heat.live) return 0;
  const now = Date.now();
  let wait = 0;
  for (const sid of heat.participants || []) {
    const live = heat.live[sid];
    if (!live || !live.disconnected) continue;
    const until = Number(live.rebindUntil) || 0;
    if (until > now) wait = Math.max(wait, until - now);
  }
  return wait;
}
/* Времена пересечения ворот из race-пакета станции (мс от старта). Поле
   опциональное и недоверенное: невалидный массив отбрасываем целиком, не
   ломая сам пакет; в результаты/рейтинг эти времена не попадают. */
function sanitizeCompGateTimes(raw, gateCount, elapsedSec, opts) {
  if (!Array.isArray(raw)) return null;
  const cap = Math.max(0, Math.min(1000, Number(gateCount) || 0));
  if (!cap || !raw.length || raw.length > cap) return null;
  const maxMs = Math.max(0, Number(elapsedSec) || 0) * 1000 + 2000;
  const repair = !opts || opts.repair !== false;
  const out = [];
  let prev = -1;
  for (const v of raw) {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) {
      if (!repair) return null;
      /* BD-14/BUG-03: не рвём массив — gt позиционный (индекс = номер ворот),
         поэтому невалидную точку заменяем предыдущей, сохраняя хвост. */
      const safe = prev >= 0 ? prev : 0;
      out.push(safe);
      prev = safe;
      continue;
    }
    if (repair) {
      /* BD-14: чиним монотонность (clamp к серверному elapsed и к prev),
         чтобы один сбой в середине не терял последующие валидные ворота. */
      const clamped = Math.min(maxMs, Math.round(n));
      const safe = Math.max(prev, clamped);
      out.push(safe);
      prev = safe;
    } else {
      if (n > maxMs || n < prev) return null;
      out.push(Math.round(n));
      prev = n;
    }
  }
  return out.length ? out : null;
}
function compHandleRace(client, msg) {
  if (!comp || comp.phase !== 'running') return;
  const heat = compFindHeat(comp.activeHeatId);
  if (!heat || heat.status !== 'running') return;
  if (client.compHeatId !== heat.id || !client.compSid) return;
  const sid = Number(client.compSid);
  if (!heat.participants.includes(sid)) return;
  const prev = heat.live[sid];
  /* Финальный и явный DNF-результат не переписываем. Провизорный DNF от
     обрыва связи снимается только через rebind, а не новым race-пакетом. */
  if (prev && (prev.done || (prev.failed && !prev.disconnected))) return;
  const time = Math.max(0, Math.min(3600, Number(msg.time) || 0));
  const track = sanitizeRace(heat.track) || sanitizeRace(comp.track);
  const elapsed = compRaceElapsed(heat);
  let done = !!msg.done;
  let fin = null;
  if (done) {
    const expectedTrack = sanitizeRace(heat.track) || sanitizeRace(comp.track);
    const rowTrack = sanitizeRace(msg.track);
    const rowMode = msg.mode === 'acro' ? 'acro' : 'angle';
    if ((rowTrack && rowTrack !== expectedTrack)
      || (msg.mode && rowMode !== sanitizeMode(comp.mode))) {
      console.warn('[comp] finish from another track/mode ignored:', {
        sid, rowTrack, expectedTrack, rowMode, expectedMode: comp.mode,
      });
      return;
    }
    const expectedGates = results.raceGateCount(expectedTrack);
    const progClaim = Math.max(0, Math.min(1000, Number(msg.prog) || 0));
    if (expectedGates > 0 && progClaim < expectedGates) {
      console.warn('[comp] finish without all gates ignored:', {
        sid, expectedTrack, expectedGates, prog: progClaim,
      });
      return;
    }
    /* Те же границы, что в solo и отчёте сайта, плюс серверное время:
       «мгновенный реалистичный» финиш не должен проходить только потому,
       что клиент прислал правдоподобные fin/time. */
    const minFin = results.raceMinTime(expectedTrack);
    if (!(elapsed > 0) || elapsed + 1.0 < minFin
      || time > elapsed + 2.0
      || (msg.fin != null && Number(msg.fin) > elapsed + 2.0)) {
      console.warn('[comp] finish exceeds server elapsed:', { sid, track, time, fin: msg.fin, elapsed });
      return;
    }
    fin = results.validateFinishTime(track, time, msg.fin);
    if (fin === null) {
      console.warn('[comp] invalid finish time ignored:', { sid, track, fin: msg.fin, time });
      return;
    }
  }
  const rec = {
    done,
    failed: done ? false : !!msg.failed,
    fin: done ? fin : null,
    time,
    prog: Math.max(0, Math.min(1000, Number(msg.prog) || 0)),
    disconnected: false,
    rebindUntil: 0,
    reportedAt: Date.now(),
  };
  const gateTimes = sanitizeCompGateTimes(msg.gt, results.raceGateCount(track), elapsed);
  if (gateTimes) rec.gt = gateTimes;
  else if (prev && Array.isArray(prev.gt)) rec.gt = prev.gt;
  replays.addRace(comp.roomId, { clientId: client.id, pilotKey: 'sid:' + sid }, rec, Date.now());
  heat.live[sid] = rec;
  const out = {
    t: 'race',
    id: client.id,
    sid,
    name: compStudentName(sid),
    prog: rec.prog,
    time: rec.time,
    done: rec.done,
    failed: rec.failed,
    fin: rec.fin,
  };
  if (rec.gt) out.gt = rec.gt;
  const room = rooms.get(comp.roomId);
  if (room) {
    for (const c of room.members.values()) {
      if (c.ws === client.ws) continue;
      if (c.id === room.hostId || compClientActive(c, room) || c.compViewer) send(c.ws, out);
    }
  }
  const allDone = heat.participants.every((s) => {
    const l = heat.live[s];
    return !!(l && (l.done || l.failed));
  });
  if (allDone && !heat.finishScheduled) {
    const wait = Math.max(150, compNextRebindDelay(heat));
    compScheduleFinish(heat, allDone ? 'all-done' : 'disconnect', wait);
  }
}


function lobbyList() {
  const out = [];
  for (const room of rooms.values()) {
    /* Комнаты соревнования не показываем в общем лобби: ученики входят по метке ПК. */
    if (room.params && room.params.competition) continue;
    const host = room.members.get(room.hostId);
    out.push({
      id: room.id,
      title: room.title,
      host_name: host ? host.name : '',
      map: room.map,
      params: room.params,
      started: room.started,
      count: room.members.size,
      max: room.max,
      created_at: room.createdAt,
    });
  }
  out.sort((a, b) => b.created_at - a.created_at);
  return out.slice(0, 50);
}
function roomInfo(room) {
  const host = room.members.get(room.hostId);
  return {
    id: room.id,
    title: room.title,
    map: room.map,
    params: room.params,
    pair: !!room.pair,
    director: !!room.director,
    competition: !!(room.params && room.params.competition),
    host_user_id: room.hostId,
    host_name: host ? host.name : '',
    started: room.started,
    startedAt: Number(room.startedAt) || 0,
    raceStartedAt: Number(room.raceStartedAt) || 0,
    raceElapsed: room.started && (room.raceStartedAt || room.startedAt)
      ? Math.max(0, (Date.now() - Number(room.raceStartedAt || room.startedAt)) / 1000)
      : 0,
    max: room.max,
    replaySite: replays.siteStatusPublic(),
  };
}
function participants(room) {
  const isComp = !!(room.params && room.params.competition);
  return [...room.members.values()]
    .sort((a, b) => a.joined - b.joined || a.id - b.id)
    .map((c) => {
      let role;
      if (isComp) {
        if (c.id === room.hostId) role = 'spectator';
        else if (compClientActive(c, room)) role = 'racer';
        else role = 'idle';
      } else {
        role = (room.pair || room.director) && c.id === room.hostId ? 'spectator' : 'racer';
      }
      return {
        user_id: c.id,
        name: isComp ? compParticipantName(room, c) : c.name,
        station: c.station || '',
        slot: c.slot,
        role,
      };
    });
}
function lobbyMessage(client, roomsSnap) {
  const isAdmin = !!(client && client.isAdmin);
  return {
    t: 'lobby',
    rooms: roomsSnap || lobbyList(),
    maps: MAPS,
    races: RACES,
    maxOptions: allowedOptions(isAdmin),
    maxHard: isAdmin ? MAX_HARD : PUBLIC_MAX,
    self: client ? { id: client.id, name: client.name, isAdmin } : null,
  };
}

function send(ws, obj) {
  try {
    if (!ws || ws.readyState !== 1) return false;
    /* Медленный клиент не должен бесконечно накапливать исходящую очередь.
       Промежуточные st можно потерять (следующий кадр придёт снова), а при
       систематическом переполнении сокет закрывается. */
    const buffered = Number(ws.bufferedAmount) || 0;
    if (buffered > 8 * 1024 * 1024) {
      try { ws.terminate(); } catch (_) {}
      return false;
    }
    if (buffered > 2 * 1024 * 1024 && obj && obj.t === 'st') return false;
    ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj));
    return true;
  } catch (_) {
    return false;
  }
}

let lobbyBroadcastTimer = null;
function broadcastLobby() {
  /* Дебаунс: одно действие (старт/финиш/вход) вызывает pushRoom → broadcastLobby
     по нескольку раз подряд, и каждый раз строился полный список комнат для
     всех сокетов. 120 мс склеивают такие всплески. */
  if (lobbyBroadcastTimer) return;
  lobbyBroadcastTimer = setTimeout(() => {
    lobbyBroadcastTimer = null;
    const snap = lobbyList();
    for (const c of clients.values()) send(c.ws, lobbyMessage(c, snap));
  }, 120);
  lobbyBroadcastTimer.unref?.();
}
function pushRoom(room) {
  const info = roomInfo(room);
  const parts = participants(room);
  for (const c of room.members.values()) send(c.ws, { t: 'room', room: info, participants: parts });
  broadcastLobby();
}

/* ───────────────────────── Комнаты ───────────────────────── */
function newRoom(client, title, max, pair, director) {
  pair = !!pair && !!client.isAdmin;          // комнаты с наблюдателем создаёт только админ
  director = !!director && !pair && !!client.isAdmin;
  const spectate = pair || director;
  const room = {
    id: ++roomSeq,
    title: title || (pair ? 'Парная гонка' : (director ? 'Гонка с наблюдателем' : ('Игра: ' + client.name))),
    map: 'meadow',
    params: pair
      ? { mode: 'angle', pair: true, race: 'utt1' }
      : (director
        ? { mode: 'angle', director: true, racersMax: DIRECTOR_RACERS, race: 'utt1' }
        : { mode: 'angle' }),
    pair: pair,
    director: director,
    started: false,
    max: spectate ? (pair ? PAIR_MAX : DIRECTOR_MAX) : sanitizeMax(max, client.isAdmin),
    hostId: client.id,
    createdAt: Date.now(),
    members: new Map(),
  };
  rooms.set(room.id, room);
  return room;
}
function assignSlot(room, exceptId) {
  const used = new Set();
  for (const c of room.members.values()) if (c.id !== exceptId) used.add(c.slot);
  for (let s = 0; s < room.max; s++) if (!used.has(s)) return s;
  return -1;
}
function joinRoom(client, room) {
  /* Повторный join/quick в ту же комнату идемпотентен. Раньше leaveRoom()
     удалял комнату, а join продолжал добавлять клиента в уже удалённый
     объект — получалась «комната-призрак». */
  if (client.roomId === room.id && room.members.has(client.id)) return true;
  if (room.members.size >= room.max) return false;
  if (client.roomId) leaveRoom(client);
  const slot = assignSlot(room, client.id);
  if (slot < 0) return false;
  client.roomId = room.id;
  client.slot = slot;
  client.joined = Date.now();
  room.members.set(client.id, client);
  return true;
}
function leaveRoom(client) {
  const room = rooms.get(client.roomId);
  client.roomId = 0;
  client.slot = -1;
  if (!room) return;
  const wasHost = room.hostId === client.id;
  const isComp = !!(room.params && room.params.competition);
  room.members.delete(client.id);
  replays.clientLeft(room.id, client.id);

  /* Парная/директорская гонка: запоминаем имя ушедшего на минуту, чтобы
     после F5 или обрыва Wi-Fi он мог вернуться в идущий заезд. */
  if (!isComp && !wasHost && room.started && (room.pair || room.director)) {
    if (!room.departed) room.departed = new Map();
    const key = client.resumeToken ? ('t:' + client.resumeToken) : ('n:' + client.name);
    room.departed.set(key, { at: Date.now(), name: client.name });
  }

  /* Соревнование: уход администратора не уничтожает турнир (доска может
     вернуться); уход гонщика в активном заезде фиксируется как сход. */
  if (isComp) {
    if (wasHost) {
      /* Доска закрыта/обновлена: турнир не уничтожаем, чтобы администратор
         мог вернуться по той же ссылке. Если на связи есть админ-подключение,
         ждавшее управления, передаём доску ему. */
      comp.adminId = 0;
      room.hostId = 0;
      const nextAdmin = [...room.members.values()]
        .filter((c) => c.compAdmin && c.compWantsControl && c.ws && c.ws.readyState === 1)
        .sort((a, b) => (a.joined || 0) - (b.joined || 0))[0];
      if (nextAdmin) {
        nextAdmin.compViewer = false;
        nextAdmin.compWantsControl = false;
        comp.adminId = nextAdmin.id;
        if (!comp.adminName) comp.adminName = nextAdmin.name;
        room.hostId = nextAdmin.id;
      }
      pushRoom(room);
      compBroadcast();
      broadcastLobby();
      return;
    }
    if (comp && comp.roomId === room.id && comp.activeHeatId
      && client.compHeatId === comp.activeHeatId && client.compSid) {
      const heat = compFindHeat(comp.activeHeatId);
      /* Только реальный заезд. Во время выбора камеры и отсчёта
         (comp.phase === 'countdown') heat.status уже 'running', но гонка ещё
         не началась: F5 после настройки камеры не должен давать сход. */
      if (heat && heat.status === 'running' && comp.phase === 'running') {
        const sid = Number(client.compSid);
        const prev = heat.live[sid];
        /* Финиш и явный сход — терминальны: закрытие вкладки после финиша
           не должно превращать результат в DNF. */
        if (!(prev && (prev.done || (prev.failed && !prev.disconnected)))) {
          heat.live[sid] = {
            done: false,
            failed: true,
            fin: null,
            /* Прогресс/время обрыва сохраняем (RLY-13): иначе честные сходы
               и обрывы связи ранжировались одинаково «0 ворот». */
            time: prev ? Math.max(0, Number(prev.time) || 0) : 0,
            prog: prev ? Math.max(0, Math.min(1000, Number(prev.prog) || 0)) : 0,
            disconnected: true,
            disconnectedAt: Date.now(),
            rebindUntil: Date.now() + COMP_REBIND_GRACE_MS,
          };
        }
        const allDone = heat.participants.every((s) => {
          const l = heat.live[s];
          return !!(l && (l.done || l.failed));
        });
        /* Ждём максимум из индивидуальных grace period, не общий heat-таймер:
           возврат одного не должен лишать остальных времени на reconnect. */
        if (allDone) {
          compScheduleFinish(heat, 'disconnect', Math.max(150, compNextRebindDelay(heat)));
        }
      }
    }
    client.compHeatId = 0;
    client.compSid = 0;
    pushRoom(room);
    compBroadcast();
    return;
  }

  /* В комнате с наблюдателем админ обязателен: без него комната закрывается. */
  if ((room.pair || room.director) && wasHost) {
    replays.finish(room.id, { reason: 'closed', interrupted: true });
    rooms.delete(room.id);
    for (const c of room.members.values()) {
      c.roomId = 0;
      c.slot = -1;
      send(c.ws, { t: 'error', code: 'room_closed', message: 'Гонка закрыта администратором' });
    }
    broadcastLobby();
    return;
  }
  if (room.members.size === 0) {
    replays.finish(room.id, { reason: 'closed', interrupted: true });
    rooms.delete(room.id);
  } else {
    if (wasHost) {
      const next = [...room.members.values()].sort((a, b) => a.joined - b.joined)[0];
      room.hostId = next.id;
    }
    pushRoom(room);
  }
  broadcastLobby();
}
/* Начать запись 3D-реплея обычной комнаты (не соревнования): старт —
   фактический момент старта после отсчёта (room.raceStartedAt). */
function beginRoomReplay(room) {
  if (!room || !room.started || !(Number(room.raceStartedAt) > 0)) return;
  if (room.params && room.params.competition) return;
  const roster = Array.isArray(room.startRoster) && room.startRoster.length
    ? room.startRoster
    : [...room.members.values()].map((c) => ({
      user_id: c.id,
      name: c.name,
      role: (room.pair || room.director) && c.id === room.hostId ? 'spectator' : 'racer',
    }));
  const pilots = [];
  const seen = new Set();
  for (const p of roster) {
    if (!p || p.role === 'spectator') continue;
    const uid = Number(p.user_id) || 0;
    if (!uid || seen.has(uid)) continue;
    seen.add(uid);
    const member = room.members.get(uid);
    pilots.push({
      key: 'u:' + uid,
      userId: uid,
      clientId: uid,
      resume: (member && member.resumeToken) || '',
      name: p.name || (member && member.name) || ('Пилот ' + uid),
      station: (member && member.station) || '',
    });
  }
  if (!pilots.length) return;
  const params = room.params || {};
  replays.begin({
    roomId: room.id,
    kind: room.pair ? 'pair' : (room.director ? 'director' : 'room'),
    title: room.title,
    // Для лесной карты race не задан, но трасса — лесная.
    track: sanitizeRace(params.race) || (room.map === 'forest' ? 'forest' : ''),
    map: room.map,
    mode: sanitizeMode(params.mode),
    model: sanitizeDrone(params.model) || '',
    motor: sanitizeMotor(params.motor) || '',
    prop: sanitizeProp(params.prop) || '',
    battery: sanitizeBattery(params.battery) || '',
    startedAt: room.raceStartedAt,
    pilots,
  });
  replays.addEvent(room.id, { kind: 'start', priority: 3, ids: '' }, room.raceStartedAt);
}

function applyControl(room, client, ctrl) {
  if (room.hostId !== client.id) return;
  /* Настройки трассы/режима/карты меняются только до старта (NET-11):
     после старта смена перезагружала бы уровень у всех участников и
     рассинхронизировала отчёт с параметрами комнаты. */
  if (!room.started) {
    if ('map' in ctrl) room.map = sanitizeMap(ctrl.map);
    if ('mode' in ctrl) { room.params = room.params || {}; room.params.mode = sanitizeMode(ctrl.mode); }
    if ('race' in ctrl) {
      const r = sanitizeRace(ctrl.race);
      if (r) { room.params = room.params || {}; room.params.race = r; }
    }
  }
  if ('started' in ctrl) {
    const next = !!ctrl.started;
    /* Начатый заезд нельзя «отменить» сменой started=false: иначе хост мог
       вернуть комнату в лобби и повторно зафиксировать roster. */
    if (next && !room.started) {
      room.started = true;
      room.startedAt = Date.now();
      room.raceStartedAt = 0;
      room.startRoster = [];
    } else if (!next && room.started) {
      room.started = true;
    } else {
      room.started = next;
    }
    /* Рестарт той же комнаты — новая попытка: серверное время и актуальный
       стартовый состав. Иначе ушедший B навсегда оставался DNF, а новый C
       отбрасывался из отчёта. */
    const restarted = next && !!ctrl.startedAt && Number(room.startedAt) > 0;
    if (restarted) {
      if (!(room.params && room.params.competition)) {
        replays.finish(room.id, { reason: 'restart', interrupted: true });
      }
      room.startedAt = Date.now();
      room.raceStartedAt = 0;
    }
    if (next && (restarted || !room.startRoster || !room.startRoster.length)) {
      room.startRoster = [...room.members.values()].map((c) => ({
        user_id: Number(c.id),
        name: c.name,
        role: (room.pair || room.director) && c.id === room.hostId ? 'spectator' : 'racer',
      }));
    }
  }
  /* GO/отсчёт закончился: таймер заезда начинается здесь, а не с момента
     открытия камеры/подготовки. */
  if ('raceStartedAt' in ctrl && room.started) {
    room.raceStartedAt = Date.now();
    if (!(room.params && room.params.competition)) {
      beginRoomReplay(room);
      const warning = replaySiteWarning();
      if (warning) {
        for (const c of room.members.values()) {
          send(c.ws, Object.assign({ t: 'replay_warning' }, warning));
        }
      }
    }
  }
  if ('title' in ctrl) { const t = sanitizeName(ctrl.title, 60); if (t) room.title = t; }
  if ('max' in ctrl && !room.pair && !room.director) {
    const m = sanitizeMax(ctrl.max, client.isAdmin);
    if (m >= room.members.size) room.max = m;
  }
}
/* Итог обычной LAN-гонки строим по замороженному roster, а не по строкам
   клиента: неизвестные UID, дубли и пропавшие участники не должны попадать
   в локальную историю/рекорды. */
function netResultRows(room, msg) {
  if (!room || !room.started || !Number(room.startedAt)) return [];
  const roster = Array.isArray(room.startRoster) ? room.startRoster : [];
  const racers = roster.filter((p) => p.role !== 'spectator' && Number(p.user_id) > 0);
  if (racers.length < 2) return [];
  const raw = new Map();
  const elapsedBase = Number(room.raceStartedAt) || Number(room.startedAt);
  const elapsed = Math.max(0, (Date.now() - elapsedBase) / 1000);
  for (const r of (Array.isArray(msg.rows) ? msg.rows : [])) {
    const uid = Number(r && r.user_id) || 0;
    if (!racers.some((p) => Number(p.user_id) === uid) || raw.has(uid)) continue;
    const member = racers.find((p) => Number(p.user_id) === uid);
    let done = !!(r && r.done);
    let time = Math.max(0, Math.min(3600, Number(r && r.time) || 0));
    let fin = r && r.fin != null ? Number(r.fin) : null;
    if (!Number.isFinite(fin)) fin = null;
    if (done) {
      const roomTrack = sanitizeRace(room.params && room.params.race) || '';
      const roomMode = sanitizeMode(room.params && room.params.mode);
      const rowTrack = sanitizeRace(r && r.track) || '';
      const rowMode = (r && r.mode === 'acro') ? 'acro' : 'angle';
      const validated = results.validateFinishTime(roomTrack, time, fin);
      const needGates = results.raceGateCount(roomTrack);
      const progClaim = Math.max(0, Math.min(1000, Number(r && r.prog) || 0));
      const minFin = results.raceMinTime(roomTrack);
      if (validated === null || time > elapsed + 2.0
        || (fin != null && fin > elapsed + 2.0)
        || elapsed + 1.0 < minFin
        || (needGates > 0 && progClaim < needGates)
        || (roomTrack && rowTrack && rowTrack !== roomTrack)
        || (r && r.mode && rowMode !== roomMode)) {
        done = false;
        fin = null;
      } else {
        fin = validated;
      }
    } else {
      fin = null;
    }
    raw.set(uid, {
      user_id: uid,
      name: member.name,
      place: 0,
      fin: done ? fin : null,
      time,
      prog: Math.max(0, Math.min(1000, Number(r && r.prog) || 0)),
      done,
      failed: !done,
      model: sanitizeDrone(r && r.model),
      motor: sanitizeMotor(r && r.motor),
      prop: sanitizeProp(r && r.prop),
      battery: sanitizeBattery(r && r.battery),
    });
  }
  const rows = racers.map((p) => {
    const uid = Number(p.user_id);
    return raw.get(uid) || {
      user_id: uid,
      name: p.name,
      place: 0,
      fin: null,
      time: 0,
      prog: 0,
      done: false,
      failed: true,
      model: '',
      motor: '',
      prop: '',
      battery: '',
    };
  });
  rows.sort((a, b) => {
    if (a.done !== b.done) return a.done ? -1 : 1;
    if (a.done) return (a.fin || 0) - (b.fin || 0);
    return b.prog - a.prog;
  });
  rows.forEach((r, i) => { r.place = i + 1; });
  return rows;
}
function welcome(ws, client, room) {
  const isAdmin = !!client.isAdmin;
  const isComp = !!(room.params && room.params.competition);
  let role;
  if (isComp) {
    if (room.hostId === client.id) role = 'spectator';
    else role = compClientActive(client, room) ? 'racer' : 'idle';
  } else {
    role = (room.pair || room.director) && room.hostId === client.id ? 'spectator' : 'racer';
  }
  send(ws, {
    t: 'welcome',
    self: {
      id: client.id,
      name: isComp ? compParticipantName(room, client) : client.name,
      station: client.station || '',
      slot: client.slot,
      isAdmin,
      role,
    },
    room: roomInfo(room),
    participants: participants(room),
    maps: MAPS,
    races: RACES,
    maxOptions: allowedOptions(isAdmin),
    maxHard: isAdmin ? MAX_HARD : PUBLIC_MAX,
    isAdmin,
  });
}

/* ───────────────────────── WebSocket ───────────────────────── */
/* Нормализуем absolute-form цель запроса до того, как WebSocketServer
   проверит path === '/ws'. Слушатель должен быть добавлен раньше wss. */
server.on('upgrade', (req) => {
  if (req && typeof req.url === 'string') req.url = normalizeRequestTarget(req.url);
});

/* 256 КБ: comp_create несёт справочник auth-web целиком (до COMP_ROSTER_MAX
   учеников; 64 КБ хватало примерно на 900 записей). */
/* Большой roster (до 1500 учеников) не помещается в 256 KiB. Общий предел
   поднят до 1 MiB, но все сообщения, кроме создания турнира, дополнительно
   ограничены 64 KiB после JSON.parse. */
const wss = new WebSocketServer({
  server,
  path: '/ws',
  maxPayload: 1024 * 1024,
  verifyClient(info) {
    if (!ALLOWED_ORIGINS.length) return true;
    const origin = String((info.req.headers && info.req.headers.origin) || '');
    return !!origin && ALLOWED_ORIGINS.includes(origin);
  },
});

/* ws переэмитит ошибки http-сервера (в т.ч. EADDRINUSE) на WebSocketServer,
   поэтому «занятый порт» ловим и здесь: иначе ошибка станет uncaught и
   процесс либо упадёт с длинным стеком, либо (до правки) остался бы жить. */
wss.on('error', (err) => {
  console.error('[relay] server error:', err && err.stack ? err.stack : err);
  process.exit(1);
});

function makeClient(ws) {
  return {
    id: ++userSeq,
    name: 'Пилот-' + userSeq,
    isAdmin: false,
    compAdmin: false,
    compViewer: false,
    compWantsControl: false,
    station: '',
    resumeToken: '',
    ws,
    roomId: 0,
    slot: -1,
    compHeatId: 0,
    compSid: 0,
    joined: 0,
    seenAt: Date.now(),
    windowStart: Date.now(),
    stCount: 0,
    ctrlCount: 0,
  };
}
function allow(client, type) {
  const now = Date.now();
  if (now - client.windowStart > 1000) {
    client.windowStart = now;
    client.stCount = 0;
    client.ctrlCount = 0;
  }
  if (type === 'st') {
    client.stCount += 1;
    return client.stCount <= ST_RATE;
  }
  const cost = type === 'race_result' ? 10
    : type === 'solo_result' ? 5
      : type === 'comp_create' ? 4 : 1;
  client.ctrlCount += cost;
  return client.ctrlCount <= CTRL_RATE;
}
function validVec(v, n) {
  return Array.isArray(v) && v.length === n && v.every((x) => typeof x === 'number' && isFinite(x));
}

wss.on('connection', (ws, req) => {
  ws.isAlive = true;
  const ip = String((req && req.socket && req.socket.remoteAddress) || '');
  let fromIp = 0;
  for (const c of clients.values()) {
    if (c.ip === ip && c.ws && c.ws.readyState === 1) fromIp += 1;
  }
  if (clients.size >= MAX_CLIENTS || fromIp >= MAX_CLIENTS_PER_IP) {
    try { ws.close(4008, 'too many connections'); } catch (_) {}
    return;
  }
  const client = makeClient(ws);
  client.ip = ip;
  clients.set(ws, client);
  send(ws, lobbyMessage(client));

  ws.on('pong', () => {
    ws.isAlive = true;
    client.seenAt = Date.now();
  });
  ws.on('error', () => {});

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch (_) { return; }
    if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') return;
    client.seenAt = Date.now();
    /* Отдельные лимиты по типу: большой payload допустим только для
       comp_create с полным списком школы. */
    const rawLen = Buffer.isBuffer(raw) ? raw.length : Buffer.byteLength(String(raw));
    if (msg.t !== 'comp_create' && rawLen > 64 * 1024) return;
    if (!allow(client, msg.t)) return;

    /* Одно сообщение не должно оставлять состояние полу-обновлённым:
       исключение логируем, соединение и турнир продолжают жить. */
    try {
    switch (msg.t) {
      case 'hello': {
        client.name = sanitizeName(msg.name) || client.name;
        client.resumeToken = sanitizeResumeToken(msg.resume);
        /* F5/реконнект той же вкладки: атомарно вытесняем её полуоткрытый
           старый сокет, не дожидаясь TCP-close. */
        if (client.resumeToken) {
          for (const other of clients.values()) {
            if (other === client || other.resumeToken !== client.resumeToken) continue;
            if (other.roomId) leaveRoom(other);
            try { other.ws.close(4001, 'replaced by reconnect'); } catch (_) {}
          }
        }
        client.isAdmin = ADMIN_KEY !== '' && String(msg.admin || '') === ADMIN_KEY;
        const watchByToken = !!msg.compview && watchTokenMatches(msg.watch);
        client.compViewer = watchByToken || (!!msg.compview && client.isAdmin);
        client.compAdmin = !!msg.compadmin && client.isAdmin && !client.compViewer;
        client.compWantsControl = false;
        if (msg.compview && !client.isAdmin && !watchByToken) {
          send(ws, {
            t: 'error',
            code: 'comp_view_denied',
            message: 'Ссылка наблюдателя недействительна или устарела',
          });
        }
        const station = sanitizeStation(msg.station);
        if (station && station !== client.station) {
          let conflict = null;
          const now = Date.now();
          for (const other of clients.values()) {
            if (other === client || other.station !== station) continue;
            const alive = other.ws && other.ws.readyState === 1;
            /* Живой компьютер метку не отдаёт: иначе вторая вкладка с
               ?station=... выбивала настоящую машину из турнира и получала
               её состояние. Исключение — сокет, который «завис» без комнаты
               (закрытая вкладка, оборванный Wi-Fi): через 45 с молчания
               метку можно занять. Тот же resume-token означает F5/реконнект
               этой же вкладки — старый полуоткрытый сокет заменяем сразу. */
            const idleFor = now - Number(other.seenAt || 0);
            const staleIdle = !other.roomId && idleFor > 45000;
            const sameSession = !!(client.resumeToken
              && other.resumeToken === client.resumeToken);
            if (alive && !staleIdle && !sameSession) {
              conflict = other;
              break;
            }
            other.station = '';
            if (other.roomId) leaveRoom(other);
            if (sameSession && alive) {
              try { other.ws.close(4001, 'replaced by reconnect'); } catch (_) {}
            }
            send(other.ws, {
              t: 'error',
              code: 'station_taken',
              message: 'Этот компьютер уже подключён в другой вкладке',
            });
          }
          if (conflict) {
            send(ws, {
              t: 'error',
              code: 'station_in_use',
              message: 'Этот компьютер уже участвует в соревновании',
            });
            send(ws, { t: 'hello', self: { id: client.id, name: client.name, isAdmin: client.isAdmin, station: '' } });
            send(ws, lobbyMessage(client));
            break;
          }
          client.station = station;
        }
        send(ws, { t: 'hello', self: { id: client.id, name: client.name, isAdmin: client.isAdmin, station: client.station } });
        if (client.station || client.compAdmin || client.compViewer) {
          if (!(comp && compTryJoin(client))) compSendState(client);
        }
        broadcastLobby();
        break;
      }

      case 'lobby':
        send(ws, lobbyMessage(client));
        break;

      /* Синхронизация часов: клиент считает сдвиг к Date.now() релея, чтобы
         соревнование и сетевой старт начинались у всех в один момент. Ответ
         крошечный, поэтому rate-limit общий (CTRL_RATE). */
      case 'clock': {
        const n = Math.max(0, Math.min(1e9, Math.floor(Number(msg.n) || 0)));
        send(ws, { t: 'clock', n, at: Date.now() });
        break;
      }

      case 'create': {
        const pair = msg.pair === true || msg.pair === 1 || msg.pair === '1';
        const director = msg.director === true || msg.director === 1 || msg.director === '1';
        if (pair && director) {
          send(ws, { t: 'error', message: 'Выберите один режим: пара или гонка с наблюдателем' });
          break;
        }
        if ((pair || director) && !client.isAdmin) {
          send(ws, { t: 'error', message: 'Режим наблюдателя доступен только администратору' });
          break;
        }
        const room = newRoom(client, sanitizeName(msg.title, 60), msg.max, pair, director);
        joinRoom(client, room);
        welcome(ws, client, room);
        pushRoom(room);
        break;
      }

      case 'quick': {
        let room = [...rooms.values()].find((r) => !r.pair && !r.director && r.members.size < r.max);
        if (!room) room = newRoom(client, '', 4, false, false);
        joinRoom(client, room);
        welcome(ws, client, room);
        pushRoom(room);
        break;
      }

      case 'join': {
        const room = rooms.get(Number(msg.roomId));
        if (!room) { send(ws, { t: 'error', message: 'Комната не найдена' }); break; }
        const roomComp = !!(room.params && room.params.competition);
        if (roomComp && !client.isAdmin && !client.station) {
          send(ws, { t: 'error', message: 'В соревнование входят с компьютеров класса' });
          break;
        }
        /* Вернуться в идущую пару/директорскую гонку можно только под тем
           же именем в течение минуты (F5/обрыв Wi-Fi). Новых участников не
           пускаем — иначе они влезали бы в чужой заезд. */
        const departedKey = client.resumeToken
          ? ('t:' + client.resumeToken)
          : ('n:' + client.name);
        const departed = room.departed && room.departed.get(departedKey);
        const canRejoin = !!((room.pair || room.director) && room.started
          && departed && Date.now() - Number(departed.at || 0) < 60000);
        if (!roomComp && (room.pair || room.director) && room.started && !canRejoin) {
          send(ws, { t: 'error', code: 'race_started', message: 'Гонка уже идёт' });
          break;
        }
        if (room.members.size >= room.max) { send(ws, { t: 'error', message: 'Комната заполнена' }); break; }
        if (canRejoin) room.departed.delete(departedKey);
        joinRoom(client, room);
        welcome(ws, client, room);
        pushRoom(room);
        if (roomComp) { compSendState(client); compBroadcast(); }
        break;
      }

      case 'control': {
        const room = rooms.get(client.roomId);
        if (room) { applyControl(room, client, msg); pushRoom(room); }
        break;
      }

      /* ── соревнование ── */
      case 'comp_sync':
        /* Только участник комнаты турнира: иначе любой сокет в LAN мог
           запросить полный снапшот (имена, сетка) и нагрузить сервер. */
        if (comp && client.roomId === comp.roomId) compSendState(client);
        break;

      case 'comp_create':
        compCreate(client, msg);
        break;

      case 'comp_start':
        compStartHeat(client);
        break;

      case 'comp_finish': {
        if (!comp || !client.isAdmin || client.id !== comp.adminId) break;
        const heat = compFindHeat(comp.activeHeatId);
        if (heat && (comp.phase === 'running' || comp.phase === 'countdown')) {
          compFinalizeHeat(heat, 'admin');
        }
        break;
      }

      case 'comp_next':
        compNext(client);
        break;

      case 'comp_set_track':
        compSetTrack(client, msg.track);
        break;

      case 'comp_set_rated':
        compSetRated(client, msg.rated);
        break;

      case 'comp_set_stations':
        compSetStations(client, msg.stations);
        break;

      case 'comp_assign':
        compAssignStation(client, msg);
        break;

      case 'comp_add_student':
        compAddStudent(client, msg);
        break;

      case 'comp_remove_student':
        compRemoveStudent(client, msg.sid);
        break;

      case 'comp_set_next_track':
        compSetNextTrack(client, msg);
        break;

      case 'comp_close':
        if (client.isAdmin && comp && client.id === comp.adminId) compClose('Соревнование закрыто администратором');
        break;

      case 'st': {
        const room = rooms.get(client.roomId);
        if (!room || !validVec(msg.p, 3) || !validVec(msg.q, 4)) break;
        const vel = validVec(msg.v, 3)
          ? msg.v.map((n) => Math.max(-80, Math.min(80, Math.round(Number(n) * 100) / 100)))
          : null;
        const ct = sanitizeCamTilt(msg.ct);
        const sticks = sanitizeSticks(msg.s);
        /* Опциональные lq/bat (BD-13): невалидные поля просто отбрасываем. */
        let lq = null;
        if (msg.lq && typeof msg.lq === 'object' && !Array.isArray(msg.lq)) {
          const loss = Number(msg.lq.loss);
          const jit = Number(msg.lq.jit);
          const rtt = Number(msg.lq.rtt);
          const o = {};
          if (Number.isFinite(loss)) o.loss = Math.max(0, Math.min(1, loss));
          if (Number.isFinite(jit)) o.jit = Math.max(0, Math.min(500, jit));
          if (Number.isFinite(rtt)) o.rtt = Math.max(0, Math.min(2000, rtt));
          if (Object.keys(o).length) lq = o;
        }
        const batRaw = Number(msg.bat);
        const bat = Number.isFinite(batRaw) ? Math.max(0, Math.min(1, batRaw)) : null;
        const extra = { v: vel, ct, s: sticks };
        if (room.params && room.params.competition) {
          if (!comp || comp.phase !== 'running' || !compClientActive(client, room)) break;
          replays.addSample(room.id, {
            clientId: client.id,
            pilotKey: client.compSid ? ('sid:' + client.compSid) : '',
            name: client.name,
          }, msg.p, msg.q, Date.now(), extra);
          const out = {
            t: 'st', id: client.id, p: msg.p, q: msg.q,
            ct,
          };
          if (vel) out.v = vel;
          if (lq) out.lq = lq;
          if (bat != null) out.bat = bat;
          for (const c of room.members.values()) {
            if (c.ws === ws) continue;
            const observer = c.id === room.hostId || !!c.compViewer;
            if (!(observer || compClientActive(c, room))) continue;
            /* Стики нужны только наблюдателям/режиссёру/администратору
               (студия, PiP, OBS-оверлей); гонщикам их не рассылаем. */
            send(c.ws, (observer && sticks) ? Object.assign({}, out, { s: sticks }) : out);
          }
          break;
        }
        replays.addSample(room.id, {
          clientId: client.id,
          resumeToken: client.resumeToken,
          name: client.name,
        }, msg.p, msg.q, Date.now(), extra);
        const out = {
          t: 'st', id: client.id, p: msg.p, q: msg.q,
          ct,
        };
        if (vel) out.v = vel;
        if (lq) out.lq = lq;
        if (bat != null) out.bat = bat;
        for (const c of room.members.values()) {
          if (c.ws === ws) continue;
          /* В комнате с наблюдателем (режиссёрская трансляция) стики
             получает только хост-наблюдатель; парная гонка не меняется. */
          const studioObserver = !!(room.director && c.id === room.hostId);
          send(c.ws, (studioObserver && sticks) ? Object.assign({}, out, { s: sticks }) : out);
        }
        break;
      }

      case 'race_result': {
        const room = rooms.get(client.roomId);
        if (!room || room.hostId !== client.id) break;
        if (room.params && room.params.competition) break;
        if (!room.started) break;
        /* Трасса — из настроек комнаты. «Лесная дорога» в лобби задаётся
           map='forest' без params.race, поэтому для неё есть явный fallback. */
        let track = sanitizeRace(room.params && room.params.race);
        if (!track && room.map === 'forest') track = 'forest';
        const rows = netResultRows(room, msg);
        replays.finish(room.id, {
          reason: 'finish',
          results: rows.length ? rows : (Array.isArray(msg.rows) ? msg.rows : []),
          raceKey: msg.race_key,
        });
        if (track && rows.length >= 2) {
          results.archiveNetEvent({
            roomId: room.id,
            title: room.title,
            track,
            mode: (room.params && room.params.mode) || 'angle',
            raceKey: msg.race_key,
            rows,
          });
        }
        break;
      }

      case 'solo_result': {
        /* Одиночный полёт на трассе: доска рекордов релея. Работает и вне
           комнаты — результат привязан к имени ученика. */
        results.archiveSoloResult({
          name: client.name,
          track: msg.track,
          mode: msg.mode,
          model: msg.model,
          motor: msg.motor,
          prop: msg.prop,
          battery: msg.battery,
          time: msg.time,
          stars: msg.stars,
        });
        break;
      }

      case 'race': {
        const room = rooms.get(client.roomId);
        if (!room) break;
        if (room.params && room.params.competition) {
          compHandleRace(client, msg);
          break;
        }
        /* Собираем по allow-list и зажимаем числа: раньше любой клиент мог
           разослать всем до 256 КБ произвольного JSON. */
        let fin = msg.fin != null ? Number(msg.fin) : null;
        if (fin !== null && !Number.isFinite(fin)) fin = null;
        const raceTrack = sanitizeRace(msg.track) || sanitizeRace(room.params && room.params.race)
          || (room.map === 'forest' ? 'forest' : '');
        const raceElapsed = Math.max(0, (Date.now()
          - (Number(room.raceStartedAt || room.startedAt) || Date.now())) / 1000);
        const gt = sanitizeCompGateTimes(msg.gt, results.raceGateCount(raceTrack), raceElapsed);
        const out = {
          t: 'race',
          id: client.id,
          name: client.name,
          prog: Math.max(0, Math.min(1000, Number(msg.prog) || 0)),
          time: Math.max(0, Math.min(3600, Number(msg.time) || 0)),
          done: !!msg.done,
          failed: !!msg.failed,
          fin,
          track: sanitizeRace(msg.track) || '',
          mode: msg.mode === 'acro' ? 'acro' : 'angle',
          model: sanitizeDrone(msg.model),
          motor: sanitizeMotor(msg.motor),
          prop: sanitizeProp(msg.prop),
          battery: sanitizeBattery(msg.battery),
          epoch: typeof msg.epoch === 'string' ? msg.epoch.slice(0, 80) : '',
        };
        if (gt) out.gt = gt;
        replays.addRace(room.id, { clientId: client.id }, out, Date.now());
        for (const c of room.members.values()) if (c.ws !== ws) send(c.ws, out);
        break;
      }

      /* сетевой старт/прогресс/результаты: пересылаем как есть остальным в комнате */
      case 'ready':
      case 'go':
      case 'reset': {
        const room = rooms.get(client.roomId);
        if (!room) break;
        /* «Старт» и «сброс» задаёт только хозяин комнаты: иначе любой гонщик
           мог сбросить чужой заезд или запустить отсчёт всем. */
        if ((msg.t === 'go' || msg.t === 'reset') && room.hostId !== client.id) break;
        if (msg.t === 'reset') {
          room.raceStartedAt = 0;
          if (!(room.params && room.params.competition)) {
            replays.finish(room.id, { reason: 'reset', interrupted: true });
          }
        }
        /* Поля собираем по allow-list, а не пересылаем всё тело клиента. */
        const out = { t: msg.t, id: client.id };
        if (typeof msg.epoch === 'string') out.epoch = msg.epoch.slice(0, 80);
        if (msg.t === 'go') {
          const sec = Number(msg.sec);
          if (Number.isFinite(sec) && sec >= 0 && sec <= 30) out.sec = sec;
          if (typeof msg.race === 'string') out.race = sanitizeRace(msg.race);
          /* Абсолютный дедлайн старта в часах релея (общий старт для всех). */
          const startAt = Number(msg.startAt);
          if (Number.isFinite(startAt) && startAt > 0 && startAt <= Date.now() + 120000) {
            out.startAt = Math.round(startAt);
          }
        }
        if (msg.t === 'reset') {
          if (typeof msg.race === 'string') out.race = sanitizeRace(msg.race);
          if (msg.start != null) out.start = !!msg.start;
        }
        for (const c of room.members.values()) if (c.ws !== ws) send(c.ws, out);
        break;
      }

      case 'leave':
        leaveRoom(client);
        send(ws, lobbyMessage(client));
        break;

      default:
        break;
    }
    } catch (err) {
      console.error('[relay] message handler failed:', msg.t, err && err.stack ? err.stack : err);
    }
  });

  ws.on('close', () => {
    leaveRoom(client);
    clients.delete(ws);
    broadcastLobby();
  });
});

setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch (_) {}
  }
}, PING_MS);

/* Архив результатов и рейтинг (локально + синхронизация на сайт). */
results.initResults({
  dataDir: COMP_STATE_DIR,
  syncUrl: process.env.FLY_SYNC_URL || 'https://fly.nayanovaacademy.ru',
  syncToken: process.env.FLY_SYNC_TOKEN || '',
});

/* Запись заездов для 3D-повтора и фоновая синхронизация на сайт. */
replays.initReplays({
  dataDir: COMP_STATE_DIR,
  syncUrl: process.env.FLY_SYNC_URL || 'https://fly.nayanovaacademy.ru',
  syncToken: process.env.FLY_SYNC_TOKEN || '',
  /* NEW-05: ошибка записи повтора на диск релея не теряется молча —
     доски администраторов получают уведомление. */
  onError: (err) => {
    const message = err && err.code === 'replay_write_failed'
      ? 'Не удалось сохранить запись 3D-повтора на диск релея' + (err.message ? ' (' + err.message + ')' : '')
      : 'Ошибка записи 3D-повтора';
    for (const c of clients.values()) {
      if (c.isAdmin && c.ws && c.ws.readyState === 1) {
        send(c.ws, { t: 'error', code: 'replay_write_failed', message });
      }
    }
  },
});

/* Ошибка сервера (занятый порт, нет прав) должна завершать процесс:
   иначе окно консоли выглядит живым, а страница не отвечает. */
server.on('error', (err) => {
  console.error('[relay] server error:', err && err.stack ? err.stack : err);
  process.exit(1);
});

/* Восстановить турнир, сохранённый предыдущим запуском релея. */
compRestoreState();

server.listen(PORT, () => {
  relayStarted = true;
  console.log(`fly LAN relay: http://0.0.0.0:${PORT}  (WebSocket ws://<host>:${PORT}/ws)`);
  console.log(`static: ${PUBDIR}`);
  console.log(`competition state: ${COMP_STATE_FILE}`);
});
