/**
 * NPC для одиночных гонок на время — чистые расчёты без three.js/DOM.
 *
 * Гоночный борт идёт по идеальной линии трассы (замкнутой или открытой
 * «старт → кольца → посадка» для UTT), проходит ворота строго по порядку,
 * умеет промахиваться и попадать в рамку с последующим возвратом,
 * финиширует и уходит с трассы. Используется в public/app.js и Node-тестах
 * (tools/test-npc-race.mjs).
 */

import {
  NPC_NAMES, NPC_COLORS, npcDifficulty, normalizeNpcRoute, sampleNpcRoute,
} from './npc-pilots.js';

export const RACE_GATE_PASS_MARGIN = 0.35;
export const RACE_GATE_FRAME_MARGIN = 0.65;

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const wrapAngle = (a) => {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
};
const mod = (v, m) => ((v % m) + m) % m;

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

/** Число запланированных ошибок за гонку по сложности и случайному roll. */
export function raceMistakeBudgetFor(difficulty, roll) {
  const r = clamp(Number.isFinite(Number(roll)) ? Number(roll) : 0, 0, 0.999999);
  if (difficulty === 'novice') return r < 0.25 ? 0 : r < 0.75 ? 1 : 2;
  if (difficulty === 'amateur') return r < 0.65 ? 0 : 1;
  return r < 0.90 ? 0 : 1;
}

/**
 * Замкнутый или открытый маршрут для гонки.
 * opts.closed=false — открытая линия UTT (старт → кольца → посадка).
 */
export function buildNpcRaceRoute(points, opts) {
  const closed = !(opts && opts.closed === false);
  return normalizeNpcRoute(points, { closed });
}

/**
 * Продольные позиции ворот на маршруте (метры от его начала).
 * Ищем ближайшую к центру ворот точку линии; для зачётного прохождения
 * важна геометрия плоскости, а эти числа задают порядок и точку возврата.
 */
export function gatePositionsOnRoute(route, gates) {
  if (!route || !Array.isArray(gates) || !gates.length) return [];
  const closed = route.closed !== false;
  const L = route.length;
  const step = Math.max(0.3, Math.min(0.75, L / 1600));
  const probe = { x: 0, y: 0, z: 0, tx: 0, ty: 0, tz: 1 };
  const out = [];
  const limit = closed ? L - 1e-6 : L + 1e-6;
  let minS = 0;
  for (const g of gates) {
    const gp = g && g.pos;
    if (!Array.isArray(gp) || gp.length < 3) { out.push(minS); continue; }
    let best = Infinity, bestS = minS;
    /* Ищем только впереди предыдущих ворот: на UTT старт и посадочная
       площадка совпадают по координатам, и без этого финиш находился бы
       в начале линии. */
    for (let s = minS; s <= limit; s += step) {
      sampleNpcRoute(route, s, probe);
      const dx = probe.x - gp[0], dy = probe.y - gp[1], dz = probe.z - gp[2];
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < best) { best = d2; bestS = s; }
    }
    out.push(bestS);
    minS = Math.min(limit, bestS + step * 0.5);
  }
  return out;
}

/**
 * Проверка, что отметки ворот на маршруте монотонны и каждая отметка
 * действительно находится у своих ворот (fail-safe для спортивных кривых).
 */
export function npcRaceGateRouteValid(route, gates, gateDists) {
  if (!route || !Array.isArray(gates) || !gates.length || !Array.isArray(gateDists)) return false;
  if (gateDists.length !== gates.length) return false;
  const probe = { x: 0, y: 0, z: 0, tx: 0, ty: 0, tz: 1 };
  for (let i = 0; i < gates.length; i++) {
    const g = gates[i];
    if (!g || !Array.isArray(g.pos) || g.pos.length < 3) return false;
    const d = Number(gateDists[i]);
    if (!Number.isFinite(d) || d < 0 || d > route.length + 1e-6) return false;
    if (i > 0 && d <= Number(gateDists[i - 1]) + 0.5) return false;
    sampleNpcRoute(route, d, probe);
    const dist = Math.hypot(probe.x - g.pos[0], probe.y - g.pos[1], probe.z - g.pos[2]);
    if (dist > Math.max(1.5, Number(g.r) || 3)) return false;
  }
  return true;
}

/**
 * Исход пересечения плоскости кольцевых ворот: 'pass' | 'frame' | 'miss'.
 * Возвращает null, если поступательного пересечения плоскости не было
 * (например, NPC возвращается назад после ошибки).
 */
export function gateCrossingOutcome(gate, prev, cur) {
  if (!gate || gate.type !== 'ring' || !Array.isArray(gate.pos) || !prev || !cur) return null;
  const yaw = gate.faceYaw || 0;
  const nx = Math.sin(yaw), nz = Math.cos(yaw);
  const rx = Math.cos(yaw), rz = -Math.sin(yaw);
  const gx = gate.pos[0], gy = gate.pos[1], gz = gate.pos[2];
  const ap = (prev.x - gx) * nx + (prev.z - gz) * nz;
  const ac = (cur.x - gx) * nx + (cur.z - gz) * nz;
  if (!(ap < 0 && ac >= 0)) return null;
  const denom = ac - ap;
  const t = denom > 1e-12 ? clamp(-ap / denom, 0, 1) : 0;
  const csP = (prev.x - gx) * rx + (prev.z - gz) * rz;
  const csC = (cur.x - gx) * rx + (cur.z - gz) * rz;
  const cs = csP + (csC - csP) * t;
  const cy = (prev.y - gy) + ((cur.y - gy) - (prev.y - gy)) * t;
  const m = Math.max(Math.abs(cs), Math.abs(cy));
  const r = Number(gate.r) || 3;
  let outcome;
  if (m <= r - RACE_GATE_PASS_MARGIN) outcome = 'pass';
  else if (m <= r + RACE_GATE_FRAME_MARGIN) outcome = 'frame';
  else outcome = 'miss';
  return {
    outcome, t, cs, cy,
    edge: Math.abs(cs) >= Math.abs(cy) ? 'side' : 'top',
    x: prev.x + (cur.x - prev.x) * t,
    y: prev.y + (cur.y - prev.y) * t,
    z: prev.z + (cur.z - prev.z) * t,
  };
}

/**
 * Исход прохождения ворот для борта на линии: в момент пересечения
 * продольной отметки ворот (travel >= gateT) интерполируем позицию и
 * проверяем её в системе ворот. В отличие от строгого знака плоскости,
 * это работает и на косых воротах, где линия после ворот сразу уходит
 * в сторону (например, последнее кольцо UTT перед посадкой).
 */
export function gateApproachOutcome(gate, prev, cur, prevTravel, curTravel, gateT) {
  if (!gate || gate.type !== 'ring' || !Array.isArray(gate.pos) || !prev || !cur) return null;
  if (!(Number.isFinite(gateT) && prevTravel < gateT && curTravel >= gateT)) return null;
  const denom = curTravel - prevTravel;
  const t = denom > 1e-12 ? clamp((gateT - prevTravel) / denom, 0, 1) : 1;
  const x = prev.x + (cur.x - prev.x) * t;
  const y = prev.y + (cur.y - prev.y) * t;
  const z = prev.z + (cur.z - prev.z) * t;
  const yaw = gate.faceYaw || 0;
  const rx = Math.cos(yaw), rz = -Math.sin(yaw);
  const cs = (x - gate.pos[0]) * rx + (z - gate.pos[2]) * rz;
  const cy = y - gate.pos[1];
  const m = Math.max(Math.abs(cs), Math.abs(cy));
  const r = Number(gate.r) || 3;
  let outcome;
  if (m <= r - RACE_GATE_PASS_MARGIN) outcome = 'pass';
  else if (m <= r + RACE_GATE_FRAME_MARGIN) outcome = 'frame';
  else outcome = 'miss';
  return {
    outcome, t, cs, cy,
    edge: Math.abs(cs) >= Math.abs(cy) ? 'side' : 'top',
    x, y, z,
  };
}

const _sm = { x: 0, y: 0, z: 0, tx: 0, ty: 0, tz: 1 };

/** Создаёт гоночный борт на стартовой решётке (скорость 0, ждёт «СТАРТ!»). */
export function createNpcRacePilot(opts) {
  opts = opts || {};
  const route = opts.route;
  const gates = Array.isArray(opts.gates) ? opts.gates : [];
  const gateDists = Array.isArray(opts.gateDists) ? opts.gateDists : [];
  if (!route || !route.points || !(route.length > 0) || !gates.length || gateDists.length !== gates.length) return null;
  const profile = npcDifficulty(opts.difficulty);
  const index = Math.max(0, opts.index | 0);
  const closed = opts.closed !== false && route.closed !== false;
  const seed = (Number.isFinite(opts.seed) ? opts.seed : 1) >>> 0;
  const rnd = mulberry32(seed);
  const cruise = profile.speed + (rnd() * 2 - 1) * profile.speedSpread;
  const gridBack = Number.isFinite(opts.gridBack) ? Math.max(0, opts.gridBack) : 2.2 * (Math.floor(index / 2) + 1);
  const gridLane = Number.isFinite(opts.gridLane) ? clamp(opts.gridLane, -2.4, 2.4) : (index % 2 ? 1 : -1) * 1.6;
  /* Две гоночные полосы внутри проёма ворот: борт не идёт по центру линии
     и не перекрывает игроку вид, но остаётся внутри рамки (r ≥ 2.4). */
  const laneBase = (gridLane >= 0 ? 1 : -1) * 1.3;
  const L = route.length;
  const startS = closed ? mod(-gridBack, L) : -gridBack;
  sampleNpcRoute(route, startS, _sm);
  const p = {
    index,
    name: opts.name || NPC_NAMES[index % NPC_NAMES.length],
    color: Number.isFinite(opts.color) ? opts.color : NPC_COLORS[index % NPC_COLORS.length],
    difficulty: profile.id,
    profile,
    route,
    closed,
    gates,
    gateDists: gateDists.slice(),
    gateTravel: gateDists.map((d) => d + gridBack),
    gateIndex: 0,
    gateTimes: [],
    gridBack,
    gridLane,
    laneBase,
    travel: 0,
    s: startS,
    speed: 0,
    cruise,
    lateral: gridLane,
    vertical: 0.9,
    yaw: Math.atan2(_sm.tx, _sm.tz),
    pitch: 0,
    roll: 0,
    vx: 0, vy: 0, vz: 0,
    pos: {
      x: _sm.x + _sm.tz * gridLane,
      y: _sm.y + 0.9,
      z: _sm.z - _sm.tx * gridLane,
    },
    mode: 'race',
    recover: null,
    errorCurrent: null,
    plannedErrors: new Map(),
    errorsPlan: [],
    hitCount: 0,
    missCount: 0,
    recoveryCount: 0,
    finishTime: null,
    clock: 0,
    impactSeq: 0,
    lastImpact: null,
    hitShake: 0,
    finishSide: (index % 2 ? 1 : -1),
    phases: [rnd() * Math.PI * 2, rnd() * Math.PI * 2, rnd() * Math.PI * 2],
    seed,
  };
  return p;
}

/**
 * Планирует ошибки на кольцевых воротах (кроме первых ворот и финишной
 * площадки): count по сложности, тип «промах»/«рамка», пауза между ошибками.
 * canError(gateIndex, descriptor) может запретить ошибку в тесном месте.
 */
export function planNpcRaceMistakes(pilot, seed, canError) {
  if (!pilot || !Array.isArray(pilot.gates)) return [];
  pilot.plannedErrors = new Map();
  pilot.errorsPlan = [];
  pilot.errorCurrent = null;
  const ringIdx = [];
  for (let i = 0; i < pilot.gates.length; i++) {
    if (pilot.gates[i] && pilot.gates[i].type === 'ring') ringIdx.push(i);
  }
  /* Первые кольцевые ворота оставляем чистыми: гонка начинается без хаоса. */
  const eligible = ringIdx.slice(1);
  if (!eligible.length) return [];
  const rng = mulberry32((Number.isFinite(seed) ? seed : pilot.seed + 7919) >>> 0);
  const budget = raceMistakeBudgetFor(pilot.profile.id, rng());
  if (!budget) return [];
  for (let i = eligible.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = eligible[i]; eligible[i] = eligible[j]; eligible[j] = tmp;
  }
  const missWeight = pilot.profile.id === 'expert' ? 0.6 : pilot.profile.id === 'amateur' ? 0.55 : 0.5;
  const picked = [];
  for (const gi of eligible) {
    if (picked.length >= budget) break;
    if (picked.some((other) => Math.abs(other - gi) < 2)) continue;
    const type = rng() < missWeight ? 'miss' : 'frame';
    const sideFirst = rng() < 0.5 ? 1 : -1;
    const variants = [
      { type, axis: 'side', side: sideFirst },
      { type, axis: 'side', side: -sideFirst },
      { type, axis: 'up', side: 1 },
    ];
    let chosen = null;
    for (const v of variants) {
      const desc = { gateIndex: gi, type: v.type, axis: v.axis, side: v.side };
      if (typeof canError === 'function' && !canError(gi, desc)) continue;
      chosen = desc;
      break;
    }
    if (!chosen) continue;
    picked.push(gi);
    pilot.plannedErrors.set(gi, chosen);
    pilot.errorsPlan.push(chosen);
  }
  pilot.errorsPlan.sort((a, b) => a.gateIndex - b.gateIndex);
  return pilot.errorsPlan.slice();
}

function setRacePosition(p, sample, lat, vert) {
  p.x = sample.x + sample.tz * lat;
  p.y = sample.y + vert;
  p.z = sample.z - sample.tx * lat;
  return p;
}
const _candPos = { x: 0, y: 0, z: 0 };

function passRaceGate(p, elapsed, events) {
  const gi = p.gateIndex;
  p.gateTimes.push(Math.max(0, elapsed));
  if (p.plannedErrors) p.plannedErrors.delete(gi);
  p.errorCurrent = null;
  p.recover = null;
  p.gateIndex++;
  events.push({ type: 'gate', pilot: p, gateIndex: gi, time: Math.max(0, elapsed) });
  if (p.gateIndex >= p.gates.length) {
    p.mode = 'finished';
    p.finishTime = Math.max(0, elapsed);
    p.finishSide = (p.index % 2 ? 1 : -1);
    events.push({ type: 'finish', pilot: p, time: p.finishTime });
  } else {
    p.mode = 'race';
  }
}

function beginRecovery(p, gate, cr, events) {
  const gi = p.gateIndex;
  const type = cr.outcome === 'miss' ? 'miss' : 'frame';
  const gateT = p.gateTravel[gi] != null ? p.gateTravel[gi] : p.travel;
  const profile = p.profile;
  const sideFromHit = cr.cs >= 0 ? 1 : -1;
  const side = p.hitShake > 0 ? sideFromHit : (p.laneBase >= 0 ? 1 : -1);
  const approachDist = clamp(9 + p.speed * 1.1, 11, 24);
  const approachTravel = Math.max(0, gateT - approachDist);
  const f = (Math.abs(Math.sin((p.recoveryCount + 1) * 12.9898 + p.index * 78.233)) % 1);
  const overshoot = type === 'frame' ? 1.4 + f * 1.2 : 3.2 + f * 2.0;
  const returnLat = side * clamp((Number(gate.r) || 3) * 0.55, 0.85, 1.55);
  const prevSpeed = Math.max(p.speed, 0.5);
  const slowSpeed = type === 'frame' ? Math.max(1.4, prevSpeed * 0.36) : Math.max(2.2, Math.min(p.cruise * 0.68, prevSpeed * 0.75));
  const returnSpeed = Math.max(3.4, p.cruise * 0.58);
  const alignSpeed = Math.max(4.2, Math.min(p.cruise, 5.2 + profile.accel));
  p.recover = {
    gateIndex: gi, type, phase: 'overshoot', side,
    turnTravel: p.travel + overshoot, approachTravel,
    returnLat, offsetLat: p.lateral, offsetVert: p.vertical,
    slowSpeed, returnSpeed, alignSpeed,
  };
  p.recoveryCount++;
  p.mode = 'recover';
  p.errorCurrent = null;
  if (p.plannedErrors) p.plannedErrors.delete(gi);
  if (type === 'miss') {
    p.missCount++;
    p.speed = Math.max(1.5, p.speed * 0.8);
    events.push({ type: 'miss', pilot: p, gateIndex: gi, x: p.pos.x, y: p.pos.y, z: p.pos.z });
  } else {
    p.hitCount++;
    p.speed = Math.max(1.2, p.speed * 0.5);
    p.hitShake = 1;
    p.roll += side * 0.42;
    p.impactSeq++;
    p.lastImpact = { gateIndex: gi, x: cr.x, y: cr.y, z: cr.z, side };
    events.push({ type: 'frame', pilot: p, gateIndex: gi, x: cr.x, y: cr.y, z: cr.z, side });
  }
}

/**
 * Шаг гонки всех NPC. pilots — из createNpcRacePilot.
 * ctx: { elapsed?: секунды с «СТАРТ!», safe?: (x,y,z)=>boolean, onEvent?: fn }.
 * Возвращает массив событий: gate / miss / frame / finish.
 */
export function stepNpcRacePilots(pilots, dt, ctx) {
  const events = [];
  if (!Array.isArray(pilots) || !pilots.length) return events;
  const step = Number(dt);
  if (!(step > 0)) return events;
  const h = Math.min(0.1, step);
  ctx = ctx || {};
  const safe = typeof ctx.safe === 'function' ? ctx.safe : () => true;
  const onEvent = typeof ctx.onEvent === 'function' ? ctx.onEvent : null;

  for (let index = 0; index < pilots.length; index++) {
    const p = pilots[index];
    if (!p || !p.route || !p.profile) continue;
    const profile = p.profile;
    const route = p.route;
    const L = route.length;
    const closed = p.closed;
    p.clock += h;
    const elapsed = Number.isFinite(ctx.elapsed) ? Math.max(0, ctx.elapsed) : p.clock;
    const prevX = p.pos.x, prevY = p.pos.y, prevZ = p.pos.z;
    const prevTravel = p.travel;
    const oldLat = p.lateral, oldVert = p.vertical;
    const oldSpeed = p.speed;

    /* Текущая точка маршрута и кривизна впереди (для скорости и крена). */
    p.s = closed ? mod(p.travel - p.gridBack, L) : p.travel - p.gridBack;
    sampleNpcRoute(route, p.s, _cur);
    const look = 3.3 + p.speed * 0.55;
    sampleNpcRoute(route, p.s + 1.6 + p.speed * 0.25, _turnA);
    sampleNpcRoute(route, p.s + 1.6 + p.speed * 0.25 + look, _turnB);
    const curve = wrapAngle(Math.atan2(_turnB.tx, _turnB.tz) - Math.atan2(_turnA.tx, _turnA.tz)) / Math.max(1.5, look);
    const cornerSpeed = Math.sqrt(profile.cornerAccel / Math.max(1e-4, Math.abs(curve)));

    const gt = p.gateIndex < p.gates.length ? p.gates[p.gateIndex] : null;
    const gateT = p.gateTravel[p.gateIndex] != null ? p.gateTravel[p.gateIndex] : Infinity;
    const distGate = gateT - p.travel;

    let targetLat = 0, targetVert = 0, desiredSpeed = 0, dirSign = 1;
    let freeOffsets = false;
    let phase = 'race';
    let inReturn = false;

    if (p.mode === 'finished') {
      phase = 'finished';
      desiredSpeed = 0;
      targetLat = (p.finishSide || 1) * 4.6;
      targetVert = 5.2;
      freeOffsets = true;
    } else if (p.recover) {
      const rec = p.recover;
      freeOffsets = true;
      if (rec.phase === 'overshoot') {
        phase = 'overshoot';
        dirSign = 1;
        const off = rec.type === 'frame' ? 0.36 : 0.82;
        targetLat = rec.type === 'frame' ? rec.returnLat * off : rec.offsetLat * off;
        targetVert = rec.type === 'frame' ? 0.6 : rec.offsetVert * 0.9 + 0.25;
        desiredSpeed = rec.slowSpeed;
      } else if (rec.phase === 'return') {
        phase = 'return';
        dirSign = -1;
        inReturn = true;
        targetLat = rec.returnLat;
        targetVert = 0.45;
        desiredSpeed = rec.returnSpeed;
      } else {
        phase = 'align';
        dirSign = 1;
        targetLat = 0;
        targetVert = 0.14;
        desiredSpeed = Math.min(p.cruise, rec.alignSpeed);
      }
    } else {
      let err = null;
      if (gt && gt.type === 'ring' && Number.isFinite(gateT) && p.plannedErrors && p.plannedErrors.has(p.gateIndex)) {
        const lead = Math.max(10, p.speed * 2.1 + (Number(gt.r) || 3) * 2.2);
        if (!p.errorCurrent && distGate <= lead && distGate > -1) {
          p.errorCurrent = p.plannedErrors.get(p.gateIndex);
        }
        if (p.errorCurrent && p.errorCurrent.gateIndex === p.gateIndex) err = p.errorCurrent;
      }
      if (err) {
        phase = 'error';
        freeOffsets = true;
        const r = Number(gt.r) || 3;
        /* Запас компенсирует проекцию бокового смещения линии на плоскость
           ворот при косом подлёте (иначе «рамка» может пройти как pass). */
        const off = err.type === 'miss' ? r + 2.0 : r + 0.45;
        targetLat = err.axis === 'side' ? err.side * off : p.laneBase * 0.3;
        targetVert = err.axis === 'up' ? off : 0.25;
        desiredSpeed = Math.min(p.cruise, cornerSpeed) * (err.type === 'frame' ? 0.97 : 0.9);
      } else {
        const cyc = (Math.PI * 2 * p.s) / L;
        const ph = p.phases;
        targetLat = p.laneBase + 0.18 * Math.sin(cyc * 2 + ph[0]) + 0.06 * Math.sin(cyc * 5 + ph[1]);
        targetVert = 0.12 * Math.sin(cyc * 3 + ph[2]) + 0.04 * Math.sin(cyc * 7 + ph[0]);
        desiredSpeed = Math.min(p.cruise, cornerSpeed);
        /* UTT: к посадочной площадке NPC тормозит как пилот, а не пролетает
           её на крейсерской скорости (честная фора на финише). */
        if (gt && gt.type === 'land' && Number.isFinite(gateT)) {
          const remain = Math.max(0, gateT - p.travel);
          const stopSpeed = 1.2;
          const brake = Math.max(1, profile.accel * 2.2);
          const vLimit = Math.sqrt(stopSpeed * stopSpeed + 2 * brake * remain);
          desiredSpeed = Math.min(desiredSpeed, vLimit);
        }
      }
    }

    /* Скорость: разгон ограничен, торможение — сильнее. */
    if (p.mode === 'finished') {
      p.speed = Math.max(0, p.speed - profile.accel * 2.4 * h);
    } else {
      p.speed += clamp(desiredSpeed - p.speed, -profile.accel * 2.2 * h, profile.accel * h);
      if (!(p.speed > 0.1)) p.speed = 0.1;
    }

    /* Продольное перемещение (назад — только на этапе возврата). */
    let newTravel = p.travel + p.speed * h * dirSign;
    const rec = p.recover;
    if (rec && phase === 'overshoot' && newTravel >= rec.turnTravel) {
      newTravel = rec.turnTravel;
      rec.phase = 'return';
      p.speed = Math.max(p.speed, 1.2);
    } else if (rec && phase === 'return' && newTravel <= rec.approachTravel) {
      newTravel = rec.approachTravel;
      rec.phase = 'align';
      p.speed = Math.min(p.speed, 2.2);
    }
    const newS = closed ? mod(newTravel - p.gridBack, L) : newTravel - p.gridBack;
    sampleNpcRoute(route, newS, _next);

    if (!freeOffsets) {
      /* 1.65 м + габарит проходят в любую гоночную раму (r ≥ 2.4, запас 0.35). */
      targetLat = clamp(targetLat, -1.65, 1.65);
      targetVert = clamp(targetVert, -0.4, 0.4);
    } else {
      targetLat = clamp(targetLat, -8, 8);
      targetVert = clamp(targetVert, -2, 8);
    }
    const kLat = 1 - Math.exp(-profile.latRate * h);
    const kVert = 1 - Math.exp(-profile.vertRate * h);
    const newLat = oldLat + (targetLat - oldLat) * kLat;
    const newVert = oldVert + (targetVert - oldVert) * kVert;

    /* F-14: пробуем 4 варианта без аллокации массивов/объекта chosen. */
    _trialLat[0] = newLat; _trialVert[0] = newVert;
    _trialLat[1] = newLat; _trialVert[1] = oldVert;
    _trialLat[2] = oldLat; _trialVert[2] = newVert;
    _trialLat[3] = oldLat; _trialVert[3] = oldVert;
    let moved = false, chosenLat = 0, chosenVert = 0, chosenX = 0, chosenY = 0, chosenZ = 0;
    for (let t = 0; t < 4; t++) {
      setRacePosition(_candPos, _next, _trialLat[t], _trialVert[t]);
      if (safe(_candPos.x, _candPos.y, _candPos.z)) {
        moved = true;
        chosenLat = _trialLat[t]; chosenVert = _trialVert[t];
        chosenX = _candPos.x; chosenY = _candPos.y; chosenZ = _candPos.z;
        break;
      }
    }
    if (moved) {
      p.vx = (chosenX - prevX) / h;
      p.vy = (chosenY - prevY) / h;
      p.vz = (chosenZ - prevZ) / h;
      p.pos.x = chosenX; p.pos.y = chosenY; p.pos.z = chosenZ;
      p.lateral = chosenLat;
      p.vertical = chosenVert;
      p.travel = newTravel;
      p.s = newS;
    } else {
      /* Точка впереди перекрыта (например, подвижной помехой) — ждём. */
      p.vx = p.vy = p.vz = 0;
      p.speed = Math.max(0.1, oldSpeed * 0.5);
      if (phase === 'return') p.recover.phase = 'return';
    }

    /* Ориентация: в возврате нос развёрнут против линии. */
    const fwdYaw = Math.atan2(_next.tx, _next.tz);
    const targetYaw = dirSign >= 0 ? fwdYaw : wrapAngle(fwdYaw + Math.PI);
    p.yaw += wrapAngle(targetYaw - p.yaw) * (1 - Math.exp(-8 * h));
    const horiz = Math.hypot(_next.tx, _next.tz) || 1;
    const targetPitch = (dirSign >= 0 ? -1 : 1) * Math.atan2(_next.ty, horiz);
    p.pitch += (targetPitch - p.pitch) * (1 - Math.exp(-6 * h));
    let bankTarget = clamp(
      -Math.atan2(curve * p.speed * p.speed, 9.81) * profile.bankGain * dirSign,
      -profile.maxBank, profile.maxBank
    );
    if (p.hitShake > 0) {
      p.hitShake = Math.max(0, p.hitShake - 3.2 * h);
      bankTarget += Math.sin(p.clock * 42) * p.hitShake * 0.55;
      p.pitch += Math.sin(p.clock * 33) * p.hitShake * 0.25;
    }
    p.roll += (bankTarget - p.roll) * (1 - Math.exp(-5 * h));

    if (!moved || p.mode === 'finished' || dirSign < 0) continue;
    if (!gt) continue;

    if (gt.type === 'ring') {
      const cr = gateApproachOutcome(gt, { x: prevX, y: prevY, z: prevZ }, p.pos, prevTravel, newTravel, gateT);
      if (!cr) continue;
      if (cr.outcome === 'pass' || (p.recover && p.recover.phase === 'align')) {
        /* Возврат всегда заканчивается точным проходом: если из-за помехи
           центрирование не успело, всё равно не штрафуем повторно. */
        p.hitShake = 0;
        passRaceGate(p, elapsed, events);
      } else {
        beginRecovery(p, gt, cr, events);
      }
    } else if (p.travel >= gateT - 1e-4) {
      /* Посадочная площадка UTT: NPC финиширует над ней, без посадки. */
      p.hitShake = 0;
      passRaceGate(p, elapsed, events);
    }
  }

  if (onEvent) for (const e of events) onEvent(e);
  return events;
}

const _cur = { x: 0, y: 0, z: 0, tx: 0, ty: 0, tz: 1 };
const _trialLat = [0, 0, 0, 0];
const _trialVert = [0, 0, 0, 0];
const _turnA = { x: 0, y: 0, z: 0, tx: 0, ty: 0, tz: 1 };
const _turnB = { x: 0, y: 0, z: 0, tx: 0, ty: 0, tz: 1 };
const _next = { x: 0, y: 0, z: 0, tx: 0, ty: 0, tz: 1 };

/**
 * Таблица участников: NPC + игрок. Сортировка: финишировавшие по времени,
 * затем по числу ворот и продольному прогрессу. Возвращает строки с place.
 * player: { progress, totalGates, finished?, finishTime? }.
 */
export function buildNpcRaceStandings(pilots, player) {
  const rows = [];
  if (Array.isArray(pilots)) {
    for (const p of pilots) {
      if (!p) continue;
      const total = p.gates.length;
      const done = p.mode === 'finished' && p.finishTime != null;
      const gatesPassed = Math.min(p.gateIndex, total);
      let frac = 1;
      if (!done) {
        const prev = gatesPassed > 0 && p.gateTravel[gatesPassed - 1] != null ? p.gateTravel[gatesPassed - 1] : 0;
        const next = p.gateTravel[gatesPassed] != null ? p.gateTravel[gatesPassed] : prev + 1;
        frac = next > prev ? clamp((p.travel - prev) / (next - prev), 0, 1) : 0;
      }
      rows.push({
        kind: 'npc', name: p.name, gates: gatesPassed, totalGates: total,
        finished: done, finishTime: done ? p.finishTime : null,
        progress: gatesPassed + frac * 0.999,
        status: p.mode === 'recover' && p.recover
          ? (p.recover.type === 'frame' ? '⚠ рамка' : '↩ возврат')
          : null,
        pilotIndex: p.index,
      });
    }
  }
  if (player && Number.isFinite(player.progress) && Number.isFinite(player.totalGates)) {
    const total = player.totalGates;
    const raw = clamp(player.progress, 0, total);
    const gatesPassed = Math.min(total, Math.floor(raw));
    let pfrac = raw - gatesPassed;
    /* Целое число ворот без доли (старые вызовы) — прежняя середина отрезка;
       дробный progress (реальная доля дистанции до следующих ворот) честнее. */
    if (!(pfrac > 0)) pfrac = 0.5;
    rows.push({
      kind: 'player', name: 'Вы', gates: gatesPassed, totalGates: total,
      finished: !!player.finished, finishTime: player.finished ? player.finishTime : null,
      progress: gatesPassed + clamp(pfrac, 0, 1) * 0.999,
      status: null, pilotIndex: -1,
    });
  }
  rows.sort((a, b) => {
    if (a.finished !== b.finished) return a.finished ? -1 : 1;
    if (a.finished && b.finished) {
      const d = (a.finishTime - b.finishTime);
      if (Math.abs(d) > 1e-9) return d;
      return a.kind === 'player' ? -1 : 1;
    }
    if (b.gates !== a.gates) return b.gates - a.gates;
    if (b.progress !== a.progress) return b.progress - a.progress;
    return a.kind === 'player' ? -1 : 1;
  });
  rows.forEach((r, i) => {
    r.place = i + 1;
    if (!r.status) r.status = r.finished ? Number(r.finishTime).toFixed(1) + ' с' : r.gates + '/' + r.totalGates;
  });
  return rows;
}

export function npcRacePlayerPlace(rows) {
  const row = Array.isArray(rows) ? rows.find((r) => r.kind === 'player') : null;
  return row ? row.place : null;
}
