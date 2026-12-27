#!/usr/bin/env node
/**
 * Проверки логики NPC одиночных гонок (без браузера):
 *   node tools/test-npc-race.mjs
 */
import assert from 'node:assert/strict';
import {
  buildNpcRaceRoute, gatePositionsOnRoute, npcRaceGateRouteValid,
  gateCrossingOutcome, gateApproachOutcome,
  createNpcRacePilot, planNpcRaceMistakes, raceMistakeBudgetFor, stepNpcRacePilots,
  buildNpcRaceStandings, npcRacePlayerPlace, RACE_GATE_PASS_MARGIN, RACE_GATE_FRAME_MARGIN,
} from '../public/npc-race.js';
import { hashSeed, sampleNpcRoute } from '../public/npc-pilots.js';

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

function circleTrack(n = 8, radius = 40, y = 12) {
  const pts = [];
  const total = 160;
  for (let i = 0; i < total; i++) {
    const a = (i / total) * Math.PI * 2;
    pts.push([Math.cos(a) * radius, y, Math.sin(a) * radius]);
  }
  const route = buildNpcRaceRoute(pts, { closed: true });
  const gates = [];
  for (let k = 0; k < n; k++) {
    const a = (k / n) * Math.PI * 2;
    gates.push({
      type: 'ring', r: 3, faceYaw: -a,
      pos: [Math.cos(a) * radius, y, Math.sin(a) * radius],
    });
  }
  const gateDists = gatePositionsOnRoute(route, gates);
  return { route, gates, gateDists, closed: true };
}

function openTrack() {
  const pts = [];
  for (let z = 0; z <= 60; z += 2) pts.push([0, 10, z]);
  const route = buildNpcRaceRoute(pts, { closed: false });
  const gates = [
    { type: 'ring', r: 3, faceYaw: 0, pos: [0, 10, 20] },
    { type: 'ring', r: 3, faceYaw: 0, pos: [0, 10, 40] },
    { type: 'land', r: 3, pos: [0, 10, 60] },
  ];
  const gateDists = gatePositionsOnRoute(route, gates);
  return { route, gates, gateDists, closed: false };
}

function makePilot(track, opts = {}) {
  return createNpcRacePilot({
    index: 0, difficulty: 'amateur', route: track.route, closed: track.closed,
    gates: track.gates, gateDists: track.gateDists, gridBack: 2.2, gridLane: -1.1,
    seed: 42, ...opts,
  });
}

function run(pilots, seconds, ctx = {}) {
  const events = [];
  let elapsed = 0;
  const dt = 1 / 120;
  for (let i = 0; i < Math.round(seconds * 120); i++) {
    elapsed += dt;
    const evs = stepNpcRacePilots(pilots, dt, { elapsed, onEvent: (e) => events.push(e), ...ctx });
    if (ctx.stopWhen && ctx.stopWhen(events)) break;
  }
  return events;
}

check('маршрут гонки: замкнутый и открытый (UTT), позиции ворот по порядку', () => {
  const c = circleTrack();
  assert.equal(c.route.closed, true);
  assert.equal(c.gateDists.length, 8);
  for (let i = 1; i < c.gateDists.length; i++) {
    assert.ok(c.gateDists[i] > c.gateDists[i - 1], `ворота ${i} не по порядку`);
  }
  assert.ok(c.gateDists[0] < 5);
  const o = openTrack();
  assert.equal(o.route.closed, false);
  assert.ok(Math.abs(o.gateDists[0] - 20) < 1, `открытые ворота 0: ${o.gateDists[0]}`);
  assert.ok(Math.abs(o.gateDists[1] - 40) < 1);
  assert.ok(Math.abs(o.gateDists[2] - 60) < 1);
});

check('исход ворот: чистый проход, рамка, промах и обратное пересечение', () => {
  const gate = { type: 'ring', r: 3, faceYaw: 0, pos: [0, 10, 0] };
  const cross = (x, y, dir = 1) => gateCrossingOutcome(gate,
    { x, y, z: -1 * dir + 0 }, { x, y, z: 1 * dir + 0 });
  assert.equal(cross(0, 10).outcome, 'pass');
  assert.equal(cross(3 - RACE_GATE_PASS_MARGIN - 0.01, 10).outcome, 'pass');
  assert.equal(cross(3 - RACE_GATE_PASS_MARGIN + 0.01, 10).outcome, 'frame');
  assert.equal(cross(3 + RACE_GATE_FRAME_MARGIN - 0.01, 10).outcome, 'frame');
  assert.equal(cross(3 + RACE_GATE_FRAME_MARGIN + 0.01, 10).outcome, 'miss');
  assert.equal(cross(0, 10 + 3.2).outcome, 'frame');
  assert.equal(cross(0, 10 - 4.2).outcome, 'miss');
  assert.equal(cross(0, 10, -1), null);
  assert.equal(gateCrossingOutcome({ type: 'land', pos: [0, 0, 0] },
    { x: 0, y: 1, z: -1 }, { x: 0, y: 1, z: 1 }), null);
});

check('ворота на линии: исход по продольной отметке, включая косые ворота и возврат', () => {
  const gate = { type: 'ring', r: 3, faceYaw: 0, pos: [0, 10, 0] };
  const at = (x) => gateApproachOutcome(gate, { x, y: 10, z: -1 }, { x, y: 10, z: 1 }, 8.5, 9.5, 9);
  assert.equal(at(0).outcome, 'pass');
  assert.equal(at(1.3).outcome, 'pass');
  assert.equal(at(3.2).outcome, 'frame');
  assert.equal(at(3.66).outcome, 'miss');
  /* Ворота уже позади (возврат назад) или ещё не достигнуты — исхода нет. */
  assert.equal(gateApproachOutcome(gate, { x: 0, y: 10, z: 1 }, { x: 0, y: 10, z: -1 }, 9.5, 8.5, 9), null);
  assert.equal(gateApproachOutcome(gate, { x: 0, y: 10, z: -1 }, { x: 0, y: 10, z: 1 }, 7.5, 8.5, 9), null);
  /* Старт и посадка UTT совпадают по координатам: последние ворота не
     должны «схлопываться» в начало маршрута. */
  const r = buildNpcRaceRoute([[0, 10, 0], [0, 10, 10], [0, 10, 20], [0, 10, 10], [0, 10, 0]], { closed: false });
  const d = gatePositionsOnRoute(r, [
    { type: 'ring', pos: [0, 10, 5] },
    { type: 'land', pos: [0, 10, 0] },
  ]);
  assert.ok(Math.abs(d[0] - 5) < 0.8 && Math.abs(d[1] - 40) < 0.8, `дистанции ${d}`);
});

check('F-08: инварианты маршрута ворот (монотонность и близость к центрам)', () => {
  const c = circleTrack();
  assert.equal(npcRaceGateRouteValid(c.route, c.gates, c.gateDists), true);
  const o = openTrack();
  assert.equal(npcRaceGateRouteValid(o.route, o.gates, o.gateDists), true);
  /* Немонотонные/схлопнутые отметки — невалидны (fail-safe отключит NPC). */
  assert.equal(npcRaceGateRouteValid(c.route, c.gates, c.gateDists.map((d, i) => i === 2 ? c.gateDists[1] : d)), false);
  const wrong = c.gates.slice();
  wrong[1] = { ...wrong[1], pos: [wrong[1].pos[0] + 40, wrong[1].pos[1], wrong[1].pos[2]] };
  assert.equal(npcRaceGateRouteValid(c.route, wrong, c.gateDists), false);
});

check('F-10: игрок впереди NPC по реальной доле дистанции', () => {
  const t = circleTrack();
  const a = makePilot(t, { index: 0, difficulty: 'expert' });
  a.gateIndex = 2; a.mode = 'race'; a.gateTravel = [5, 15, 25, 35];
  a.travel = 23.99; /* progress NPC = 2 + (23.99-15)/(25-15)*0.999 ≈ 2.898 */
  let rows = buildNpcRaceStandings([a], { progress: 2.95, totalGates: 8, finished: false });
  assert.equal(npcRacePlayerPlace(rows), 1);
  /* Старое поведение (2.5 за воротами) ставило бы NPC выше. */
  rows = buildNpcRaceStandings([a], { progress: 2, totalGates: 8, finished: false });
  assert.equal(npcRacePlayerPlace(rows), 2);
});

check('стартовая решётка: скорость 0, борт стоит позади/сбоку, детерминирован', () => {
  const t = circleTrack();
  const a = makePilot(t, { seed: 7 });
  const b = makePilot(t, { seed: 7 });
  assert.deepEqual(a.pos, b.pos);
  assert.equal(a.speed, 0);
  assert.equal(a.mode, 'race');
  assert.equal(a.gateIndex, 0);
  assert.ok(Math.abs(a.lateral - (-1.1)) < 1e-9);
  assert.ok(a.travel === 0);
  /* Старт позади линии: дуга до ворот 0 длиннее, чем расстояние от линии. */
  assert.ok(Math.abs(a.gateTravel[0] - (t.gateDists[0] + 2.2)) < 1e-9);
});

check('план ошибок: бюджет по сложности, первые ворота и площадка не ошибочны', () => {
  assert.equal(raceMistakeBudgetFor('novice', 0.1), 0);
  assert.equal(raceMistakeBudgetFor('novice', 0.5), 1);
  assert.equal(raceMistakeBudgetFor('novice', 0.9), 2);
  assert.equal(raceMistakeBudgetFor('amateur', 0.5), 0);
  assert.equal(raceMistakeBudgetFor('amateur', 0.8), 1);
  assert.equal(raceMistakeBudgetFor('expert', 0.8), 0);
  assert.equal(raceMistakeBudgetFor('expert', 0.95), 1);
  const t = openTrack();
  const p = makePilot(t);
  const plan = planNpcRaceMistakes(p, 1, () => true);
  for (const e of plan) {
    assert.equal(p.gates[e.gateIndex].type, 'ring');
    assert.ok(e.gateIndex >= 1, 'первые ворота не должны быть ошибочными');
    assert.ok(['miss', 'frame'].includes(e.type));
    assert.ok(['side', 'up'].includes(e.axis));
  }
  assert.ok(plan.length <= 1, 'на открытой трассе с двумя кольцами ошибка максимум одна');
  /* canError=false запрещает любые ошибки. */
  const p2 = makePilot(t);
  assert.deepEqual(planNpcRaceMistakes(p2, 1, () => false), []);
  assert.equal(p2.plannedErrors.size, 0);
  /* Пауза между ошибками: без соседних ворот. */
  const c = circleTrack(10);
  for (let seed = 1; seed <= 40; seed++) {
    const q = makePilot(c, { index: seed % 7, difficulty: 'novice' });
    const pl = planNpcRaceMistakes(q, seed * 97, () => true);
    for (let i = 1; i < pl.length; i++) assert.ok(pl[i].gateIndex - pl[i - 1].gateIndex >= 2);
  }
});

check('чистая гонка: ворота по порядку, финиш, время и события', () => {
  const t = circleTrack();
  const p = makePilot(t, { difficulty: 'expert' });
  const events = run([p], 50);
  const passes = events.filter((e) => e.type === 'gate');
  assert.equal(passes.length, 8);
  assert.deepEqual(passes.map((e) => e.gateIndex), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(p.mode, 'finished');
  assert.ok(p.finishTime > 5 && p.finishTime < 50);
  assert.equal(p.hitCount, 0);
  assert.equal(p.missCount, 0);
  assert.equal(p.gateTimes.length, 8);
  for (let i = 1; i < p.gateTimes.length; i++) assert.ok(p.gateTimes[i] >= p.gateTimes[i - 1]);
  assert.ok(events.some((e) => e.type === 'finish'));
});

check('промах: ворота не засчитаны, возврат, чистый проход и продолжение гонки', () => {
  const t = circleTrack();
  const p = makePilot(t);
  p.plannedErrors.set(1, { gateIndex: 1, type: 'miss', axis: 'side', side: 1 });
  let missEvent = null, passAfter = null;
  let indexAtMiss = null, speedBefore = null;
  const events = run([p], 65, {
    stopWhen: (evs) => {
      if (!missEvent) {
        const m = evs.find((e) => e.type === 'miss');
        if (m) { missEvent = m; indexAtMiss = p.gateIndex; speedBefore = p.speed; }
      } else if (!passAfter) {
        const pass = evs.find((e) => e.type === 'gate' && e.gateIndex === 1);
        if (pass) passAfter = pass;
      }
      return !!passAfter;
    },
  });
  assert.ok(missEvent, 'промах не зафиксирован');
  assert.equal(missEvent.gateIndex, 1);
  assert.ok(indexAtMiss <= 1, `после промаха индекс ворот ${indexAtMiss}`);
  assert.ok(passAfter, 'после возврата ворота 1 не засчитаны');
  assert.equal(p.missCount, 1);
  assert.equal(p.hitCount, 0);
  assert.ok(p.recoveryCount >= 1);
  assert.ok(!p.plannedErrors.has(1), 'повторная ошибка на тех же воротах должна быть запрещена');
  run([p], 45);
  assert.equal(p.mode, 'finished', 'после возврата гонка должна завершиться');
  assert.ok(p.gateTimes.length === 8);
});

check('рамка: удар, падение скорости, крен, ворота не засчитаны, затем возврат и проход', () => {
  const t = circleTrack();
  const p = makePilot(t, { difficulty: 'expert' });
  p.plannedErrors.set(1, { gateIndex: 1, type: 'frame', axis: 'side', side: 1 });
  let frameEvent = null, evsAll = [];
  for (let i = 0; i < 120 * 60 && !frameEvent; i++) {
    const before = p.speed;
    const evs = stepNpcRacePilots([p], 1 / 120, { elapsed: i / 120 });
    evsAll.push(...evs);
    const f = evs.find((e) => e.type === 'frame');
    if (f) {
      frameEvent = f;
      assert.equal(p.gateIndex, 1, 'ворота при ударе не должны засчитываться');
      assert.ok(p.speed < before, 'скорость должна упасть после удара');
      assert.ok(p.impactSeq === 1 && p.lastImpact && p.lastImpact.gateIndex === 1);
      assert.ok(Math.abs(p.roll) > 0.1 || p.hitShake > 0.5, 'должен быть крен/тряска');
    }
  }
  assert.ok(frameEvent, 'удар в рамку не зафиксирован');
  assert.equal(p.hitCount, 1);
  assert.equal(p.missCount, 0);
  for (let i = 0; i < 120 * 55 && p.mode !== 'finished'; i++) {
    stepNpcRacePilots([p], 1 / 120, { elapsed: 60 + i / 120 });
  }
  assert.equal(p.mode, 'finished');
  assert.equal(p.gateIndex, 8);
  assert.equal(p.gateTimes.length, 8);
});

check('после ошибки на воротах N ворота N+1 не засчитываются раньше N', () => {
  const t = circleTrack();
  const p = makePilot(t);
  p.plannedErrors.set(2, { gateIndex: 2, type: 'miss', axis: 'up', side: 1 });
  const events = run([p], 80);
  const gates = events.filter((e) => e.type === 'gate').map((e) => e.gateIndex);
  assert.deepEqual(gates, [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(p.mode, 'finished');
});

check('открытый UTT-маршрут: старт из-за линии, финиш на площадке, уход вверх', () => {
  const t = openTrack();
  const p = makePilot(t, { difficulty: 'expert', gridBack: 2.0, index: 1 });
  assert.ok(p.pos.z < 0, `стартовая позиция позади линии: z=${p.pos.z}`);
  const events = [];
  let yAtFinish = null, speedAtFinish = null;
  for (let i = 0; i < 120 * 25 && p.mode !== 'finished'; i++) {
    const evs = stepNpcRacePilots([p], 1 / 120, { elapsed: i / 120 });
    events.push(...evs);
    if (evs.some((e) => e.type === 'finish')) { yAtFinish = p.pos.y; speedAtFinish = p.speed; }
  }
  assert.deepEqual(events.filter((e) => e.type === 'gate').map((e) => e.gateIndex), [0, 1, 2]);
  assert.equal(p.mode, 'finished');
  assert.ok(yAtFinish != null);
  assert.ok(p.finishTime > 3 && p.finishTime < 25);
  assert.ok(speedAtFinish <= 2.6, `F-11: NPC должен тормозить к площадке, скорость ${speedAtFinish}`);
  run([p], 4);
  assert.ok(p.speed < 0.2, 'после финиша борт должен остановиться');
  assert.ok(p.pos.y > yAtFinish + 1, `после финиша борт уходит вверх: ${yAtFinish} -> ${p.pos.y}`);
  assert.equal(p.gateIndex, 3);
  assert.ok(Number.isFinite(p.pos.x + p.pos.y + p.pos.z + p.speed + p.yaw + p.roll));
});

check('safe(): перекрытая точка впереди останавливает NPC, но не ломает состояние', () => {
  const t = openTrack();
  const p = makePilot(t);
  const events = run([p], 1.0, { safe: (x, y, z) => z < 0.5 });
  assert.equal(events.filter((e) => e.type === 'gate').length, 0);
  assert.ok(p.travel < 2, `борт не должен проходить стену: travel=${p.travel}`);
  assert.ok(Number.isFinite(p.pos.x + p.pos.y + p.pos.z + p.speed));
});

check('таблица: финишировавшие по времени, активные по воротам, место игрока', () => {
  const t = circleTrack();
  const a = makePilot(t, { index: 0 }); a.name = 'А';
  const b = makePilot(t, { index: 1 }); b.name = 'Б';
  const c = makePilot(t, { index: 2 }); c.name = 'В';
  a.gateIndex = 8; a.mode = 'finished'; a.finishTime = 41.2;
  b.gateIndex = 5; b.mode = 'race'; b.travel = 100;
  c.gateIndex = 4; c.mode = 'recover'; c.recover = { type: 'frame' }; c.travel = 90;
  let rows = buildNpcRaceStandings([a, b, c], { progress: 3, totalGates: 8, finished: false });
  assert.deepEqual(rows.map((r) => r.name), ['А', 'Б', 'В', 'Вы']);
  assert.equal(npcRacePlayerPlace(rows), 4);
  assert.equal(rows.find((r) => r.name === 'В').status, '⚠ рамка');
  c.recover.type = 'miss';
  rows = buildNpcRaceStandings([a, b, c], { progress: 6, totalGates: 8, finished: false });
  assert.equal(npcRacePlayerPlace(rows), 2);
  assert.equal(rows.find((r) => r.kind === 'player').status, '6/8');
  /* Игрок финишировал вторым: впереди только NPC с меньшим временем. */
  rows = buildNpcRaceStandings([a, b, c], { progress: 8, totalGates: 8, finished: true, finishTime: 43.5 });
  assert.equal(npcRacePlayerPlace(rows), 2);
  assert.equal(rows[0].name, 'А');
  assert.equal(rows[1].name, 'Вы');
  assert.equal(rows[1].status, '43.5 с');
  /* Игрок победил. */
  rows = buildNpcRaceStandings([a, b, c], { progress: 8, totalGates: 8, finished: true, finishTime: 39.9 });
  assert.equal(npcRacePlayerPlace(rows), 1);
  /* Без игрока и без NPC. */
  assert.deepEqual(buildNpcRaceStandings([], null), []);
  assert.equal(npcRacePlayerPlace([]), null);
});

check('длинный прогон всех сложностей: без NaN, скорости в разумных пределах', () => {
  const t = circleTrack(12);
  for (const d of ['novice', 'amateur', 'expert']) {
    const p = makePilot(t, { difficulty: d, seed: hashSeed(d) });
    run([p], 25);
    assert.ok(Number.isFinite(p.pos.x + p.pos.y + p.pos.z + p.speed + p.yaw + p.pitch + p.roll), d);
    assert.ok(p.speed >= 0 && p.speed <= 20, `${d}: ${p.speed}`);
  }
});

if (failed) {
  console.error(`\nПровалено проверок: ${failed}`);
  process.exit(1);
}
console.log('\nВсе проверки гоночных NPC пройдены.');
