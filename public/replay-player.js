/**
 * Чистая логика проигрывателя 3D-повтора заезда: выборка позы борта по
 * времени, интерполяция позиции и кватерниона. Не зависит от DOM/three.js,
 * поэтому проверяется в tools/test-client-logic.mjs.
 *
 * Формат выборки: [t, x, y, z, qx, qy, qz, qw, vx?,vy?,vz?,ct?, lx?,ly?,rx?,ry?];
 * t — миллисекунды от старта; стики (индексы 12..15) — положение обоих стиков
 * пилота −1…1 (левый X/Y, правый X/Y), в старых записях отсутствуют.
 */

export function normalizeQuat(qx, qy, qz, qw) {
  let x = Number(qx) || 0;
  let y = Number(qy) || 0;
  let z = Number(qz) || 0;
  let w = Number(qw) || 0;
  const len = Math.hypot(x, y, z, w);
  if (!(len > 1e-6)) return [0, 0, 0, 1];
  x /= len; y /= len; z /= len; w /= len;
  return [x, y, z, w];
}

/** Сферическая интерполяция единичных кватернионов (кратчайшая дуга). */
export function slerpQuat(a, b, k) {
  const t = Math.max(0, Math.min(1, Number(k) || 0));
  let ax = Number(a[0]) || 0, ay = Number(a[1]) || 0;
  let az = Number(a[2]) || 0, aw = Number(a[3]) || 1;
  let bx = Number(b[0]) || 0, by = Number(b[1]) || 0;
  let bz = Number(b[2]) || 0, bw = Number(b[3]) || 1;
  const la = Math.hypot(ax, ay, az, aw);
  const lb = Math.hypot(bx, by, bz, bw);
  if (la > 1e-6) { ax /= la; ay /= la; az /= la; aw /= la; } else { ax = 0; ay = 0; az = 0; aw = 1; }
  if (lb > 1e-6) { bx /= lb; by /= lb; bz /= lb; bw /= lb; } else { bx = 0; by = 0; bz = 0; bw = 1; }
  let dot = ax * bx + ay * by + az * bz + aw * bw;
  if (dot < 0) {
    bx = -bx; by = -by; bz = -bz; bw = -bw;
    dot = -dot;
  }
  if (dot > 0.9995) {
    const x = ax + (bx - ax) * t, y = ay + (by - ay) * t;
    const z = az + (bz - az) * t, w = aw + (bw - aw) * t;
    const out = normalizeQuat(x, y, z, w);
    return { x: out[0], y: out[1], z: out[2], w: out[3] };
  }
  const clamped = Math.max(-1, Math.min(1, dot));
  const theta0 = Math.acos(clamped);
  const sin0 = Math.sin(theta0);
  const s0 = Math.sin((1 - t) * theta0) / sin0;
  const s1 = Math.sin(t * theta0) / sin0;
  const out = normalizeQuat(
    ax * s0 + bx * s1, ay * s0 + by * s1, az * s0 + bz * s1, aw * s0 + bw * s1
  );
  return { x: out[0], y: out[1], z: out[2], w: out[3] };
}

function validSample(s) {
  return Array.isArray(s) && s.length >= 8 && Number.isFinite(Number(s[0]));
}

function samplePose(s) {
  const q = normalizeQuat(s[4], s[5], s[6], s[7]);
  return {
    x: Number(s[1]) || 0, y: Number(s[2]) || 0, z: Number(s[3]) || 0,
    qx: q[0], qy: q[1], qz: q[2], qw: q[3],
  };
}

/**
 * Поза пилота в момент timeMs. До первой выборки и в длинном разрыве связи
 * возвращает null (борт ещё не появился / временно пропал), после последней —
 * последнюю известную позу. Между соседними выборками — линейная позиция и
 * slerp кватерниона.
 */
export function sampleAt(samples, timeMs, gapMs) {
  if (!Array.isArray(samples) || !samples.length) return null;
  const t = Number(timeMs);
  if (!Number.isFinite(t)) return null;
  const gap = Number.isFinite(Number(gapMs)) && Number(gapMs) > 0 ? Number(gapMs) : 2500;

  const first = samples[0];
  if (!validSample(first)) return null;
  if (t < Number(first[0])) return null;
  if (t === Number(first[0])) return samplePose(first);

  const last = samples[samples.length - 1];
  if (!validSample(last)) return null;
  if (t >= Number(last[0])) return samplePose(last);

  /* Двоичный поиск правой границы: samples[lo].t <= t < samples[hi].t. */
  let lo = 0, hi = samples.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (Number(samples[mid][0]) <= t) lo = mid; else hi = mid;
  }
  const a = samples[lo], b = samples[hi];
  if (!validSample(a) || !validSample(b)) return null;
  const ta = Number(a[0]), tb = Number(b[0]);
  if (tb - ta > gap) return null;
  const k = tb > ta ? (t - ta) / (tb - ta) : 0;
  const q = slerpQuat([a[4], a[5], a[6], a[7]], [b[4], b[5], b[6], b[7]], k);
  return {
    x: (Number(a[1]) || 0) + ((Number(b[1]) || 0) - (Number(a[1]) || 0)) * k,
    y: (Number(a[2]) || 0) + ((Number(b[2]) || 0) - (Number(a[2]) || 0)) * k,
    z: (Number(a[3]) || 0) + ((Number(b[3]) || 0) - (Number(a[3]) || 0)) * k,
    qx: q.x, qy: q.y, qz: q.z, qw: q.w,
  };
}

/** Длительность повтора в мс: из метаданных, но не меньше последней выборки. */
export function replayDuration(data) {
  let maxT = 0;
  const pilots = data && Array.isArray(data.pilots) ? data.pilots : [];
  for (const p of pilots) {
    const samples = p && Array.isArray(p.samples) ? p.samples : [];
    if (samples.length) {
      const last = samples[samples.length - 1];
      if (validSample(last)) maxT = Math.max(maxT, Number(last[0]));
    }
  }
  const declared = Number(data && data.durationMs) || 0;
  return Math.max(0, Math.round(Math.max(declared, maxT)));
}

/** Есть ли в записи таймлайн race-состояния для режиссёрского вида (v2). */
export function replayHasTimeline(dataOrPilots) {
  const pilots = Array.isArray(dataOrPilots)
    ? dataOrPilots
    : (dataOrPilots && Array.isArray(dataOrPilots.pilots) ? dataOrPilots.pilots : []);
  return pilots.some((p) => p && Array.isArray(p.timeline) && p.timeline.some((r) =>
    Array.isArray(r) && r.length >= 4 && Number.isFinite(Number(r[0]))));
}

function validTimelineRecord(r) {
  return Array.isArray(r) && r.length >= 4 && Number.isFinite(Number(r[0]));
}

/** Последняя запись таймлайна пилота с t <= timeMs (или null). */
export function timelineStateAt(timeline, timeMs) {
  if (!Array.isArray(timeline) || !timeline.length) return null;
  const t = Number(timeMs);
  if (!Number.isFinite(t)) return null;
  let lo = 0, hi = timeline.length - 1, best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const rec = timeline[mid];
    if (!validTimelineRecord(rec)) break;
    if (Number(rec[0]) <= t) { best = mid; lo = mid + 1; } else { hi = mid - 1; }
  }
  if (best < 0) return null;
  const rec = timeline[best];
  const flags = Number(rec[3]) || 0;
  const finRaw = rec.length > 4 && rec[4] != null ? Number(rec[4]) : null;
  return {
    t: Number(rec[0]),
    prog: Number(rec[1]) || 0,
    timeMs: Number(rec[2]) || 0,
    flags,
    done: !!(flags & 1),
    failed: !!(flags & 2),
    finMs: finRaw != null && Number.isFinite(finRaw) ? finRaw : null,
  };
}

function timelineCountAt(timeline, timeMs) {
  if (!Array.isArray(timeline) || !timeline.length) return 0;
  const t = Number(timeMs);
  if (!Number.isFinite(t)) return 0;
  let lo = 0, hi = timeline.length - 1, count = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const rec = timeline[mid];
    if (!validTimelineRecord(rec)) break;
    if (Number(rec[0]) <= t) { count = mid + 1; lo = mid + 1; } else { hi = mid - 1; }
  }
  return count;
}

/** Детерминированная «ревизия» race-данных на момент повтора (для studioStep). */
export function timelineRevision(pilots, timeMs) {
  const list = Array.isArray(pilots) ? pilots : [];
  let sum = 0;
  for (const p of list) {
    if (p && Array.isArray(p.timeline)) sum += timelineCountAt(p.timeline, timeMs);
  }
  return sum;
}

/* Шаг «пакетов» в режиссёрском повторе (мс): в live dataRev растёт с каждым
   race-пакетом, а в повторе одного timeline мало — между сменами прогресса
   ревизия должна меняться по времени, иначе подтверждение обгонов
   (pendingMoves в studioStep) ждёт следующей записи таймлайна. */
export const REPLAY_DATA_REV_MS = 250;
export function replayDataRev(pilots, timeMs, atEnd) {
  const t = Number(timeMs);
  const bucket = Number.isFinite(t) ? Math.floor(Math.max(0, t) / REPLAY_DATA_REV_MS) : 0;
  return timelineRevision(pilots, t) + bucket + (atEnd ? 1 : 0);
}

/**
 * Времена ворот, уже пройденные к моменту timeMs (срез по времени, без
 * «утечки будущего» из полного gt). Бинарный поиск по неубывающему массиву.
 */
export function gateTimesAt(gt, timeMs) {
  if (!Array.isArray(gt) || !gt.length) return null;
  const t = Number(timeMs);
  if (!Number.isFinite(t)) return null;
  let lo = 0, hi = gt.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (Number(gt[mid]) <= t) lo = mid + 1; else hi = mid;
  }
  return lo ? gt.slice(0, lo) : null;
}

function tailSampleAt(samples, timeMs, gapMs) {
  if (!Array.isArray(samples) || !samples.length) return null;
  const t = Number(timeMs);
  if (!Number.isFinite(t)) return null;
  const gap = Number.isFinite(Number(gapMs)) && Number(gapMs) > 0 ? Number(gapMs) : 2500;
  const first = samples[0];
  if (!validSample(first) || t < Number(first[0])) return null;
  const last = samples[samples.length - 1];
  if (!validSample(last)) return null;
  if (t >= Number(last[0])) return last;
  let lo = 0, hi = samples.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (Number(samples[mid][0]) <= t) lo = mid; else hi = mid;
  }
  const a = samples[lo], b = samples[hi];
  if (!validSample(a) || !validSample(b)) return null;
  if (Number(b[0]) - Number(a[0]) > gap) return null;
  return a;
}

/**
 * Метаданные program-clock из хвоста кольца задержки (индексы 8..10:
 * prog, flags, время заезда мс). Дискретное состояние берём по левому сэмплу.
 */
export function sampleMetaAt(samples, timeMs, gapMs) {
  const s = tailSampleAt(samples, timeMs, gapMs);
  if (!s) return null;
  if (s.length < 11) return { prog: 0, flags: 0, done: false, failed: false, timeMs: 0 };
  const prog = Number(s[8]) || 0;
  const flags = Number(s[9]) || 0;
  const raceMs = Number(s[10]) || 0;
  return {
    prog,
    flags,
    done: !!(flags & 1),
    failed: !!(flags & 2),
    timeMs: Math.max(0, raceMs),
  };
}

/**
 * Положение обоих стиков пилота (lx, ly, rx, ry) из хвоста выборки.
 * baseIndex задаёт начало четырёх чисел: 12 — сэмплы записи повтора
 * (индексы 12..15), 11 — кольцо задержки эфира (индексы 11..14).
 * Если в выборке стиков нет (старые записи), возвращает null — UI может
 * отличить отсутствие данных от нейтрального положения.
 */
export function sampleSticksAt(samples, timeMs, gapMs, baseIndex) {
  const base = Number.isFinite(Number(baseIndex)) ? Math.max(0, Math.floor(Number(baseIndex))) : 12;
  const s = tailSampleAt(samples, timeMs, gapMs);
  if (!s || s.length < base + 4) return null;
  const stick = (idx) => {
    const n = Number(s[idx]);
    return Number.isFinite(n) ? Math.max(-1, Math.min(1, n)) : 0;
  };
  return {
    lx: stick(base),
    ly: stick(base + 1),
    rx: stick(base + 2),
    ry: stick(base + 3),
  };
}

/**
 * Хвост сэмпла повтора v2 (индексы 8..11: vx, vy, vz, ct) — для FPV-наклона
 * камеры и точной скорости; стики (индексы 12..15: lx, ly, rx, ry) — в записях
 * новых версий. Старые 8-элементные сэмплы возвращают null, отсутствующие
 * стики — нули (нейтраль).
 */
export function sampleExtrasAt(samples, timeMs, gapMs) {
  const s = tailSampleAt(samples, timeMs, gapMs);
  if (!s || s.length < 9) return null;
  const vx = Number(s[8]), vy = Number(s[9]), vz = Number(s[10]);
  const ct = s.length >= 12 ? Number(s[11]) : 0;
  const sticks = sampleSticksAt(samples, timeMs, gapMs, 12) || { lx: 0, ly: 0, rx: 0, ry: 0 };
  return {
    vx: Number.isFinite(vx) ? vx : 0,
    vy: Number.isFinite(vy) ? vy : 0,
    vz: Number.isFinite(vz) ? vz : 0,
    ct: Number.isFinite(ct) ? Math.max(-0.8, Math.min(1.1, ct)) : 0,
    lx: sticks.lx,
    ly: sticks.ly,
    rx: sticks.rx,
    ry: sticks.ry,
  };
}
