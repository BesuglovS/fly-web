#!/usr/bin/env node
/**
 * Браузеронезависимые проверки клиентской логики:
 *   node tools/test-client-logic.mjs
 */
import assert from 'node:assert/strict';
import { compassTicks, activeRaceTime } from '../public/fpv-utils.js';
import { escapeHtml, fmtSec, fmtTime } from '../public/ui-format.js';
import { elapsedFromServer, countdownFromDeadline, clockSkewSample, deadlineFromServer } from '../public/net-clock.js';
import { normalizeQuat, slerpQuat, sampleAt, replayDuration, replayHasTimeline, timelineStateAt, timelineRevision, replayDataRev, REPLAY_DATA_REV_MS, gateTimesAt, sampleMetaAt, sampleExtrasAt, sampleSticksAt } from '../public/replay-player.js';
import { replayApiMode, replayListUrl, replayGetUrl, replayDownloadUrl, replayDownloadZipUrl, replayDeleteUrl } from '../public/replay-api.js';
import {
  createStudioState, studioSetEnabled, studioManualView, studioManualShot, studioArmBit,
  studioClearOverride, studioStep, studioFocusIds, studioReasonLabel, leaderGroupIds,
  applyServerResults, gatePaceMs, pairTimeGap, pilotEta, sectorTimes, linkStatsFromIntervals,
  STUDIO_MAX_HOLD_MS, STUDIO_OVERRIDE_MS, STUDIO_PLACE_MOVE_TTL_MS,
  studioSetCfg, EVENT_PRIORITY, EVENT_MAJOR_MIN, STUDIO_CATCH_ETA,
} from '../public/studio-director.js';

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

check('компас: при дробном курсе есть основные подписи', () => {
  for (const hd of [0, 1, 12.34, 179.5, 359.9]) {
    const ticks = compassTicks(hd);
    const majors = ticks.filter((t) => t.major);
    assert.ok(majors.length >= 3, `курс ${hd}: major=${majors.length}`);
    assert.ok(majors.some((t) => t.deg % 90 === 0 || t.deg % 30 === 0));
  }
});

check('компас: основные отметки кратны 30°', () => {
  for (const t of compassTicks(123.456)) {
    if (t.major) assert.equal(t.deg % 30, 0);
    assert.ok(t.deg >= 0 && t.deg < 360);
  }
});

check('компас: соседние отметки идут через 5°', () => {
  const ticks = compassTicks(42);
  for (let i = 1; i < ticks.length; i++) assert.equal(ticks[i].tick - ticks[i - 1].tick, 5);
});

check('гоночное время не принимает NaN/отрицательное', () => {
  assert.equal(activeRaceTime(NaN), 0);
  assert.equal(activeRaceTime(-1), 0);
  assert.equal(activeRaceTime(12.5), 12.5);
});

check('escapeHtml экранирует все спецсимволы', () => {
  assert.equal(escapeHtml(`<a href="x">'&`), '&lt;a href=&quot;x&quot;&gt;&#39;&amp;');
});

check('форматтеры не падают на мусоре', () => {
  assert.equal(fmtSec(Infinity), '0.00 с');
  assert.equal(fmtSec(-4), '0.00 с');
  assert.equal(fmtTime('not-a-date'), '');
});

check('сетевое время продолжается по monotonic clock', () => {
  assert.equal(elapsedFromServer(10, 1000, 3000), 12);
  assert.equal(elapsedFromServer(10, 1000, 500), 10);
  assert.equal(elapsedFromServer('bad', 1000, 3000), 0);
});

check('countdown не уходит в минус и не зависит от Date.now', () => {
  assert.equal(countdownFromDeadline(2500, 1000), 1.5);
  assert.equal(countdownFromDeadline(2500, 3500), 0);
  assert.equal(countdownFromDeadline(0, 3500), 0);
});

check('сдвиг часов релея: остаётся замер с наименьшим RTT', () => {
  const best = clockSkewSample(null, 1000, 1002, 500000);
  assert.equal(best.rtt, 2);
  /* Замер с большим RTT отбрасывается: односторонняя задержка делится пополам. */
  const worse = clockSkewSample(best, 2000, 2100, 600000);
  assert.equal(worse, best);
  const better = clockSkewSample(best, 3000, 3001, 500000 + 2000);
  assert.equal(better.rtt, 1);
  /* Замер с мусором не обнуляет уже посчитанный сдвиг. */
  assert.equal(clockSkewSample(better, 5000, 4000, 1), better);
  assert.equal(clockSkewSample(null, 'bad', 4000, 500000), null);
});

check('общий старт: дедлайн одинаков при разной задержке доставки', () => {
  /* Часы клиента и сервера совпадают; сервер отвечает своим Date.now(). */
  const deadline = 5000;
  /* Быстрый канал: 1 мс вверх, 1 мс вниз. */
  const a = clockSkewSample(null, 1000, 1002, 1002);
  const dlA = deadlineFromServer(deadline, a.skew);
  /* Медленный и несимметричный канал: 4 мс вверх, 10 мс вниз. */
  const b = clockSkewSample(null, 2000, 2015, 2005);
  const dlB = deadlineFromServer(deadline, b.skew);
  assert.ok(Math.abs(dlA - deadline) <= 2, 'быстрый канал: ' + dlA);
  assert.ok(Math.abs(dlB - deadline) <= 3, 'медленный канал: ' + dlB);
  /* Разброс между станциями — единицы мс, а не задержка доставки. */
  assert.ok(Math.abs(dlA - dlB) <= 4, 'разброс старта: ' + Math.abs(dlA - dlB));

  /* Без синхронизации (нет часов / битые данные) дедлайна нет. */
  assert.equal(deadlineFromServer(deadline, NaN), 0);
  assert.equal(deadlineFromServer(0, 0), 0);
});

check('повтор: интерполяция позиции и кватерниона по выборкам', () => {
  const samples = [
    [0, 0, 0, 0, 0, 0, 0, 1],
    [100, 10, 2, -4, 0, 0, 0.7071, 0.7071],
    [200, 20, 2, -8, 0, 0, 1, 0],
  ];
  assert.equal(sampleAt(samples, -1), null, 'до первой выборки борта ещё нет');
  const mid = sampleAt(samples, 50);
  assert.ok(mid);
  assert.ok(Math.abs(mid.x - 5) < 1e-9);
  assert.ok(Math.abs(mid.y - 1) < 1e-9);
  assert.ok(Math.abs(mid.z + 2) < 1e-9);
  const len = Math.hypot(mid.qx, mid.qy, mid.qz, mid.qw);
  assert.ok(Math.abs(len - 1) < 1e-3, 'кватернион единичный: ' + len);
  const after = sampleAt(samples, 500);
  assert.equal(after.x, 20, 'после последней выборки остаётся последняя поза');
  /* Слишком длинный разрыв — борт временно пропал (не летит сквозь карту). */
  assert.equal(sampleAt(samples, 150, 40), null);
  assert.ok(sampleAt([], 10) === null);
  assert.ok(sampleAt([[0, 1, 2, 3, 0, 0, 0, 1]], 0));
});

check('повтор: slerp/нормализация и длительность', () => {
  const q = normalizeQuat(0, 0, 0, 0);
  assert.deepEqual(q, [0, 0, 0, 1]);
  const s = slerpQuat([0, 0, 0, 1], [0, 0, 0, -1], 0.5);
  assert.ok(Math.abs(Math.hypot(s.x, s.y, s.z, s.w) - 1) < 1e-9);
  const data = {
    durationMs: 12000,
    pilots: [
      { samples: [[0, 0, 0, 0, 0, 0, 0, 1], [13000, 1, 0, 0, 0, 0, 0, 1]] },
      { samples: [] },
    ],
  };
  assert.equal(replayDuration(data), 13000);
  assert.equal(replayDuration({ durationMs: 5000, pilots: [] }), 5000);
  assert.equal(replayDuration({ pilots: [{ samples: [[0]] }] }), 0);
});

check('повтор v2: таймлайн состояния пилота и ревизия для режиссёра', () => {
  const timeline = [
    [100, 1, 100, 0],
    [500, 3, 500, 0],
    [1200, 10, 1200, 1, 1250],
  ];
  assert.equal(timelineStateAt(timeline, 50), null);
  assert.equal(timelineStateAt(timeline, 100).prog, 1);
  const mid = timelineStateAt(timeline, 600);
  assert.equal(mid.prog, 3);
  assert.equal(mid.timeMs, 500);
  assert.equal(mid.done, false);
  const fin = timelineStateAt(timeline, 2000);
  assert.equal(fin.done, true);
  assert.equal(fin.failed, false);
  assert.equal(fin.finMs, 1250);
  assert.equal(timelineStateAt([], 100), null);
  const failed = timelineStateAt([[0, 2, 200, 2]], 10);
  assert.equal(failed.failed, true);
  assert.equal(failed.done, false);
  assert.equal(replayHasTimeline({ pilots: [{ samples: [[0, 0, 0, 0, 0, 0, 0, 1]] }] }), false);
  assert.equal(replayHasTimeline({ pilots: [{ timeline }] }), true);
  assert.equal(replayHasTimeline([{ timeline: [] }]), false);
  assert.equal(timelineRevision([{ timeline }, { timeline: [[0, 2, 0, 2]] }], 600), 3);
  assert.equal(timelineRevision([{ timeline }, { timeline: [[0, 2, 0, 2]] }], 50), 1);
  assert.equal(timelineRevision([], 600), 0);
  /* BUG-02: dataRev растёт по времени даже без новых записей таймлайна. */
  const revA = replayDataRev([{ timeline }], 600, false);
  const revB = replayDataRev([{ timeline }], 600 + REPLAY_DATA_REV_MS, false);
  assert.ok(revB > revA, `dataRev должен расти по времени: ${revA} → ${revB}`);
  assert.ok(replayDataRev([{ timeline }], 600, true) > revA, 'конец записи добавляет ревизию');
  assert.equal(replayDataRev([{ timeline }], NaN, false),
    timelineRevision([{ timeline }], NaN));
});

check('повтор v2: dataRev подтверждает обгон при неизменном таймлайне', () => {
  const timeline = [[0, 1, 0, 0]];
  const pilots = [{ timeline }, { timeline }];
  const mk = (id, place, prog) => ({
    id, name: 'П' + id, place, prog, done: false, failed: false,
    x: 0, y: 1, z: id * 10, speed: 5, alt: 2,
  });
  const snap = (tMs, list) => ({
    running: true, phase: 'running', totalGates: 40, clockMs: tMs,
    dataRev: replayDataRev(pilots, tMs, false), pilots: list,
  });
  const s = createStudioState();
  studioSetEnabled(s, true, 0);
  studioStep(s, snap(1000, [mk(1, 1, 5), mk(2, 2, 5)]), 1000);
  studioStep(s, snap(1100, [mk(2, 1, 5), mk(1, 2, 5)]), 1100);
  const res = studioStep(s, snap(1400, [mk(2, 1, 5), mk(1, 2, 5)]), 1400);
  const ev = res.events.find(e => e.kind === 'lead');
  assert.ok(ev, 'смена лидера должна подтвердиться без новой записи timeline');
  assert.match(ev.text, /Новый лидер: П2/);
});

check('повторы: API локального релея и сайта', () => {
  assert.equal(replayApiMode({ protocol: 'http:', search: '' }), 'local');
  assert.equal(replayApiMode({ protocol: 'https:', search: '?lan&replay=x' }), 'local');
  assert.equal(replayApiMode({ protocol: 'https:', search: '?relay=host:8080' }), 'local');
  assert.equal(replayApiMode({ protocol: 'https:', search: '?replay=x' }), 'site');
  assert.equal(replayListUrl('local'), '/api/replays');
  assert.equal(replayListUrl('local', 'limit=200'), '/api/replays?limit=200');
  assert.equal(replayListUrl('site', 'limit=200'), '/api/results/replays_list.php?limit=200');
  assert.equal(replayGetUrl('local', 'r-1'), '/api/replays/r-1');
  assert.equal(replayGetUrl('site', 'r 1'), '/api/results/replays_get.php?id=r%201');
  assert.equal(replayDownloadUrl('r-1'), '/api/results/replays_download.php?id=r-1');
  assert.equal(replayDownloadZipUrl(['a', 'b']), '/api/results/replays_download.php?ids=a%2Cb');
  assert.equal(replayDeleteUrl(), '/api/results/replays_delete.php');
});

check('студия: старт показывает обзор, одиночный лидер — FPV', () => {
  const s = createStudioState();
  studioSetEnabled(s, true, 0);
  const start = studioStep(s, {
    running: false, phase: 'countdown', totalGates: 40, clockMs: 0,
    pilots: [
      { id: 1, name: 'Аня', place: 0, prog: 0, x: 0, y: 1, z: 0 },
      { id: 2, name: 'Боря', place: 0, prog: 0, x: 4, y: 1, z: 0 },
    ],
  }, 1000);
  assert.equal(start.shot.kind, 'grid');
  assert.equal(studioReasonLabel(start.shot), 'СТАРТ');

  const snap = {
    running: true, phase: 'running', totalGates: 40, clockMs: 5000,
    pilots: [
      { id: 1, name: 'Аня', place: 1, prog: 10, x: 0, y: 1, z: 0 },
      { id: 2, name: 'Боря', place: 2, prog: 4, x: 0, y: 1, z: 120 },
    ],
  };
  const lead = studioStep(s, snap, 1200);
  assert.equal(lead.shot.kind, 'fpv');
  assert.equal(lead.shot.pilotId, '1');
  assert.equal(lead.shot.reason, 'leader');
  assert.match(lead.shot.label, /Лидер/);
});

check('студия: близкая борьба даёт парный план и держится до ротации', () => {
  const s = createStudioState();
  studioSetEnabled(s, true, 0);
  const pilot = (id, place, prog, z) => ({
    id, name: 'П' + id, place, prog, done: false, failed: false,
    x: 0, y: 1, z, speed: 5, alt: 2,
  });
  const snap = {
    running: true, phase: 'running', totalGates: 40, clockMs: 5000,
    pilots: [pilot(1, 1, 10, 0), pilot(2, 2, 10, 10)],
  };
  const first = studioStep(s, snap, 1000);
  assert.equal(first.shot.kind, 'battle');
  assert.deepEqual(first.shot.ids, ['1', '2']);
  assert.match(first.shot.label, /Дуэль за 1-е место/);
  const held = studioStep(s, snap, 2000);
  assert.equal(held.shot.key, first.shot.key, 'план не меняется внутри минимального удержания');
  let rotated = null;
  for (let t = 3000; t <= 1000 + STUDIO_MAX_HOLD_MS + 300; t += 200) {
    rotated = studioStep(s, snap, t);
  }
  assert.notEqual(rotated.shot.key, first.shot.key, 'после максимального удержания план ротируется');
  assert.notEqual(rotated.shot.kind, 'battle');
});

check('студия: обгон, смена лидера, финиш и сход попадают в ленту', () => {
  const s = createStudioState();
  studioSetEnabled(s, true, 0);
  const p = (id, place, prog, z, extra) => Object.assign({
    id, name: 'П' + id, place, prog, done: false, failed: false,
    x: 0, y: 1, z, speed: 5, alt: 2,
  }, extra || {});
  let rev = 1;
  const base = (pilots, clock) => ({
    running: true, phase: 'running', totalGates: 40, clockMs: clock, dataRev: rev++, pilots,
  });
  studioStep(s, base([p(1, 1, 10, 0), p(2, 2, 10, 20), p(3, 3, 10, 40)], 5000), 1000);

  const overPilots = [p(1, 1, 10, 0), p(3, 2, 10, 22), p(2, 3, 10, 40)];
  const overPending = studioStep(s, base(overPilots, 5200), 1200);
  assert.ok(!overPending.events.some(e => e.kind === 'overtake'),
    'смена места без подтверждения свежим race-пакетом не даёт события');
  const overtake = studioStep(s, base(overPilots, 5250), 1500);
  assert.ok(overtake.events.some(e => e.kind === 'overtake'
    && e.text.includes('П3') && e.text.includes('обошёл') && e.text.includes('П2')));
  assert.equal(overtake.placeMoves['3'], 1);
  assert.equal(overtake.placeMoves['2'], -1);

  const leadPilots = [p(2, 1, 11, 0), p(1, 2, 10, 20), p(3, 3, 10, 40)];
  const leadPending = studioStep(s, base(leadPilots, 5400), 1800);
  assert.ok(!leadPending.events.some(e => e.kind === 'lead'), 'лидер подтверждается так же');
  const lead = studioStep(s, base(leadPilots, 5450), 2100);
  assert.ok(lead.events.some(e => e.kind === 'lead'
    && e.text.includes('Новый лидер: П2') && e.text.includes('П1')));
  assert.equal(lead.placeMoves['2'], 2);

  const finishPilots = [
    p(2, 1, 40, 0, { done: true, fin: 15.5 }),
    p(1, 2, 20, 20), p(3, 3, 10, 40),
  ];
  const finish = studioStep(s, base(finishPilots, 5600), 2400);
  assert.ok(finish.events.some(e => e.kind === 'finish' && e.text.includes('Финиш: П2')));
  assert.equal(finish.shot.kind, 'finish');
  assert.equal(finish.shot.pilotId, '2');

  const failPilots = [
    p(2, 1, 40, 0, { done: true, fin: 15.5 }),
    p(1, 2, 25, 20), p(3, 3, 10, 40, { failed: true }),
  ];
  const fail = studioStep(s, base(failPilots, 5800), 2800);
  assert.ok(fail.events.some(e => e.kind === 'fail' && e.text.includes('Сход: П3')));

  const expired = studioStep(s, base(failPilots, 5800), 2800 + STUDIO_PLACE_MOVE_TTL_MS + 100);
  assert.deepEqual(expired.placeMoves, {}, 'стрелки смены места истекают');
});

check('студия: ручной выбор перекрывает авто и возвращает его через таймаут', () => {
  const s = createStudioState();
  studioSetEnabled(s, true, 0);
  const snap = {
    running: true, phase: 'running', totalGates: 40, clockMs: 5000,
    pilots: [
      { id: 1, name: 'Аня', place: 1, prog: 10, x: 0, y: 1, z: 0 },
      { id: 2, name: 'Боря', place: 2, prog: 4, x: 0, y: 1, z: 120 },
    ],
  };
  const t = 5000;
  studioManualView(s, 'overview', t);
  const manual = studioStep(s, snap, t + 100);
  assert.equal(manual.manual, true);
  assert.equal(manual.shot.kind, 'overview');
  assert.ok(manual.overrideLeftMs > 0 && manual.overrideLeftMs <= STUDIO_OVERRIDE_MS);
  const resumed = studioStep(s, snap, t + STUDIO_OVERRIDE_MS + 101);
  assert.equal(resumed.manual, false);
  assert.ok(resumed.shot.kind === 'fpv' || resumed.shot.kind === 'chase');
  assert.equal(studioFocusIds(resumed.shot)[0], '1');
  assert.deepEqual(studioFocusIds({ kind: 'overview', ids: ['1'], pilotId: '' }), []);
  assert.deepEqual(studioFocusIds({ kind: 'battle', ids: ['1', '2'], pilotId: '' }), ['1', '2']);
});

check('студия: старт заезда, подиум и гистерезис дуэли', () => {
  const p = (id, place, prog, z, extra) => Object.assign({
    id, name: 'П' + id, place, prog, done: false, failed: false,
    x: 0, y: 1, z, speed: 5, alt: 2,
  }, extra || {});
  const base = (pilots, clock) => ({
    running: true, phase: 'running', totalGates: 40, clockMs: clock, pilots,
  });

  const sStart = createStudioState();
  studioSetEnabled(sStart, true, 0);
  const startRun = studioStep(sStart, base([p(1, 1, 0, 0), p(2, 2, 0, 10)], 1000), 1000);
  assert.equal(startRun.shot.kind, 'overview');
  assert.equal(studioReasonLabel(startRun.shot), 'СТАРТ');

  const sBattle = createStudioState();
  studioSetEnabled(sBattle, true, 0);
  const b1 = studioStep(sBattle, base([p(1, 1, 10, 0), p(2, 2, 10, 10)], 5000), 1000);
  assert.equal(b1.shot.kind, 'battle');
  /* Вышли за строгий порог (5 ворот / 60 м), но внутри расширенного — пара держится. */
  const b2 = studioStep(sBattle, base([p(1, 1, 15, 0), p(2, 2, 10, 60)], 6000), 6000);
  assert.equal(b2.shot.kind, 'battle');
  assert.deepEqual(b2.shot.ids, ['1', '2']);
  /* За пределами keep-порога борьба прекращается. */
  const b3 = studioStep(sBattle, base([p(1, 1, 18, 0), p(2, 2, 10, 85)], 7000), 7000);
  assert.notEqual(b3.shot.kind, 'battle');

  const sPodium = createStudioState();
  studioSetEnabled(sPodium, true, 0);
  const podium = studioStep(sPodium, base([
    p(1, 1, 40, 0, { done: true, fin: 10.2 }),
    p(2, 2, 35, 0, { done: true, fin: 11.1 }),
  ], 12000), 1000);
  assert.equal(podium.shot.kind, 'podium');
  assert.equal(podium.shot.reason, 'podium');
  assert.match(podium.shot.label, /Победитель/);
  assert.equal(studioReasonLabel(podium.shot), 'ПОДИУМ');
});

check('студия: погоня и камера у финишных ворот', () => {
  const p = (id, place, prog, z) => ({
    id, name: 'П' + id, place, prog, done: false, failed: false,
    x: 0, y: 1, z, speed: 5, alt: 2,
  });
  const base = (pilots, clock) => ({
    running: true, phase: 'running', totalGates: 40, clockMs: clock, pilots,
  });

  const sGate = createStudioState();
  studioSetEnabled(sGate, true, 0);
  const gate = studioStep(sGate, base([p(1, 1, 39, 0), p(2, 2, 10, 120)], 5000), 1000);
  assert.equal(gate.shot.kind, 'gate');
  assert.equal(gate.shot.gateIndex, 39);
  assert.equal(gate.shot.reason, 'gate');
  assert.match(gate.shot.label, /Ворота 40/);
  assert.deepEqual(studioFocusIds(gate.shot), ['1']);

  const sChase = createStudioState();
  studioSetEnabled(sChase, true, 0);
  const snap = base([p(1, 1, 10, 0), p(2, 2, 2, 120)], 5000);
  const first = studioStep(sChase, snap, 1000);
  assert.equal(first.shot.kind, 'fpv');
  let rotated = null;
  for (let t = 2000; t <= 1000 + STUDIO_MAX_HOLD_MS + 400; t += 200) {
    rotated = studioStep(sChase, snap, t);
  }
  assert.equal(rotated.shot.kind, 'chase');
  assert.equal(rotated.shot.pilotId, '1');
  assert.equal(studioReasonLabel(rotated.shot), 'ПОГОНЯ');
  assert.deepEqual(studioFocusIds(rotated.shot), ['1']);
});

check('студия: ручной вид можно зафиксировать и снять фиксацию', () => {
  const s = createStudioState();
  studioSetEnabled(s, true, 0);
  const snap = {
    running: true, phase: 'running', totalGates: 40, clockMs: 5000,
    pilots: [
      { id: 1, name: 'Аня', place: 1, prog: 10, x: 0, y: 1, z: 0 },
      { id: 2, name: 'Боря', place: 2, prog: 4, x: 0, y: 1, z: 120 },
    ],
  };
  const t = 5000;
  studioManualView(s, 'leaders', t, true);
  const locked = studioStep(s, snap, t + STUDIO_OVERRIDE_MS + 5000);
  assert.equal(locked.manual, true);
  assert.equal(locked.locked, true);
  assert.equal(locked.overrideLeftMs, 0);
  assert.equal(locked.shot.kind, 'leaders');
  studioClearOverride(s);
  const auto = studioStep(s, snap, t + STUDIO_OVERRIDE_MS + 6000);
  assert.equal(auto.manual, false);
  assert.equal(auto.locked, false);
  assert.equal(auto.shot.kind, 'fpv');
});

check('студия: фаза подготовки — «Ожидание заезда», не «Заезд завершён»', () => {
  const s = createStudioState();
  studioSetEnabled(s, true, 0);
  const prep = studioStep(s, {
    running: false, phase: 'prep', totalGates: 40, clockMs: 0,
    pilots: [
      { id: 1, name: 'Аня', place: 0, prog: 0 },
      { id: 2, name: 'Боря', place: 0, prog: 0 },
    ],
  }, 1000);
  assert.equal(prep.shot.kind, 'grid');
  assert.equal(prep.shot.reason, 'idle');
  assert.match(prep.shot.label, /Ожидание заезда/);
  const done = studioStep(s, {
    running: false, phase: 'done', totalGates: 40, clockMs: 0,
    pilots: [{ id: 1, name: 'Аня', place: 1, prog: 40, done: true, fin: 45 }],
  }, 2000);
  assert.match(done.shot.label, /Победитель/);
});

check('студия: обрыв связи — событие «Нет связи», строка не считается сходом', () => {
  const s = createStudioState();
  studioSetEnabled(s, true, 0);
  const p = (id, place, prog, z, extra) => Object.assign({
    id, name: 'П' + id, place, prog, done: false, failed: false,
    x: 0, y: 1, z, speed: 5, alt: 2,
  }, extra || {});
  const snap = (pilots, clock) => ({ running: true, phase: 'running', totalGates: 40, clockMs: clock, pilots });
  studioStep(s, snap([p(1, 1, 10, 0), p(2, 2, 8, 20)], 5000), 1000);
  const drop = studioStep(s, snap([p(1, 1, 10, 0), p(2, 2, 8, 20, { disconnected: true })], 6000), 2000);
  assert.ok(drop.events.some(ev => ev.kind === 'dropout' && /Нет связи/.test(ev.text)));
  assert.ok(!drop.events.some(ev => ev.kind === 'fail'));
  const back = studioStep(s, snap([p(1, 1, 10, 0), p(2, 2, 8, 22)], 7000), 3200);
  assert.ok(back.events.some(ev => ev.kind === 'rejoin' && /Вернулся/.test(ev.text)));
});

check('студия: борт без координат (нет связи) не участвует в дуэли', () => {
  const s = createStudioState();
  studioSetEnabled(s, true, 0);
  const snap = {
    running: true, phase: 'running', totalGates: 40, clockMs: 5000,
    pilots: [
      { id: 1, name: 'Аня', place: 1, prog: 10, x: 0, y: 1, z: 0 },
      { id: 2, name: 'Боря', place: 2, prog: 10, disconnected: true, x: null, y: null, z: null },
    ],
  };
  const res = studioStep(s, snap, 1000);
  assert.notEqual(res.shot.kind, 'battle');
});

check('студия: ручной план «ворота» и решающие ворота дуэли', () => {
  const s = createStudioState();
  studioSetEnabled(s, true, 0);
  const leader = (id, place, prog, z) => ({
    id, name: 'П' + id, place, prog, done: false, failed: false,
    x: 0, y: 1, z, speed: 5, alt: 2,
  });
  const snap = {
    running: true, phase: 'running', totalGates: 40, clockMs: 5000,
    pilots: [leader(1, 1, 37, 0), leader(2, 2, 36, 10)],
  };
  studioStep(s, snap, 1000);
  studioManualView(s, 'gate:12', 2000, true);
  const gate = studioStep(s, snap, 2500);
  assert.equal(gate.manual, true);
  assert.equal(gate.shot.kind, 'gate');
  assert.equal(gate.shot.gateIndex, 12);
  assert.equal(gate.shot.pilotId, '1');
  studioClearOverride(s);
  /* После снятия фиксации авто-режиссёр снова видит решающие ворота дуэли. */
  let sawGate = false;
  for (let t = 5000; t <= 20000; t += 300) {
    const r = studioStep(s, snap, t);
    if (r.shot.kind === 'gate') { sawGate = true; break; }
  }
  assert.ok(sawGate, 'план «Решающие ворота» появляется у близкой дуэли перед финишем');
});

check('лидер-группа: единая функция с гистерезисом и параметрами', () => {
  const active = [
    { id: 1, x: 0, y: 1, z: 0 },
    { id: 2, x: 0, y: 1, z: 10 },
    { id: 3, x: 0, y: 1, z: 50 },
  ];
  const state = { leadIds: [] };
  assert.deepEqual(leaderGroupIds(active, state), ['1', '2']);
  assert.deepEqual(state.leadIds, ['1', '2']);
  const wide = leaderGroupIds(active, { leadIds: [] }, { radius: 60 });
  assert.deepEqual(wide, ['1', '2', '3']);
  const single = leaderGroupIds(active, { leadIds: [] }, { max: 1 });
  assert.deepEqual(single, ['1']);
});

check('студия: вектор скорости включает «намерение» дуэли (catchEta)', () => {
  const p = (id, place, prog, z, vz) => ({
    id, name: 'П' + id, place, prog, done: false, failed: false,
    x: 0, y: 1, z, speed: 5, alt: 2, vx: 0, vy: 0, vz,
  });
  const base = (pilots) => ({
    running: true, phase: 'running', totalGates: 40, clockMs: 5000, pilots,
  });
  /* 5 ворот и 64 м — вне строгого порога (4 / 55), но преследователь
     догоняет за 8 с ≤ STUDIO_CATCH_ETA (10 с) → план дуэли берётся заранее. */
  const s = createStudioState();
  studioSetEnabled(s, true, 0);
  const intent = studioStep(s, base([p(1, 1, 10, 0, 0), p(2, 2, 5, 64, -8)]), 1000);
  assert.equal(intent.shot.kind, 'battle');
  assert.ok(intent.shot.closing > 0, 'скорость сближения положительна');
  assert.ok(intent.shot.catchEta <= STUDIO_CATCH_ETA, 'ETA ' + intent.shot.catchEta);
  assert.ok(Math.abs(intent.shot.gapM - 64) < 1e-6);
  /* Без сближения та же пара вне строгих порогов дуэлью не считается. */
  const s2 = createStudioState();
  studioSetEnabled(s2, true, 0);
  const still = studioStep(s2, base([p(1, 1, 10, 0, 0), p(2, 2, 5, 64, 0)]), 1000);
  assert.notEqual(still.shot.kind, 'battle');
  /* Более быстрое сближение даёт меньший ETA и больший бонус намерения. */
  const s3 = createStudioState();
  studioSetEnabled(s3, true, 0);
  const fast = studioStep(s3, base([p(1, 1, 10, 0, 0), p(2, 2, 5, 64, -14)]), 1000);
  assert.equal(fast.shot.kind, 'battle');
  assert.ok(fast.shot.catchEta < intent.shot.catchEta);
});

check('студия: настройки режиссёра (напор/удержание/порог) и приоритеты событий', () => {
  const s = createStudioState();
  const lo = studioSetCfg(s, { aggression: -1, minHoldMs: 10, margin: 0 });
  assert.equal(lo.aggression, 0);
  assert.equal(lo.minHoldMs, 1500);
  assert.equal(lo.margin, 0.05);
  const hi = studioSetCfg(s, { aggression: 'плохо', minHoldMs: 99999, margin: 9 });
  assert.equal(hi.aggression, 0.5, 'мусор не ломает значение по умолчанию');
  assert.equal(hi.minHoldMs, 10000);
  assert.equal(hi.margin, 0.6);
  assert.equal(EVENT_MAJOR_MIN, 4);
  assert.ok(EVENT_PRIORITY.finish >= EVENT_MAJOR_MIN);
  assert.ok(EVENT_PRIORITY.lead >= EVENT_MAJOR_MIN);
  assert.ok(EVENT_PRIORITY.dropout >= EVENT_MAJOR_MIN);
  assert.ok(EVENT_PRIORITY.gate < EVENT_MAJOR_MIN);
  /* События студии получают числовой приоритет из единой шкалы. */
  studioSetEnabled(s, true, 0);
  const snap = (pilots, clock) => ({
    running: true, phase: 'running', totalGates: 40, clockMs: clock, pilots,
  });
  const p = (id, place, prog, extra) => Object.assign({
    id, name: 'П' + id, place, prog, done: false, failed: false,
    x: 0, y: 1, z: id * 10, speed: 5, alt: 2,
  }, extra || {});
  studioStep(s, snap([p(1, 1, 10), p(2, 2, 5)], 5000), 1000);
  const fin = studioStep(s, snap([p(1, 1, 40, { done: true, fin: 12 }), p(2, 2, 5)], 5600), 1600);
  const ev = fin.events.find(e => e.kind === 'finish');
  assert.ok(ev);
  assert.equal(ev.priority, EVENT_PRIORITY.finish);
});

check('студия: фотофиниш — кандидат у ворот, событие и приоритет', () => {
  const p = (id, place, prog, z, extra) => Object.assign({
    id, name: 'П' + id, place, prog, done: false, failed: false,
    x: 0, y: 1, z, speed: 5, alt: 2,
  }, extra || {});
  const snap = (pilots, clock, rev) => ({
    running: true, phase: 'running', totalGates: 40, clockMs: clock, dataRev: rev, pilots,
  });
  const s = createStudioState();
  studioSetEnabled(s, true, 0);
  const near = studioStep(s, snap([p(1, 1, 39, 0), p(2, 2, 39, 8)], 5000, 1), 1000);
  assert.equal(near.shot.kind, 'gate');
  assert.equal(near.shot.reason, 'photo-finish');
  assert.deepEqual(near.shot.ids, ['1', '2']);
  assert.equal(studioReasonLabel(near.shot), 'ФОТОФИНИШ');

  const s2 = createStudioState();
  studioSetEnabled(s2, true, 0);
  studioStep(s2, snap([p(1, 1, 39, 0), p(2, 2, 39, 5)], 9800, 1), 1800);
  studioStep(s2, snap([p(1, 1, 40, 0, { done: true, fin: 20.0 }), p(2, 2, 39, 5)], 10000, 2), 2000);
  const fin = studioStep(s2, snap([
    p(1, 1, 40, 0, { done: true, fin: 20.0 }),
    p(2, 2, 40, 5, { done: true, fin: 20.3 }),
  ], 10300, 3), 2300);
  const photo = fin.events.find(e => e.kind === 'photo');
  assert.ok(photo);
  assert.match(photo.text, /Фотофиниш/);
  assert.equal(photo.priority, 8);
  const s3 = createStudioState();
  studioSetEnabled(s3, true, 0);
  studioStep(s3, snap([p(1, 1, 39, 0), p(2, 2, 39, 5)], 9800, 1), 1800);
  studioStep(s3, snap([p(1, 1, 40, 0, { done: true, fin: 20.0 }), p(2, 2, 39, 5)], 10000, 2), 2000);
  const far = studioStep(s3, snap([
    p(1, 1, 40, 0, { done: true, fin: 20.0 }),
    p(2, 2, 40, 5, { done: true, fin: 20.8 }),
  ], 10300, 3), 2300);
  assert.ok(!far.events.some(e => e.kind === 'photo'));
  /* F-29: близкие финиши НЕ соседних мест — не фотофиниш. */
  const s4 = createStudioState();
  studioSetEnabled(s4, true, 0);
  studioStep(s4, snap([p(1, 1, 39, 0), p(2, 2, 39, 5), p(3, 8, 39, 6)], 9800, 1), 1800);
  studioStep(s4, snap([p(1, 1, 40, 0, { done: true, fin: 20.0 }), p(2, 2, 39, 5), p(3, 8, 39, 6)], 10000, 2), 2000);
  const nonAdj = studioStep(s4, snap([
    p(1, 1, 40, 0, { done: true, fin: 20.0 }),
    p(2, 2, 39, 5),
    p(3, 8, 40, 6, { done: true, fin: 20.2 }),
  ], 10300, 3), 2300);
  assert.ok(!nonAdj.events.some(e => e.kind === 'photo'), 'фотофиниш не для мест 1 и 8');
});

check('студия: stale-борт не попадает в планы, gate-lock держит пролёт ворот', () => {
  const p = (id, place, prog, z, extra) => Object.assign({
    id, name: 'П' + id, place, prog, done: false, failed: false,
    x: 0, y: 1, z, speed: 5, alt: 2,
  }, extra || {});
  const snap = (pilots, clock, rev) => ({
    running: true, phase: 'running', totalGates: 40, clockMs: clock, dataRev: rev, pilots,
  });
  const s = createStudioState();
  studioSetEnabled(s, true, 0);
  const stale = studioStep(s, snap([p(1, 1, 10, 0, { staleMs: 3000 }), p(2, 2, 5, 30)], 5000, 1), 1000);
  assert.ok(!(stale.shot.kind === 'fpv' && stale.shot.pilotId === '1'));
  const sAll = createStudioState();
  studioSetEnabled(sAll, true, 0);
  const none = studioStep(sAll, snap([
    p(1, 1, 10, 0, { staleMs: 3000 }), p(2, 2, 5, 30, { staleMs: 3000 }),
  ], 5000, 1), 1000);
  assert.equal(none.shot.reason, 'idle');
  assert.match(none.shot.label, /Ожидание связи/);

  const sLock = createStudioState();
  studioSetEnabled(sLock, true, 0);
  const first = studioStep(sLock, snap([p(1, 1, 10, 0), p(2, 2, 2, 120)], 5000, 1), 1000);
  assert.equal(first.shot.kind, 'fpv');
  assert.equal(first.shot.pilotId, '1');
  /* Дуэль за 2-е место вплотную (hardCut), но лидер в 14 м от ворот —
     замок держит FPV лидера, пока тот не пролетит ворота. */
  const held = studioStep(sLock, snap([
    p(1, 1, 10, 0, { nearGate: true }), p(2, 2, 5, 120), p(3, 3, 5, 126),
  ], 5200, 2), 1500);
  assert.equal(held.shot.kind, 'fpv');
  assert.equal(held.shot.pilotId, '1');
  const released = studioStep(sLock, snap([
    p(1, 1, 10, 0, { nearGate: true }), p(2, 2, 5, 120), p(3, 3, 5, 126),
  ], 5400, 3), 2800);
  assert.equal(released.shot.kind, 'battle');
  assert.deepEqual(released.shot.ids, ['2', '3']);
});

check('студия: лента удерживает 8 событий и не вытесняет финиши воротами', () => {
  const s = createStudioState();
  studioSetEnabled(s, true, 0);
  let rev = 1;
  let now = 1000;
  const step = (pilots, clock) => studioStep(s, {
    running: true, phase: 'running', totalGates: 40, clockMs: clock, dataRev: rev++, pilots,
  }, now += 100);
  const mk = (i) => ({
    id: i + 1, name: 'П' + (i + 1), place: i + 1, prog: 19,
    done: false, failed: false, x: 0, y: 1, z: i * 20, speed: 5, alt: 2,
  });
  const pilots = [0, 1, 2, 3, 4, 5].map(mk);
  step(pilots.map(p => Object.assign({}, p)), 5000);
  for (let i = 0; i < 6; i++) {
    pilots[i].prog = 20;
    step(pilots.map(p => Object.assign({}, p)), 5100 + i * 100);
  }
  for (let i = 0; i < 6; i++) {
    pilots[i].prog = 39;
    step(pilots.map(p => Object.assign({}, p)), 6000 + i * 100);
  }
  let last = null;
  for (let i = 0; i < 6; i++) {
    pilots[i].prog = 40;
    pilots[i].done = true;
    pilots[i].place = i + 1;
    pilots[i].fin = 20 + i * 2;
    last = step(pilots.map(p => Object.assign({}, p)), 7000 + i * 100);
  }
  assert.ok(last.events.length <= 8);
  assert.equal(last.events.length, 8);
  assert.equal(last.events.filter(e => e.kind === 'finish').length, 6);
  assert.ok(last.events.every(e => e.kind === 'finish' || e.kind === 'gate'));
});

check('студия: серверные результаты сопоставляются по sid, однофамильцы не путаются', () => {
  const pilots = [
    { id: 11, name: 'Иванов Иван' },
    { id: 22, name: 'Иванов Иван' },
  ];
  const sidByPilot = new Map([[11, 501], [22, 502]]);
  const nameBySid = new Map([[501, 'Иванов Иван'], [502, 'Иванов Иван']]);
  const srv = [
    { sid: 501, place: 2, done: true, failed: false, fin: 50, time: 50, prog: 40 },
    { sid: 502, place: 1, done: true, failed: false, fin: 45, time: 45, prog: 40 },
  ];
  const out = applyServerResults(pilots, srv, sidByPilot, nameBySid);
  assert.equal(out.length, 2);
  assert.equal(out[0].place, 1);
  assert.equal(out[0].id, 22, 'первое место (sid 502) — у борта 22');
  assert.equal(out[1].place, 2);
  assert.equal(out[1].id, 11, 'второе место (sid 501) — у борта 11');
  /* Без sid — прежний фолбэк по имени. */
  const fallback = applyServerResults(
    [{ id: 7, name: 'Аня' }],
    [{ sid: 900, place: 1, done: true, fin: 40, time: 40, prog: 40 }],
    new Map(),
    new Map([[900, 'Аня']]),
  );
  assert.equal(fallback[0].id, 7);
  assert.equal(fallback[0].place, 1);
});

check('повтор: gateTimesAt без утечки будущего, хвост сэмплов и метаданные кольца', () => {
  assert.deepEqual(gateTimesAt([100, 300, 600], 350), [100, 300]);
  assert.equal(gateTimesAt([100, 300], 50), null);
  assert.equal(gateTimesAt([], 100), null);
  assert.equal(gateTimesAt([100], 100).length, 1);
  const samples = [
    [0, 0, 0, 0, 0, 0, 0, 1, 1.5, -2, 0.25, 0.12],
    [100, 1, 0, 0, 0, 0, 0, 1, 2.5, -1, 0.5, 0.2],
  ];
  const ex = sampleExtrasAt(samples, 50, 500);
  assert.ok(ex);
  assert.equal(ex.ct, 0.12);
  assert.equal(ex.vx, 1.5);
  assert.equal(ex.lx, 0, 'без стиков — нейтраль');
  const stickSamples = [
    [0, 0, 0, 0, 0, 0, 0, 1, 1.5, -2, 0.25, 0.12, 0.256, -1.2, 0.5, 1],
  ];
  const sx = sampleExtrasAt(stickSamples, 0, 500);
  assert.ok(sx);
  assert.equal(sx.lx, 0.256);
  assert.equal(sx.ly, -1, 'стик клампится в −1…1');
  assert.equal(sx.rx, 0.5);
  assert.equal(sx.ry, 1);
  /* sampleSticksAt: запись повтора (base 12), кольцо задержки (base 11),
     отсутствие стиков в старых сэмплах — null, а не ложный нейтраль. */
  assert.deepEqual(sampleSticksAt(stickSamples, 0, 500, 12), { lx: 0.256, ly: -1, rx: 0.5, ry: 1 });
  assert.equal(sampleSticksAt(samples, 50, 500, 12), null, '12-элементный сэмпл без стиков');
  assert.equal(sampleSticksAt(samples.map(r => r.slice(0, 8)), 50, 500, 12), null, '8-элементный сэмпл без стиков');
  const ringSticks = [[0, 0, 0, 0, 0, 0, 0, 1, 3, 0, 1500, 0.1, -0.2, 0.3, -0.4]];
  assert.deepEqual(sampleSticksAt(ringSticks, 0, 500, 11), { lx: 0.1, ly: -0.2, rx: 0.3, ry: -0.4 });
  assert.equal(sampleSticksAt(ringSticks, 0, 500, 12), null, 'кольцевой сэмпл короткий для offset 12');
  const ring = [[0, 0, 0, 0, 0, 0, 0, 1, 3, 0, 1500]];
  const meta = sampleMetaAt(ring, 10, 500);
  assert.equal(meta.prog, 3);
  assert.equal(meta.timeMs, 1500);
  assert.equal(meta.done, false);
  assert.equal(sampleExtrasAt([[0, 0, 0, 0, 0, 0, 0, 1]], 0, 500), null);
  const ls = linkStatsFromIntervals([50, 50, 150, 50]);
  assert.ok(ls.loss > 0, 'пропуск пакета виден в loss');
  assert.ok(ls.jitter > 0);
});

check('студия: срочный фотофиниш пробивает minHold', () => {
  const p = (id, place, prog, z) => ({
    id, name: 'П' + id, place, prog, done: false, failed: false,
    x: 0, y: 1, z, speed: 5, alt: 2,
  });
  const snap = (pilots, clock) => ({
    running: true, phase: 'running', totalGates: 40, clockMs: clock, dataRev: 1, pilots,
  });
  const s = createStudioState();
  studioSetEnabled(s, true, 0);
  const first = studioStep(s, snap([p(1, 1, 10, 0), p(2, 2, 10, 10)], 5000), 1000);
  assert.equal(first.shot.kind, 'battle');
  const pf = studioStep(s, snap([p(1, 1, 39, 0), p(2, 2, 39, 8)], 5200), 1500);
  assert.equal(pf.shot.kind, 'gate');
  assert.equal(pf.shot.reason, 'photo-finish');
  assert.equal(pf.shot.urgent, true);
});

check('студия: секундная дуэль по gt (BD-03): Δt=4 с — не дуэль, Δt=0.4 с — дуэль', () => {
  const mk = (id, place, gt) => ({
    id, name: 'П' + id, place, prog: 5, gt,
    done: false, failed: false, x: 0, y: 1, z: 0, speed: 5, alt: 2,
  });
  const snap = (pilots) => ({
    running: true, phase: 'running', totalGates: 40, clockMs: 5000, pilots,
  });
  const sFar = createStudioState();
  studioSetEnabled(sFar, true, 0);
  const far = studioStep(sFar, snap([
    mk(1, 1, [1000, 2000, 3000, 4000, 5000]),
    mk(2, 2, [1000, 3000, 5000, 7000, 9000]),
  ]), 1000);
  assert.notEqual(far.shot.kind, 'battle');
  const sClose = createStudioState();
  studioSetEnabled(sClose, true, 0);
  const close = studioStep(sClose, snap([
    mk(1, 1, [1000, 2000, 3000, 4000, 5000]),
    mk(2, 2, [1000, 2000, 3000, 4000, 5400]),
  ]), 1000);
  assert.equal(close.shot.kind, 'battle');
  assert.ok(close.shot.gapS <= 0.41, 'gapS ' + close.shot.gapS);
  assert.ok(gatePaceMs([1000, 2000, 3000, 4000], 4) === 1000);
  assert.equal(pilotEta({ prog: 4, gt: [1000, 2000, 3000, 4000] }, 10, 5000).finishS, 6);
  assert.equal(sectorTimes([1000, 2000, 3000, 4000, 5000, 6000], 6).length, 3);
  assert.equal(pairTimeGap(mk(1,1,[1000,2000,3000,4000,5000]), mk(2,2,[1000,2000,3000,4000,5400])).gapS, 0.4);
});

check('студия: события start/duel/sector и DNS в серверных результатах', () => {
  const mk = (id, place, prog, gt) => ({
    id, name: 'П' + id, place, prog, gt,
    done: false, failed: false, x: 0, y: 1, z: 0, speed: 5, alt: 2,
  });
  const s = createStudioState();
  studioSetEnabled(s, true, 0);
  const snap = {
    running: true, phase: 'running', totalGates: 6, clockMs: 1000, pilots: [
      mk(1, 1, 4, [0, 1200, 2400, 3600]),
      mk(2, 2, 4, [0, 1000, 2000, 3700]),
    ],
  };
  const r = studioStep(s, snap, 1000);
  assert.ok(r.events.some(e => e.kind === 'start'));
  assert.ok(r.events.some(e => e.kind === 'duel'));
  const s2 = createStudioState();
  studioSetEnabled(s2, true, 0);
  studioStep(s2, {
    running: true, phase: 'running', totalGates: 6, clockMs: 5000, pilots: [
      mk(1, 1, 1, [1000]), mk(2, 2, 0, []),
    ],
  }, 1000);
  const r2 = studioStep(s2, {
    running: true, phase: 'running', totalGates: 6, clockMs: 5200, pilots: [
      mk(1, 1, 4, [1000, 2000, 3000, 4000]), mk(2, 2, 1, [1000]),
    ],
  }, 1200);
  assert.ok(r2.events.some(e => e.kind === 'gate' || e.kind === 'sector'));
  const out = applyServerResults(
    [{ id: 1, name: 'Аня' }],
    [{ sid: 501, place: 2, done: false, failed: true, dns: true, fin: null, time: 0, prog: 0 }],
    new Map([[1, 501]]),
    new Map([[501, 'Аня']]),
  );
  assert.equal(out[0].dns, true);
  assert.equal(out[0].failed, false);
});

check('студия: ручной TAKE любого плана и возврат авто при пропаже борта', () => {
  const p = (id, place, prog, z) => ({
    id, name: 'П' + id, place, prog, done: false, failed: false,
    x: 0, y: 1, z, speed: 5, alt: 2,
  });
  const snap = (pilots, clock) => ({
    running: true, phase: 'running', totalGates: 40, clockMs: clock, pilots,
  });
  const s = createStudioState();
  studioSetEnabled(s, true, 0);
  studioStep(s, snap([p(1, 1, 10, 0), p(2, 2, 10, 10)], 5000), 1000);
  studioManualShot(s, { key: 'chase:1', kind: 'chase', ids: ['1'], pilotId: '1', label: 'Погоня', reason: 'manual', score: 0 }, 1200, false);
  const taken = studioStep(s, snap([p(1, 1, 10, 0), p(2, 2, 10, 10)], 5200), 1500);
  assert.equal(taken.manual, true);
  assert.equal(taken.shot.kind, 'chase');
  const gone = studioStep(s, snap([p(2, 2, 10, 10)], 5400), 1600);
  assert.equal(gone.manual, false, 'исчезнувший борт возвращает авто');
  const resetEv = gone.events.find(e => e.kind === 'manual');
  assert.ok(resetEv, 'оператор видит событие о сбросе ручного выбора');
  assert.match(resetEv.text, /Ручной выбор сброшен/);
  assert.equal(resetEv.priority, EVENT_PRIORITY.manual);
  studioArmBit(s, 'battle', 1700);
  assert.equal(s.armedBit.bit, 'battle');
});

if (failed) {
  console.error(`\nFAILED: ${failed}`);
  process.exit(1);
}
console.log('\nOK: клиентская логика FPV, повтора и форматтеров.');
