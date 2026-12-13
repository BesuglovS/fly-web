#!/usr/bin/env node
/**
 * Браузеронезависимые проверки клиентской логики:
 *   node tools/test-client-logic.mjs
 */
import assert from 'node:assert/strict';
import { compassTicks, activeRaceTime } from '../public/fpv-utils.js';
import { escapeHtml, fmtSec, fmtTime } from '../public/ui-format.js';
import { elapsedFromServer, countdownFromDeadline, clockSkewSample, deadlineFromServer } from '../public/net-clock.js';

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

if (failed) {
  console.error(`\nFAILED: ${failed}`);
  process.exit(1);
}
console.log('\nOK: клиентская логика FPV и форматтеров.');
