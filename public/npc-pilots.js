/**
 * NPC-соперники для одиночного «Свободного полёта» — чистые расчёты без
 * three.js/DOM. Используется в public/app.js и Node-тестах
 * (tools/test-npc-pilots.mjs).
 *
 * Борт идёт по заранее проверенной замкнутой линии маршрута, добавляя
 * плавные боковые/вертикальные отклонения. Уклонение от игрока и других NPC
 * меняет только эти отклонения и скорость; каждая новая точка проверяется
 * внешней функцией safe(x, y, z), поэтому манёвр не заводит в дом, скалу
 * или под землю. Контакта с игроком нет: физика и управление не меняются.
 */

export const NPC_MAX = 7;

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const wrapAngle = (a) => {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
};
const finite3 = (p) => Array.isArray(p) && p.length >= 3
  && Number.isFinite(p[0]) && Number.isFinite(p[1]) && Number.isFinite(p[2]);

/* Уровни сложности: скорость, манеры и готовность реагировать на игрока. */
const DIFFICULTY_DEFS = [
  {
    id: 'novice', name: 'Новичок',
    hint: 'Спокойные широкие круги, выше и дальше от игрока; уступают дорогу заранее.',
    speed: 4.8, speedSpread: 0.55, accel: 1.2, cornerAccel: 2.4,
    maxLat: 1.8, maxVert: 1.3, wanderLat: 0.9, wanderVert: 0.7,
    altitudeBonus: 5, latRate: 1.0, vertRate: 1.0, bankGain: 0.45, maxBank: 0.34,
    avoidRadius: 5.5, separation: 2.8, evade: 0.0, chase: 0.0,
  },
  {
    id: 'amateur', name: 'Любитель',
    hint: 'Средняя скорость, переменная высота; мягко уходят с траектории при сближении.',
    speed: 7.6, speedSpread: 0.9, accel: 1.8, cornerAccel: 3.8,
    maxLat: 3.0, maxVert: 2.2, wanderLat: 1.7, wanderVert: 1.4,
    altitudeBonus: 2, latRate: 1.6, vertRate: 1.35, bankGain: 0.66, maxBank: 0.55,
    avoidRadius: 7.5, separation: 3.0, evade: 0.45, chase: 0.3,
  },
  {
    id: 'expert', name: 'Эксперт',
    hint: 'Быстрые низкие проходы, резкие манёвры; активнее уходят от погони и заходят в хвост.',
    speed: 10.8, speedSpread: 1.2, accel: 2.7, cornerAccel: 5.2,
    maxLat: 4.2, maxVert: 3.2, wanderLat: 2.6, wanderVert: 2.2,
    altitudeBonus: 0, latRate: 2.2, vertRate: 1.9, bankGain: 0.82, maxBank: 0.78,
    avoidRadius: 9.5, separation: 3.2, evade: 1.0, chase: 1.0,
  },
];
export const NPC_DIFFICULTIES = Object.freeze(DIFFICULTY_DEFS.map((d) => Object.freeze(d)));
const NPC_BY_ID = new Map(NPC_DIFFICULTIES.map((d) => [d.id, d]));
export const NPC_DEFAULT_SETTINGS = Object.freeze({ count: 3, difficulty: 'amateur' });
export const NPC_NAMES = Object.freeze([
  'Сокол', 'Вьюга', 'Кедр', 'Искра', 'Тайфун', 'Ласточка', 'Барс',
  'Комета', 'Заря', 'Орион',
]);
export const NPC_COLORS = Object.freeze([
  0xffb03a, 0x00d4ff, 0x39d353, 0xff5ad0, 0xffe066, 0x9d7bff, 0xff6b4a,
]);

/** Приводит настройки к допустимым: count 0…7, известная сложность. */
export function normalizeNpcSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const n = Number(src.count);
  const count = Number.isFinite(n)
    ? clamp(Math.round(n), 0, NPC_MAX)
    : NPC_DEFAULT_SETTINGS.count;
  const difficulty = NPC_BY_ID.has(src.difficulty)
    ? src.difficulty
    : NPC_DEFAULT_SETTINGS.difficulty;
  return { count, difficulty };
}

export function npcDifficulty(id) {
  return NPC_BY_ID.get(id) || NPC_BY_ID.get(NPC_DEFAULT_SETTINGS.difficulty);
}

/** Короткая подпись для HUD: «Соперники: 3 · Любитель». */
export function npcSummaryLabel(raw) {
  const s = normalizeNpcSettings(raw);
  if (s.count <= 0) return '';
  return 'Соперники: ' + s.count + ' · ' + npcDifficulty(s.difficulty).name;
}

/** Детерминированный 32-битный хеш строки (seed для одинаковых раскладов). */
export function hashSeed(text) {
  let h = 2166136261 >>> 0;
  const str = String(text == null ? '' : text);
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Готовит маршрут по точкам [x,y,z] (замкнутый по умолчанию, opts.closed=false —
 * открытый): убирает повторы, считает длины сегментов и накопленную длину.
 */
export function normalizeNpcRoute(points, opts) {
  if (!Array.isArray(points)) return null;
  const closed = !(opts && opts.closed === false);
  const pts = [];
  for (const p of points) {
    if (!finite3(p)) continue;
    const q = [p[0], p[1], p[2]];
    const last = pts[pts.length - 1];
    if (last) {
      const d = Math.hypot(q[0] - last[0], q[1] - last[1], q[2] - last[2]);
      if (d < 1e-3) continue;
    }
    pts.push(q);
  }
  if (closed) {
    while (pts.length > 1) {
      const a = pts[0], b = pts[pts.length - 1];
      if (Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) < 1e-3) pts.pop();
      else break;
    }
  }
  if (closed ? pts.length < 3 : pts.length < 2) return null;
  const n = pts.length;
  const segCount = closed ? n : n - 1;
  const dist = new Array(segCount);
  const cum = new Array(segCount + 1);
  cum[0] = 0;
  for (let i = 0; i < segCount; i++) {
    const a = pts[i], b = pts[(i + 1) % n];
    const d = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    dist[i] = d;
    cum[i + 1] = cum[i] + d;
  }
  const length = cum[segCount];
  if (!(length > 1)) return null;
  return { points: pts, dist, cum, length, closed, segCount };
}

/**
 * Точка и единичная касательная на расстоянии s от начала маршрута
 * (s зацикливается по длине).
 */
export function sampleNpcRoute(route, s, out) {
  const target = out || { x: 0, y: 0, z: 0, tx: 0, ty: 0, tz: 1 };
  if (!route || !route.points || !route.points.length) return target;
  const pts = route.points;
  const n = pts.length;
  const L = route.length;
  const closed = route.closed !== false;
  const segCount = route.segCount || (closed ? n : n - 1);
  let u = Number.isFinite(s) ? s : 0;
  if (closed) {
    u %= L;
    if (u < 0) u += L;
  } else if (u < 0 || u > L) {
    /* Открытый маршрут (UTT): за стартом/финишем продолжаем по горизонтали,
       чтобы стартовая решётка и уход после финиша не телепортировались. */
    const i0 = u < 0 ? 0 : segCount - 1;
    const a = pts[i0], b = pts[i0 + 1];
    const seg = route.dist[i0] || 1e-9;
    const tx = (b[0] - a[0]) / seg, tz = (b[2] - a[2]) / seg;
    const extra = u < 0 ? u : (u - L);
    const base = u < 0 ? a : b;
    target.x = base[0] + tx * extra;
    /* За стартом/финишем держим высоту конца линии: иначе линейное
       продолжение наклонного участка уводит стартовую решётку под землю. */
    target.y = base[1];
    target.z = base[2] + tz * extra;
    target.tx = tx; target.ty = 0; target.tz = tz;
    return target;
  }
  let lo = 0, hi = segCount;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (route.cum[mid] <= u) lo = mid; else hi = mid;
  }
  const i = Math.min(segCount - 1, Math.max(0, lo));
  const a = pts[i], b = pts[(i + 1) % n];
  const seg = route.dist[i] || 1e-9;
  const t = clamp((u - route.cum[i]) / seg, 0, 1);
  target.x = a[0] + (b[0] - a[0]) * t;
  target.y = a[1] + (b[1] - a[1]) * t;
  target.z = a[2] + (b[2] - a[2]) * t;
  target.tx = (b[0] - a[0]) / seg;
  target.ty = (b[1] - a[1]) / seg;
  target.tz = (b[2] - a[2]) / seg;
  return target;
}

/**
 * Создаёт борт на маршруте. phase — доля круга [0…1], с которой стартует NPC.
 * Одинаковые opts дают одинаковое состояние (детерминированно).
 */
export function createNpcPilot(opts) {
  opts = opts || {};
  const route = opts.route;
  if (!route || !route.points || !(route.length > 0)) return null;
  const profile = npcDifficulty(opts.difficulty);
  const index = Math.max(0, opts.index | 0);
  const seed = (Number.isFinite(opts.seed) ? opts.seed : hashSeed(profile.id + ':' + index)) >>> 0;
  const rnd = mulberry32(seed);
  const cruise = profile.speed + (rnd() * 2 - 1) * profile.speedSpread;
  const phase = Number.isFinite(opts.phase) ? ((opts.phase % 1) + 1) % 1 : (index * 0.23) % 1;
  const pilot = {
    index,
    name: opts.name || NPC_NAMES[index % NPC_NAMES.length],
    color: Number.isFinite(opts.color) ? opts.color : NPC_COLORS[index % NPC_COLORS.length],
    difficulty: profile.id,
    profile,
    route,
    routeIndex: opts.routeIndex | 0,
    seed,
    cruise,
    speed: cruise * 0.85,
    s: phase * route.length,
    lateral: 0,
    vertical: 0,
    yaw: 0,
    pitch: 0,
    roll: 0,
    vx: 0,
    vy: 0,
    vz: 0,
    pos: { x: 0, y: 0, z: 0 },
    phases: [rnd() * Math.PI * 2, rnd() * Math.PI * 2, rnd() * Math.PI * 2, rnd() * Math.PI * 2],
  };
  const sm = sampleNpcRoute(route, pilot.s);
  pilot.pos.x = sm.x; pilot.pos.y = sm.y; pilot.pos.z = sm.z;
  pilot.yaw = Math.atan2(sm.tx, sm.tz);
  pilot.vx = sm.tx * pilot.speed;
  pilot.vy = sm.ty * pilot.speed;
  pilot.vz = sm.tz * pilot.speed;
  return pilot;
}

/* F-14: переиспользуемые слоты списка сущностей — без аллокаций на каждом
   шаге/борту (steady-state ~0 новых объектов). */
const _entityList = [];
const _entityPool = [];
function entityListOf(ctx, pilots, selfIndex) {
  const list = _entityList;
  list.length = 0;
  if (ctx && ctx.player && Number.isFinite(ctx.player.x) && Number.isFinite(ctx.player.y) && Number.isFinite(ctx.player.z)) {
    list.push(ctx.player);
  }
  let slot = 0;
  for (let i = 0; i < pilots.length; i++) {
    const other = pilots[i];
    if (i === selfIndex || !other || !other.pos) continue;
    let e = _entityPool[slot];
    if (!e) e = _entityPool[slot] = { x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0 };
    e.x = other.pos.x; e.y = other.pos.y; e.z = other.pos.z;
    e.vx = other.vx || 0; e.vy = other.vy || 0; e.vz = other.vz || 0;
    list.push(e);
    slot++;
  }
  return list;
}

const _cur = { x: 0, y: 0, z: 0, tx: 0, ty: 0, tz: 1 };
const _turnA = { x: 0, y: 0, z: 0, tx: 0, ty: 0, tz: 1 };
const _turnB = { x: 0, y: 0, z: 0, tx: 0, ty: 0, tz: 1 };
const _next = { x: 0, y: 0, z: 0, tx: 0, ty: 0, tz: 1 };

function candidatePosition(pilot, route, s, lat, vert, center, out) {
  /* right = (tz, 0, -tx) — как в addAmbientDrone (сбоку от трассы). */
  out.x = center.x + center.tz * lat;
  out.y = center.y + vert;
  out.z = center.z - center.tx * lat;
  out.s = s;
  return out;
}

/**
 * Шаг всех NPC. pilots — массив из createNpcPilot; ctx:
 *   { player?:{x,y,z,vx?,vy?,vz?}, safe?:(x,y,z)=>boolean }
 * Меняет состояние пилотов на месте; возвращает pilots.
 */
export function stepNpcPilots(pilots, dt, ctx) {
  if (!Array.isArray(pilots) || !pilots.length) return pilots;
  const step = Number(dt);
  if (!(step > 0)) return pilots;
  const h = Math.min(0.1, step);
  ctx = ctx || {};
  const safe = typeof ctx.safe === 'function' ? ctx.safe : () => true;

  for (let i = 0; i < pilots.length; i++) {
    const p = pilots[i];
    if (!p || !p.route || !p.profile) continue;
    const profile = p.profile;
    const route = p.route;
    const L = route.length;
    const oldPos = p.pos;
    const oldLat = p.lateral;
    const oldVert = p.vertical;

    sampleNpcRoute(route, p.s, _cur);
    const rightX = _cur.tz, rightZ = -_cur.tx;

    /* Кривизна впереди: смотрим направление через ~4–10 м и ограничиваем
       скорость в крутом повороте. */
    const look = 3.3 + p.speed * 0.55;
    sampleNpcRoute(route, p.s + 1.6 + p.speed * 0.25, _turnA);
    sampleNpcRoute(route, p.s + 1.6 + p.speed * 0.25 + look, _turnB);
    const yawA = Math.atan2(_turnA.tx, _turnA.tz);
    const yawB = Math.atan2(_turnB.tx, _turnB.tz);
    const curve = wrapAngle(yawB - yawA) / Math.max(1.5, look);
    const cornerSpeed = Math.sqrt(profile.cornerAccel / Math.max(1e-4, Math.abs(curve)));

    const cyc = (Math.PI * 2 * p.s) / L;
    const ph = p.phases;
    let targetLat = profile.wanderLat * (0.65 * Math.sin(cyc * 2 + ph[0]) + 0.35 * Math.sin(cyc * 5 + ph[1]));
    let targetVert = profile.wanderVert * (0.65 * Math.sin(cyc * 3 + ph[2]) + 0.35 * Math.sin(cyc * 7 + ph[3]));
    let speedScale = 1;

    /* «Хвост»: на высокой сложности NPC подтягивается за игроком впереди,
       повторяя его боковое/высотное положение, пока дистанция безопасна. */
    const player = (ctx.player && Number.isFinite(ctx.player.x) && Number.isFinite(ctx.player.y) && Number.isFinite(ctx.player.z))
      ? ctx.player : null;
    if (player && profile.chase > 0) {
      const pdx = player.x - oldPos.x, pdy = player.y - oldPos.y, pdz = player.z - oldPos.z;
      const pDist = Math.hypot(pdx, pdy, pdz);
      const pAhead = pdx * _cur.tx + pdz * _cur.tz;
      if (pAhead > 3 && pDist < 24 && pDist > profile.separation * 1.8) {
        const pLat = pdx * rightX + pdz * rightZ;
        targetLat += clamp(pLat, -profile.maxLat * 2, profile.maxLat * 2) * 0.55 * profile.chase;
        targetVert += clamp(pdy, -profile.maxVert * 2, profile.maxVert * 2) * 0.45 * profile.chase;
        speedScale = Math.max(speedScale, 1 + 0.10 * profile.chase);
      }
    }

    /* Расхождение с игроком и другими бортами: прогноз на ~1 с, тем раньше,
       чем больше скорость сближения. */
    const entities = entityListOf(ctx, pilots, i);
    for (let e = 0; e < entities.length; e++) {
      const en = entities[e];
      const ax = en.x - oldPos.x, ay = en.y - oldPos.y, az = en.z - oldPos.z;
      const rvx = (en.vx || 0) - p.vx, rvy = (en.vy || 0) - p.vy, rvz = (en.vz || 0) - p.vz;
      const vv = rvx * rvx + rvy * rvy + rvz * rvz;
      const tc = vv > 0.04 ? clamp(-(ax * rvx + ay * rvy + az * rvz) / vv, 0, 1.0) : 0;
      const mx = ax + rvx * tc, my = ay + rvy * tc, mz = az + rvz * tc;
      const distPred = Math.hypot(mx, my, mz);
      const distNow = Math.hypot(ax, ay, az);
      const closing = distNow > 1e-3 ? -(ax * rvx + ay * rvy + az * rvz) / distNow : 0;
      const radius = profile.avoidRadius + Math.max(0, closing) * (0.55 + profile.evade * 0.25);
      const danger = Math.min(distPred, distNow);
      if (danger > radius) continue;
      const w = 1 - danger / radius;
      const w2 = w * w;
      const localLat = mx * rightX + mz * rightZ;
      const latSign = Math.abs(localLat) > 0.15 ? (localLat > 0 ? -1 : 1) : ((p.index + e) % 2 ? 1 : -1);
      targetLat += latSign * w2 * profile.maxLat * 1.8;
      const vertSign = Math.abs(my) > 0.2 ? (my > 0 ? -1 : 1) : 1;
      targetVert += vertSign * w2 * profile.maxVert * 1.7;

      const aheadDot = mx * _cur.tx + mz * _cur.tz;
      if (aheadDot > 0) speedScale -= 0.32 * w2;
      else speedScale += 0.22 * profile.evade * w2;

      if (danger < profile.separation) {
        const hard = clamp((profile.separation - danger) / profile.separation, 0, 1);
        targetLat += latSign * hard * profile.maxLat * 2.4;
        targetVert += vertSign * hard * profile.maxVert * 2.2;
        speedScale -= 0.20 * hard;
      }
    }

    speedScale = clamp(speedScale, 0.45, 1 + Math.max(0.22, profile.evade * 0.25));
    let desired = Math.min(p.cruise, cornerSpeed) * speedScale;
    desired = clamp(desired, 1.1, p.cruise * 1.3);
    p.speed += clamp(desired - p.speed, -profile.accel * 1.8 * h, profile.accel * h);
    if (!(p.speed > 0.1)) p.speed = 0.1;
    const newS = (p.s + p.speed * h) % L;

    targetLat = clamp(targetLat, -profile.maxLat, profile.maxLat);
    targetVert = clamp(targetVert, -profile.maxVert, profile.maxVert);
    const kLat = 1 - Math.exp(-profile.latRate * h);
    const kVert = 1 - Math.exp(-profile.vertRate * h);
    const newLat = oldLat + (targetLat - oldLat) * kLat;
    const newVert = oldVert + (targetVert - oldVert) * kVert;

    sampleNpcRoute(route, newS, _next);
    const cand = { x: 0, y: 0, z: 0, s: newS };
    const trial = [
      [newLat, newVert],
      [newLat, oldVert],
      [oldLat, newVert],
      [newLat, clamp(-newVert, -profile.maxVert, profile.maxVert)],
      [oldLat, oldVert],
    ];
    let chosen = null;
    for (let t = 0; t < trial.length; t++) {
      candidatePosition(p, route, newS, trial[t][0], trial[t][1], _next, cand);
      if (safe(cand.x, cand.y, cand.z)) {
        chosen = { lat: trial[t][0], vert: trial[t][1], x: cand.x, y: cand.y, z: cand.z };
        break;
      }
    }

    if (chosen) {
      /* Скорость для прогноза на следующем шаге. */
      p.vx = (chosen.x - oldPos.x) / h;
      p.vy = (chosen.y - oldPos.y) / h;
      p.vz = (chosen.z - oldPos.z) / h;
      p.pos.x = chosen.x; p.pos.y = chosen.y; p.pos.z = chosen.z;
      p.lateral = chosen.lat;
      p.vertical = chosen.vert;
      p.s = newS;
    } else {
      /* Даже старая точка на новом s небезопасна — остаёмся на месте
         (маршрут проверен, сюда попадать не должны). */
      p.vx = p.vy = p.vz = 0;
      p.speed = Math.max(0.1, p.speed * 0.5);
    }

    const targetYaw = Math.atan2(_next.tx, _next.tz);
    p.yaw += wrapAngle(targetYaw - p.yaw) * (1 - Math.exp(-9 * h));
    const horiz = Math.hypot(_next.tx, _next.tz) || 1;
    const targetPitch = -Math.atan2(_next.ty, horiz);
    p.pitch += (targetPitch - p.pitch) * (1 - Math.exp(-6 * h));
    const bankTarget = clamp(
      -Math.atan2(curve * p.speed * p.speed, 9.81) * profile.bankGain,
      -profile.maxBank, profile.maxBank
    );
    p.roll += (bankTarget - p.roll) * (1 - Math.exp(-4.5 * h));
  }
  return pilots;
}
