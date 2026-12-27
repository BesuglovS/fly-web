/**
 * Идеальная гоночная траектория БПЛА — чистые расчёты без three.js/DOM.
 *
 * Линия строится по центрам ворот (эрмитов сплайн с касательными ворот),
 * слегка сглаживается в пределах безопасного коридора (рельеф/коллайдеры/
 * деревья/границы арены) и получает профиль скорости под эталонный БПЛА
 * «Мини» в режиме Angle с запасом по тяге/наклону/вертикальной скорости.
 *
 * Используется и в браузере (public/app.js), и в Node-тестах
 * (tools/test-race-line.mjs).
 */

/* Эталон для нормативов трасс: «Мини», Angle, полный заряд.
   Берём 85–90% от пределов физики, чтобы линия оставалась проходимой
   с запасом на ветер, порывы и ошибку пилота. */
export const RACE_LINE_REF = Object.freeze({
  model: 'mini2',
  mode: 'angle',
  vmax: 10.5,          // 0.875 * model.vmaxH (12 м/с)
  aLat: 4.6,           // м/с²: 0.86 * g·tan(ANGLE_TILT_MAX ≈ 0.5) ≈ 4.6
  aTan: 4.8,           // м/с²: 0.8 * ANGLE_ACC_H (6)
  vyMax: 2.6,          // м/с: 0.87 * ANGLE_VZ_UP/DOWN (3)
  yawRateMax: 1.65,    // рад/с: 0.87 * MAX_YAW_RATE (1.9)
  gateMargin: 0.3,     // доля r, допустимое смещение от центра ворот
  groundClearance: 1.2,// м над рельефом/водой
  solidMargin: 0.7,    // м к габариту коллайдеров (DRONE_R 0.5 + запас)
  treeMargin: 0.7,
});

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const hypot3 = (x, y, z) => Math.sqrt(x * x + y * y + z * z);

function dist3(a, b) {
  return hypot3(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
}

function hermite(p0, p1, t0, t1, u) {
  const u2 = u * u, u3 = u2 * u;
  const h00 = 2 * u3 - 3 * u2 + 1;
  const h10 = u3 - 2 * u2 + u;
  const h01 = -2 * u3 + 3 * u2;
  const h11 = u3 - u2;
  return [
    h00 * p0[0] + h10 * t0[0] + h01 * p1[0] + h11 * t1[0],
    h00 * p0[1] + h10 * t0[1] + h01 * p1[1] + h11 * t1[1],
    h00 * p0[2] + h10 * t0[2] + h01 * p1[2] + h11 * t1[2],
  ];
}

/* Опорные точки линии: ворота-кольца по порядку; для трасс с финальной
   посадочной площадкой (UTT) — старт, кольца и площадка (линия открытая,
   но геометрически замыкается на стартовой площадке). */
function buildAnchors(opts) {
  const gates = Array.isArray(opts.gates) ? opts.gates : [];
  const rings = gates.filter((g) => g && g.type === 'ring' && Array.isArray(g.pos) && g.pos.length === 3);
  if (rings.length < 3) return null;
  const hasLand = gates.some((g) => g && g.type === 'land');
  const out = [];
  if (hasLand) {
    const s = opts.start;
    if (!s || !Number.isFinite(s.x) || !Number.isFinite(s.z)) return null;
    out.push({
      pos: [s.x, Number.isFinite(s.y) ? s.y : 0.6, s.z],
      yaw: Number.isFinite(s.yaw) ? s.yaw : null,
      kind: 'start',
    });
    for (const g of rings) {
      out.push({
        pos: [g.pos[0], g.pos[1], g.pos[2]],
        yaw: Number.isFinite(g.faceYaw) ? g.faceYaw : null,
        r: Number.isFinite(g.r) ? g.r : 3,
        kind: 'ring',
        gate: g,
      });
    }
    const land = gates.find((g) => g && g.type === 'land');
    if (land && Array.isArray(land.pos) && land.pos.length === 3) {
      out.push({
        pos: [land.pos[0], land.pos[1], land.pos[2]],
        yaw: null,
        r: Number.isFinite(land.r) ? land.r : 3,
        kind: 'land',
        gate: land,
      });
    }
    return { anchors: out, closed: false };
  }
  for (const g of rings) {
    out.push({
      pos: [g.pos[0], g.pos[1], g.pos[2]],
      yaw: Number.isFinite(g.faceYaw) ? g.faceYaw : null,
      r: Number.isFinite(g.r) ? g.r : 3,
      kind: 'ring',
      gate: g,
    });
  }
  return { anchors: out, closed: true };
}

/* Касательные эрмитова сплайна: направление ворот (faceYaw) + наклон по
   соседним высотам. Для старта/посадки без faceYaw — по хорде к соседу. */
function assignTangents(anchors, closed) {
  const n = anchors.length;
  for (let i = 0; i < n; i++) {
    const a = anchors[i];
    const prev = closed ? anchors[(i - 1 + n) % n] : (i > 0 ? anchors[i - 1] : null);
    const next = closed ? anchors[(i + 1) % n] : (i < n - 1 ? anchors[i + 1] : null);
    const dPrev = prev ? dist3(prev.pos, a.pos) : 0;
    const dNext = next ? dist3(a.pos, next.pos) : 0;
    let hx = 0, hz = 0;
    if (a.yaw != null) {
      hx = Math.sin(a.yaw);
      hz = Math.cos(a.yaw);
    } else {
      if (prev) {
        const dx = a.pos[0] - prev.pos[0], dz = a.pos[2] - prev.pos[2];
        const l = Math.hypot(dx, dz) || 1;
        hx += dx / l; hz += dz / l;
      }
      if (next) {
        const dx = next.pos[0] - a.pos[0], dz = next.pos[2] - a.pos[2];
        const l = Math.hypot(dx, dz) || 1;
        hx += dx / l; hz += dz / l;
      }
      if (Math.hypot(hx, hz) < 1e-6) {
        if (next) {
          const dx = next.pos[0] - a.pos[0], dz = next.pos[2] - a.pos[2];
          const l = Math.hypot(dx, dz) || 1;
          hx = dx / l; hz = dz / l;
        } else if (prev) {
          const dx = a.pos[0] - prev.pos[0], dz = a.pos[2] - prev.pos[2];
          const l = Math.hypot(dx, dz) || 1;
          hx = dx / l; hz = dz / l;
        } else {
          hx = 0; hz = 1;
        }
      }
    }
    const hl = Math.hypot(hx, hz) || 1;
    hx /= hl; hz /= hl;
    let slope = 0;
    if (prev && next) {
      slope = (next.pos[1] - prev.pos[1]) / Math.max(1e-3, dPrev + dNext);
    } else if (next) {
      slope = (next.pos[1] - a.pos[1]) / Math.max(1e-3, dNext);
    } else if (prev) {
      slope = (a.pos[1] - prev.pos[1]) / Math.max(1e-3, dPrev);
    }
    slope = clamp(slope, -1.2, 1.2);
    /* Касательная не длиннее половины КОРОТКОГО соседнего сегмента:
       иначе на паре «длинный + короткий» эрмитова дуга вылетает за ворота. */
    const baseLen = (prev && next) ? Math.min(dPrev, dNext) : (dNext || dPrev || 1);
    const scale = 0.5 * baseLen;
    a.tan = [hx * scale, slope * scale, hz * scale];
  }
}

function prepareSolids(solids, margin) {
  if (!Array.isArray(solids) || !solids.length) return null;
  const out = [];
  for (const o of solids) {
    if (!o || !Array.isArray(o.pos) || !Array.isArray(o.size)) continue;
    const [w, h, d] = o.size;
    if (!(w > 0 && h > 0 && d > 0)) continue;
    const yaw = o.yaw || 0;
    out.push({
      cx: o.pos[0], cy: o.pos[1], cz: o.pos[2],
      hx: w / 2 + margin, hy: h / 2 + margin, hz: d / 2 + margin,
      cos: Math.cos(yaw), sin: Math.sin(yaw),
    });
  }
  return out.length ? out : null;
}

function makeValidator(opts) {
  const terrain = typeof opts.terrain === 'function' ? opts.terrain : null;
  const groundClearance = Number.isFinite(opts.groundClearance) ? opts.groundClearance : RACE_LINE_REF.groundClearance;
  const bounds = opts.bounds || null;
  const solids = prepareSolids(opts.solids, Number.isFinite(opts.solidMargin) ? opts.solidMargin : RACE_LINE_REF.solidMargin);
  const trees = Array.isArray(opts.trees) && opts.trees.length ? opts.trees : null;
  const treeMargin = Number.isFinite(opts.treeMargin) ? opts.treeMargin : RACE_LINE_REF.treeMargin;
  const minAlt = Number.isFinite(opts.minAlt) ? opts.minAlt : null;
  return function blocked(p) {
    const x = p[0], y = p[1], z = p[2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return true;
    if (terrain && y < terrain(x, z) + groundClearance) return true;
    if (minAlt != null && y < minAlt) return true;
    if (bounds && (x < bounds.minX || x > bounds.maxX || z < bounds.minZ || z > bounds.maxZ)) return true;
    if (solids) {
      for (let i = 0; i < solids.length; i++) {
        const s = solids[i];
        const dx = x - s.cx, dy = y - s.cy, dz = z - s.cz;
        if (Math.abs(dy) >= s.hy) continue;
        const lx = dx * s.cos - dz * s.sin;
        const lz = dx * s.sin + dz * s.cos;
        if (Math.abs(lx) < s.hx && Math.abs(lz) < s.hz) return true;
      }
    }
    if (trees) {
      for (let i = 0; i < trees.length; i++) {
        const t = trees[i];
        if (y < t.y0 - 0.5 || y > t.y1 + 0.5) continue;
        const dx = x - t.x, dz = z - t.z;
        const reach = t.r + treeMargin;
        if (dx * dx + dz * dz < reach * reach) return true;
      }
    }
    return false;
  };
}

function sampleBase(anchors, closed, terrain, groundClearance) {
  const n = anchors.length;
  const segCount = closed ? n : n - 1;
  const points = [];
  const anchorIdx = [];
  const stepLen = 3.5;
  for (let s = 0; s < segCount; s++) {
    const a = anchors[s];
    const b = anchors[(s + 1) % n];
    const L = dist3(a.pos, b.pos);
    const steps = clamp(Math.ceil(L / stepLen), 2, 16);
    const lastClosed = closed && s === segCount - 1;
    if (s === 0) {
      anchorIdx[0] = 0;
      points.push(a.pos.slice());
    }
    const lastK = lastClosed ? steps - 1 : steps;
    for (let k = 1; k <= lastK; k++) {
      const u = k / steps;
      const p = hermite(a.pos, b.pos, a.tan, b.tan, u);
      const isAnchor = k === steps;
      if (!isAnchor && terrain) {
        const minY = terrain(p[0], p[2]) + groundClearance;
        if (p[1] < minY) p[1] = minY;
      }
      points.push(p);
    }
    if (!lastClosed && s + 1 < n) anchorIdx[s + 1] = points.length - 1;
  }
  return { points, anchorIdx };
}

function smoothPoints(points, anchorIdx, closed, blocked, opts) {
  const n = points.length;
  const anchors = new Set(anchorIdx.filter((i) => i != null));
  const base = points.map((p) => p.slice());
  const maxDev = Number.isFinite(opts.maxDeviation) ? opts.maxDeviation : 2.4;
  const passes = Number.isFinite(opts.passes) ? Math.max(0, opts.passes | 0) : 5;
  const k = 0.16;
  for (let pass = 0; pass < passes; pass++) {
    for (let i = 0; i < n; i++) {
      if (anchors.has(i)) continue;
      if (!closed && (i === 0 || i === n - 1)) continue;
      const p = points[i];
      const prev = points[(i - 1 + n) % n];
      const next = points[(i + 1) % n];
      const cand = [
        p[0] + ((prev[0] + next[0]) * 0.5 - p[0]) * k,
        p[1] + ((prev[1] + next[1]) * 0.5 - p[1]) * k,
        p[2] + ((prev[2] + next[2]) * 0.5 - p[2]) * k,
      ];
      const b = base[i];
      const dx = cand[0] - b[0], dy = cand[1] - b[1], dz = cand[2] - b[2];
      if (dx * dx + dy * dy + dz * dz > maxDev * maxDev) continue;
      if (blocked(cand)) continue;
      points[i] = cand;
    }
  }
}

/* Проверка отрезка, а не только вершин: тонкая стойка (0.65 м) не должна
   проскакивать между двумя выборками линии. */
function segmentBlocked(blocked, a, b, step) {
  const d = dist3(a, b);
  if (!(d > 1e-9)) return false;
  const n = Math.max(1, Math.ceil(d / step));
  for (let k = 1; k < n; k++) {
    const u = k / n;
    const p = [
      a[0] + (b[0] - a[0]) * u,
      a[1] + (b[1] - a[1]) * u,
      a[2] + (b[2] - a[2]) * u,
    ];
    if (blocked(p)) return true;
  }
  return false;
}

function computeProfile(points, closed, ref) {
  const n = points.length;
  if (n < 2) return { length: 0, lapTime: 0, maxSpeed: 0 };
  const segCount = closed ? n : n - 1;
  const ds = new Array(segCount);
  const speed = new Array(n);
  for (let i = 0; i < n; i++) speed[i] = ref.vmax;
  for (let i = 0; i < segCount; i++) {
    const a = points[i], b = points[(i + 1) % n];
    ds[i] = dist3(a, b);
  }
  /* Кривизна и ограничения в вершинах. */
  for (let i = 0; i < n; i++) {
    if (!closed && (i === 0 || i === n - 1)) continue;
    const p = points[i];
    const a = points[(i - 1 + n) % n];
    const b = points[(i + 1) % n];
    const ax = p[0] - a[0], ay = p[1] - a[1], az = p[2] - a[2];
    const bx = b[0] - p[0], by = b[1] - p[1], bz = b[2] - p[2];
    const la = hypot3(ax, ay, az), lb = hypot3(bx, by, bz);
    if (la < 1e-5 || lb < 1e-5) continue;
    const dot = clamp((ax * bx + ay * by + az * bz) / (la * lb), -1, 1);
    const angle = Math.acos(dot);
    const chord = 0.5 * (la + lb);
    const kappa = angle / Math.max(1e-3, chord);
    const hax = ax, haz = az, hbx = bx, hbz = bz;
    const hla = Math.hypot(hax, haz), hlb = Math.hypot(hbx, hbz);
    let kappaH = 0;
    if (hla > 1e-5 && hlb > 1e-5) {
      const hdot = clamp((hax * hbx + haz * hbz) / (hla * hlb), -1, 1);
      kappaH = Math.acos(hdot) / Math.max(1e-3, 0.5 * (hla + hlb));
    }
    let v = ref.vmax;
    if (kappa > 1e-5) v = Math.min(v, Math.sqrt(ref.aLat / kappa));
    if (kappaH > 1e-5) v = Math.min(v, ref.yawRateMax / kappaH);
    const slope = Math.abs(by) / Math.max(1e-3, Math.hypot(bx, bz));
    if (slope > 1e-5) v = Math.min(v, ref.vyMax / slope);
    speed[i] = Math.max(0.5, v);
  }
  /* Продольное ускорение/торможение: два прохода. */
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < segCount; i++) {
      const j = (i + 1) % n;
      const lim = Math.sqrt(speed[i] * speed[i] + 2 * ref.aTan * ds[i]);
      if (speed[j] > lim) speed[j] = lim;
    }
    for (let i = segCount - 1; i >= 0; i--) {
      const j = (i + 1) % n;
      const lim = Math.sqrt(speed[j] * speed[j] + 2 * ref.aTan * ds[i]);
      if (speed[i] > lim) speed[i] = lim;
    }
  }
  let length = 0, lapTime = 0, maxSpeed = 0;
  for (let i = 0; i < segCount; i++) {
    const j = (i + 1) % n;
    const v = Math.max(0.5, 0.5 * (speed[i] + speed[j]));
    length += ds[i];
    lapTime += ds[i] / v;
    if (speed[i] > maxSpeed) maxSpeed = speed[i];
  }
  return { length, lapTime, maxSpeed };
}

/**
 * Строит идеальную траекторию.
 * @param {object} opts
 * @param {Array} opts.gates — ворота уровня в порядке прохождения
 * @param {{x:number,y:number,z:number,yaw?:number}} [opts.start] — старт (для трасс с land)
 * @param {(x:number,z:number)=>number} [opts.terrain] — высота рельефа/воды
 * @param {Array} [opts.solids] — AABB/OBB коллайдеры {pos,size,yaw}
 * @param {Array} [opts.trees] — деревья {x,z,y0,y1,r}
 * @param {{minX:number,maxX:number,minZ:number,maxZ:number}} [opts.bounds]
 * @returns {{points:number[][],closed:boolean,length:number,lapTime:number,maxSpeed:number,ref:object}|null}
 */
export function buildRaceLine(opts) {
  opts = opts || {};
  const built = buildAnchors(opts);
  if (!built) return null;
  const { anchors, closed } = built;
  assignTangents(anchors, closed);
  const terrain = typeof opts.terrain === 'function' ? opts.terrain : null;
  const groundClearance = Number.isFinite(opts.groundClearance) ? opts.groundClearance : RACE_LINE_REF.groundClearance;
  const sampled = sampleBase(anchors, closed, terrain, groundClearance);
  const blocked = makeValidator(opts);
  smoothPoints(sampled.points, sampled.anchorIdx, closed, blocked, opts);
  const points = sampled.points;
  const segCount = closed ? points.length : points.length - 1;
  const checkStep = Math.max(0.2, Math.min(0.4, Number.isFinite(opts.checkStep) ? opts.checkStep : 0.35));
  let blockedCount = 0;
  for (const p of points) if (blocked(p)) blockedCount++;
  for (let i = 0; i < segCount; i++) {
    const a = points[i], b = points[(i + 1) % points.length];
    if (segmentBlocked(blocked, a, b, checkStep)) blockedCount++;
  }
  const profile = computeProfile(points, closed, RACE_LINE_REF);
  return {
    points: sampled.points,
    closed,
    anchors: sampled.anchorIdx,
    length: profile.length,
    lapTime: profile.lapTime,
    maxSpeed: profile.maxSpeed,
    blocked: blockedCount,
    ref: RACE_LINE_REF,
  };
}
