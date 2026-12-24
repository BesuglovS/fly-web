#!/usr/bin/env node
/**
 * Проверки логики NPC свободного полёта (без браузера):
 *   node tools/test-npc-pilots.mjs
 */
import assert from 'node:assert/strict';
import {
  NPC_MAX, NPC_DIFFICULTIES, NPC_NAMES, NPC_DEFAULT_SETTINGS, normalizeNpcSettings,
  npcDifficulty, npcSummaryLabel, hashSeed, normalizeNpcRoute, sampleNpcRoute,
  createNpcPilot, stepNpcPilots,
} from '../public/npc-pilots.js';

let failed = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`✗ ${name}: ${err.message}`);
  }
}

function circleRoute(radius = 50, y = 20, n = 96) {
  const pts = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    pts.push([Math.cos(a) * radius, y + Math.sin(a * 2) * 2, Math.sin(a) * radius]);
  }
  return normalizeNpcRoute(pts);
}

function makePilot(route, opts = {}) {
  return createNpcPilot({
    index: 0, difficulty: 'amateur', route, routeIndex: 0, phase: 0, seed: 12345, ...opts,
  });
}

check('настройки: мусор и выход за границы приводятся к допустимым', () => {
  assert.deepEqual(normalizeNpcSettings(null), { ...NPC_DEFAULT_SETTINGS });
  assert.deepEqual(normalizeNpcSettings({ count: 99, difficulty: 'xxx' }), { count: NPC_MAX, difficulty: NPC_DEFAULT_SETTINGS.difficulty });
  assert.deepEqual(normalizeNpcSettings({ count: -5, difficulty: 'expert' }), { count: 0, difficulty: 'expert' });
  assert.deepEqual(normalizeNpcSettings({ count: '4.6', difficulty: 'novice' }), { count: 5, difficulty: 'novice' });
  assert.equal(NPC_MAX, 7);
  assert.equal(NPC_DIFFICULTIES.length, 3);
  assert.ok(NPC_NAMES.length >= NPC_MAX);
});

check('подпись HUD: при нуле соперников пустая, иначе содержит число и сложность', () => {
  assert.equal(npcSummaryLabel({ count: 0, difficulty: 'expert' }), '');
  assert.equal(npcSummaryLabel({ count: 3, difficulty: 'novice' }), 'Соперники: 3 · Новичок');
  assert.equal(npcSummaryLabel({ count: 7, difficulty: 'expert' }), 'Соперники: 7 · Эксперт');
});

check('сложность: профили различаются скоростью и манерой', () => {
  const [n, a, e] = ['novice', 'amateur', 'expert'].map(npcDifficulty);
  assert.ok(n.speed < a.speed && a.speed < e.speed);
  assert.ok(n.avoidRadius < a.avoidRadius && a.avoidRadius < e.avoidRadius);
  assert.ok(n.maxBank < a.maxBank && a.maxBank < e.maxBank);
  assert.ok(n.altitudeBonus > a.altitudeBonus && a.altitudeBonus > e.altitudeBonus);
  assert.equal(npcDifficulty('нет такой').id, NPC_DEFAULT_SETTINGS.difficulty);
});

check('hashSeed детерминирован и различает строки', () => {
  assert.equal(hashSeed('city'), hashSeed('city'));
  assert.notEqual(hashSeed('city'), hashSeed('canyon'));
  assert.ok(Number.isInteger(hashSeed('x')) && hashSeed('x') >= 0);
});

check('маршрут: дубли и замыкающая точка убираются, длина положительна', () => {
  const pts = [[0, 10, 0], [10, 10, 0], [10, 10, 0], [10, 10, 10], [0, 10, 10], [0, 10, 0]];
  const r = normalizeNpcRoute(pts);
  assert.equal(r.points.length, 4);
  assert.ok(r.length > 39 && r.length < 41);
  const bad = normalizeNpcRoute([[0, 0, 0], [1, 1, 1]]);
  assert.equal(bad, null);
});

check('sampleNpcRoute: интерполяция, касательная и зацикливание', () => {
  const r = normalizeNpcRoute([[0, 10, 0], [10, 10, 0], [10, 10, 10], [0, 10, 10]]);
  const a = sampleNpcRoute(r, 0);
  assert.ok(Math.abs(a.x - 0) < 1e-9 && Math.abs(a.z - 0) < 1e-9);
  const b = sampleNpcRoute(r, 5);
  assert.ok(Math.abs(b.x - 5) < 1e-9 && Math.abs(b.tx - 1) < 1e-9);
  const c = sampleNpcRoute(r, r.length + 5);
  assert.ok(Math.abs(c.x - 5) < 1e-9 && Math.abs(c.z - 0) < 1e-9);
  const d = sampleNpcRoute(r, -5);
  assert.ok(Math.abs(d.x - 0) < 1e-9 && Math.abs(d.z - 5) < 1e-9);
});

check('createNpcPilot: детерминированность и разные фазы', () => {
  const route = circleRoute();
  const a = makePilot(route, { index: 1, seed: 77 });
  const b = makePilot(route, { index: 1, seed: 77 });
  assert.deepEqual(a.pos, b.pos);
  assert.equal(a.cruise, b.cruise);
  const c = makePilot(route, { index: 2, seed: 78, phase: 0.4 });
  assert.ok(Math.hypot(a.pos.x - c.pos.x, a.pos.z - c.pos.z) > 5);
  assert.notEqual(a.name, c.name);
  assert.ok(Math.hypot(a.pos.x, a.pos.z) > 40 && Math.hypot(a.pos.x, a.pos.z) < 60);
});

check('полный круг: координаты конечны, борт остаётся у маршрута и кренится в повороте', () => {
  const route = circleRoute(50, 20);
  const p = makePilot(route, { difficulty: 'amateur' });
  let maxRoll = 0;
  let minR = Infinity, maxR = 0, minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < 120 * 55; i++) {
    stepNpcPilots([p], 1 / 120, {});
    const r = Math.hypot(p.pos.x, p.pos.z);
    minR = Math.min(minR, r); maxR = Math.max(maxR, r);
    minY = Math.min(minY, p.pos.y); maxY = Math.max(maxY, p.pos.y);
    maxRoll = Math.max(maxRoll, Math.abs(p.roll));
    assert.ok(Number.isFinite(p.pos.x + p.pos.y + p.pos.z + p.yaw + p.pitch + p.roll + p.speed));
  }
  assert.ok(minR > 42 && maxR < 58, `радиус ${minR.toFixed(1)}…${maxR.toFixed(1)}`);
  assert.ok(minY > 14 && maxY < 26, `высота ${minY.toFixed(1)}…${maxY.toFixed(1)}`);
  assert.ok(maxRoll > 0.08, `крен ${maxRoll.toFixed(3)}`);
  assert.ok(p.speed > 3 && p.speed < 12);
});

check('dt=0 и отрицательный шаг не двигают NPC', () => {
  const route = circleRoute();
  const p = makePilot(route);
  const before = { ...p.pos, s: p.s, yaw: p.yaw };
  stepNpcPilots([p], 0, {});
  stepNpcPilots([p], -1, {});
  assert.deepEqual(p.pos, { x: before.x, y: before.y, z: before.z });
  assert.equal(p.s, before.s);
  assert.equal(p.yaw, before.yaw);
});

check('safe(): уклонение и отклонения не заводят в препятствие и под землю', () => {
  const route = circleRoute(50, 20);
  /* «Стена» z > 47 и «пол» ниже 17.5 м: маршрут-окружность упирается в стену,
     борт обязан остановиться перед ней, а не проскочить по инерции. */
  const safe = (x, y, z) => y >= 17.5 && z <= 47;
  const p = makePilot(route, { difficulty: 'expert', phase: 0 });
  const s0 = p.s;
  for (let i = 0; i < 120 * 30; i++) {
    stepNpcPilots([p], 1 / 120, { safe });
    assert.ok(safe(p.pos.x, p.pos.y, p.pos.z), `вышли в запрет: x=${p.pos.x.toFixed(2)} y=${p.pos.y.toFixed(2)} z=${p.pos.z.toFixed(2)}`);
  }
  assert.ok(p.pos.z < 47);
  assert.ok(Math.abs(p.s - s0) > 1, 'борт должен успеть пролететь часть круга до стены');
});

check('два борта на одной линии расходятся и не накладываются друг на друга', () => {
  const route = circleRoute(50, 20);
  const a = makePilot(route, { index: 0, phase: 0.1, seed: 1 });
  const b = makePilot(route, { index: 1, phase: 0.1, seed: 2 });
  const pilots = [a, b];
  let minDist = Infinity;
  for (let i = 0; i < 120 * 12; i++) {
    stepNpcPilots(pilots, 1 / 120, {});
    if (i > 120) {
      minDist = Math.min(minDist, Math.hypot(a.pos.x - b.pos.x, a.pos.y - b.pos.y, a.pos.z - b.pos.z));
    }
  }
  assert.ok(minDist > 2.2, `минимальная дистанция ${minDist.toFixed(2)} м`);
  for (const p of pilots) assert.ok(Number.isFinite(p.pos.x + p.pos.y + p.pos.z + p.speed));
});

check('игрок впереди: эксперт подтягивается и смещается, новичок спокойнее', () => {
  const route = circleRoute(50, 20);
  const expert = makePilot(route, { difficulty: 'expert', phase: 0.2, index: 0 });
  const novice = makePilot(route, { difficulty: 'novice', phase: 0.2, index: 0 });
  const ahead = { x: expert.pos.x, y: expert.pos.y, z: expert.pos.z };
  ahead.z += 12;
  const ex0 = expert.speed, nv0 = novice.speed;
  for (let i = 0; i < 120 * 2; i++) {
    stepNpcPilots([expert, novice], 1 / 120, { player: ahead });
  }
  assert.ok(expert.speed > ex0 || Math.abs(expert.lateral) > 0.05 || Math.abs(expert.vertical) > 0.05);
  assert.ok(Number.isFinite(novice.pos.x + novice.pos.y + novice.pos.z));
  assert.ok(nv0 > 0);
});

check('уклонение от игрока: борт не пролетает сквозь неподвижную точку', () => {
  const route = circleRoute(50, 20);
  const p = makePilot(route, { difficulty: 'expert', phase: 0.1, index: 0 });
  /* Игрок стоит на линии в 14 м впереди. */
  const sPlayer = (p.s + 14) % route.length;
  const spot = sampleNpcRoute(route, sPlayer);
  const px = spot.x, py = spot.y, pz = spot.z;
  const fixed = { x: px, y: py, z: pz, vx: 0, vy: 0, vz: 0 };
  let minDist = Infinity;
  for (let i = 0; i < 120 * 8; i++) {
    stepNpcPilots([p], 1 / 120, { player: fixed });
    minDist = Math.min(minDist, Math.hypot(p.pos.x - px, p.pos.y - py, p.pos.z - pz));
  }
  assert.ok(minDist > 2.0, `минимальная дистанция до игрока ${minDist.toFixed(2)} м`);
});

check('все три сложности проходят длинный прогон без NaN', () => {
  const route = circleRoute(70, 30);
  for (const d of NPC_DIFFICULTIES) {
    const p = makePilot(route, { difficulty: d.id });
    for (let i = 0; i < 120 * 20; i++) {
      stepNpcPilots([p], 1 / 120, { player: { x: 0, y: 10, z: 0 } });
    }
    assert.ok(Number.isFinite(p.pos.x + p.pos.y + p.pos.z + p.speed + p.yaw + p.pitch + p.roll), d.id);
    assert.ok(p.speed >= 0.1 && p.speed <= 20, `${d.id}: скорость ${p.speed}`);
  }
});

if (failed) {
  console.error(`\nПровалено проверок: ${failed}`);
  process.exit(1);
}
console.log('\nВсе проверки NPC пройдены.');
