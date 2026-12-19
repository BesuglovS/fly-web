#!/usr/bin/env node
/**
 * Браузеронезависимые проверки клиентской логики:
 *   node tools/test-client-logic.mjs
 */
import assert from 'node:assert/strict';
import { compassTicks, activeRaceTime } from '../public/fpv-utils.js';
import { escapeHtml, fmtSec, fmtTime } from '../public/ui-format.js';
import { elapsedFromServer, countdownFromDeadline, clockSkewSample, deadlineFromServer } from '../public/net-clock.js';
import { normalizeQuat, slerpQuat, sampleAt, replayDuration } from '../public/replay-player.js';
import { replayApiMode, replayListUrl, replayGetUrl, replayDownloadUrl, replayDownloadZipUrl, replayDeleteUrl } from '../public/replay-api.js';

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

if (failed) {
  console.error(`\nFAILED: ${failed}`);
  process.exit(1);
}
console.log('\nOK: клиентская логика FPV, повтора и форматтеров.');
