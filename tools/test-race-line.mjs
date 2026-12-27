#!/usr/bin/env node
/**
 * Проверки чистой логики идеальной гоночной траектории (public/race-line.js):
 *  - замкнутая линия через кольца, точное прохождение центров ворот;
 *  - трасса с финальной посадочной площадкой (UTT): открытая линия старт→кольца→land;
 *  - запас над рельефом/водой;
 *  - сглаживание не заводит линию в статический коллайдер;
 *  - профиль скорости в пределах эталонного БПЛА.
 *
 *   node tools/test-race-line.mjs
 */
import { buildRaceLine, RACE_LINE_REF } from '../public/race-line.js';

const errors = [];
const ok = (cond, msg) => { if (!cond) errors.push(msg); };
const near = (a, b, eps, msg) => ok(Math.abs(a - b) <= eps, `${msg}: ${a} != ${b}`);

function ringAt(angleDeg, radius, y) {
  const a = angleDeg * Math.PI / 180;
  return {
    type: 'ring',
    pos: [Math.cos(a) * radius, y, Math.sin(a) * radius],
    r: 3,
    faceYaw: Math.atan2(-Math.sin(a), Math.cos(a)),
  };
}

function hasPoint(points, pos, eps = 1e-6) {
  return points.some((p) => Math.hypot(p[0] - pos[0], p[1] - pos[1], p[2] - pos[2]) <= eps);
}

/* 1. Замкнутое кольцо из 8 ворот. */
{
  const gates = [];
  for (let i = 0; i < 8; i++) gates.push(ringAt(i * 45, 30, 5));
  const line = buildRaceLine({ gates });
  ok(!!line, 'кольцо: линия не построена');
  if (line) {
    ok(line.closed === true, 'кольцо: линия должна быть замкнутой');
    ok(line.points.length >= 40, `кольцо: слишком мало точек (${line.points.length})`);
    ok(line.points.every((p) => p.every(Number.isFinite)), 'кольцо: нечисловые координаты');
    for (let i = 0; i < gates.length; i++) {
      ok(hasPoint(line.points, gates[i].pos), `кольцо: нет точки в центре ворот ${i + 1}`);
    }
    near(line.points[0][0], gates[0].pos[0], 1e-6, 'кольцо: старт линии не у первых ворот (x)');
    near(line.points[0][2], gates[0].pos[2], 1e-6, 'кольцо: старт линии не у первых ворот (z)');
    ok(line.length > 150 && line.length < 230, `кольцо: неожиданная длина ${line.length}`);
    ok(line.lapTime > 0 && Number.isFinite(line.lapTime), 'кольцо: нет времени круга');
    ok(line.maxSpeed <= RACE_LINE_REF.vmax + 1e-6, `кольцо: скорость ${line.maxSpeed} выше эталона`);
    ok(line.blocked === 0, `кольцо: точек в препятствиях ${line.blocked}`);
  }
}

/* 2. Трасса UTT: стартовая площадка → 4 кольца → land-площадка. */
{
  const start = { x: 0, y: 0.6, z: 0, yaw: 0 };
  const gates = [
    { type: 'ring', pos: [0, 5, 16], r: 2.9, faceYaw: 0 },
    { type: 'ring', pos: [22, 5, 16], r: 2.9, faceYaw: Math.PI / 2 },
    { type: 'ring', pos: [22, 5, 32], r: 2.9, faceYaw: 0 },
    { type: 'ring', pos: [0, 5, 32], r: 2.9, faceYaw: -Math.PI / 2 },
    { type: 'land', pos: [0, 0.6, 0], r: 3.2, maxSpeed: 2.2 },
  ];
  const line = buildRaceLine({ gates, start });
  ok(!!line, 'UTT: линия не построена');
  if (line) {
    ok(line.closed === false, 'UTT: линия должна быть открытой (старт→land)');
    ok(line.points.length >= 30, `UTT: слишком мало точек (${line.points.length})`);
    near(line.points[0][0], start.x, 1e-6, 'UTT: старт линии (x)');
    near(line.points[0][2], start.z, 1e-6, 'UTT: старт линии (z)');
    const last = line.points[line.points.length - 1];
    near(last[0], 0, 1e-6, 'UTT: финиш линии (x)');
    near(last[2], 0, 1e-6, 'UTT: финиш линии (z)');
    for (let i = 0; i < 4; i++) {
      ok(hasPoint(line.points, gates[i].pos), `UTT: нет точки в центре ворот ${i + 1}`);
    }
    ok(line.lapTime > 0 && Number.isFinite(line.lapTime), 'UTT: нет времени круга');
    ok(line.length > 70 && line.length < 140, `UTT: неожиданная длина ${line.length}`);
  }
}

/* 3. Запас над рельефом: линия не опускается ниже terrain + 1.2. */
{
  const gates = [];
  for (let i = 0; i < 8; i++) gates.push(ringAt(i * 45, 30, 25));
  const terrain = (x, z) => 10 + 8 * Math.sin(x * 0.1) * Math.cos(z * 0.1);
  const line = buildRaceLine({ gates, terrain });
  ok(!!line, 'рельеф: линия не построена');
  if (line) {
    for (const p of line.points) {
      ok(p[1] >= terrain(p[0], p[2]) + RACE_LINE_REF.groundClearance - 1e-6,
        `рельеф: точка ниже безопасной высоты (${p[1].toFixed(2)} < ${(terrain(p[0], p[2]) + 1.2).toFixed(2)})`);
    }
  }
}

/* 4. Сглаживание не должно заводить линию в коллайдер. */
{
  const gates = [];
  for (let i = 0; i < 8; i++) gates.push(ringAt(i * 45, 30, 5));
  const a = 22.5 * Math.PI / 180;
  const solid = {
    pos: [Math.cos(a) * 25.5, 5, Math.sin(a) * 25.5],
    size: [4, 10, 4],
  };
  const line = buildRaceLine({ gates, solids: [solid], solidMargin: 0.7 });
  ok(!!line, 'коллайдер: линия не построена');
  if (line) {
    const hx = solid.size[0] / 2 + 0.7, hy = solid.size[1] / 2 + 0.7, hz = solid.size[2] / 2 + 0.7;
    for (const p of line.points) {
      const inside = Math.abs(p[0] - solid.pos[0]) < hx
        && Math.abs(p[1] - solid.pos[1]) < hy
        && Math.abs(p[2] - solid.pos[2]) < hz;
      ok(!inside, `коллайдер: линия прошла сквозь препятствие в [${p.map((v) => v.toFixed(2)).join(', ')}]`);
    }
    ok(line.points.every((p) => p.every(Number.isFinite)), 'коллайдер: нечисловые координаты');
  }
}

/* 4b. F-12: тонкая стойка между выборками должна ловиться валидатором. */
{
  const gates = [ringAt(0, 100, 20), ringAt(90, 100, 20), ringAt(180, 100, 20), ringAt(270, 100, 20)];
  const base = buildRaceLine({ gates });
  ok(!!base && base.blocked === 0, 'тонкая стойка: базовая линия свободна');
  if (base && base.points.length > 8) {
    const a = base.points[3], b = base.points[4];
    const solid = {
      pos: [(a[0] + b[0]) / 2, a[1], (a[2] + b[2]) / 2],
      size: [0.65, 12, 0.65],
    };
    const line = buildRaceLine({ gates, solids: [solid], solidMargin: 0.7 });
    ok(!!line && line.blocked > 0, 'тонкая стойка: линия должна быть помечена blocked>0');
  }
}

/* 4c. F-13: касательные на «длинный + короткий» сегмент не вылетают за ворота. */
{
  const gates = [
    { type: 'ring', pos: [0, 5, 0], r: 3, faceYaw: 0 },
    { type: 'ring', pos: [0, 5, 200], r: 3, faceYaw: 0 },
    { type: 'ring', pos: [7, 5, 200], r: 3, faceYaw: Math.PI / 2 },
    { type: 'ring', pos: [7, 5, 0], r: 3, faceYaw: Math.PI },
  ];
  const line = buildRaceLine({ gates, maxDeviation: 2.4 });
  ok(!!line, 'касательные: линия не построена');
  if (line) {
    const segDist = (p, a, b) => {
      const dx = b[0] - a[0], dz = b[2] - a[2];
      const l2 = dx * dx + dz * dz || 1;
      const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[2] - a[2]) * dz) / l2));
      return Math.hypot(p[0] - (a[0] + dx * t), p[2] - (a[2] + dz * t));
    };
    for (const p of line.points) {
      let best = Infinity;
      for (let i = 0; i < gates.length; i++) {
        const a = gates[i].pos, b = gates[(i + 1) % gates.length].pos;
        best = Math.min(best, segDist(p, a, b));
      }
      ok(best <= 3.6, `касательные: выброс линии от хорды ${best.toFixed(2)} м в [${p.map((v) => v.toFixed(1)).join(', ')}]`);
    }
  }
}

/* 5. Недостаточно ворот — null. */
{
  ok(buildRaceLine({ gates: [{ type: 'ring', pos: [0, 5, 0], r: 3 }] }) === null, 'мало ворот: ожидался null');
  ok(buildRaceLine({}) === null, 'пустой вызов: ожидался null');
}

if (errors.length) {
  console.error('Ошибки теста идеальной траектории:');
  for (const e of errors) console.error('  - ' + e);
  process.exit(1);
}
console.log('OK: идеальная траектория (замкнутая, UTT, рельеф, коллайдеры, профиль скорости).');
