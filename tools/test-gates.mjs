#!/usr/bin/env node
/**
 * Проверка зачёта ворот (ringCrossed) на реальном коде из public/app.js.
 *
 *   node tools/test-gates.mjs
 *
 * Сценарии: пролёт через центр, зависание перед рамой, пролёт рядом,
 * «туннель» на высокой скорости (два кадра далеко друг от друга),
 * проход мимо на большой скорости.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const src = readFileSync(resolve(ROOT, 'public/app.js'), 'utf8');

function scanBalanced(text, openIndex) {
  let depth = 0;
  for (let i = openIndex; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}') {
      depth--;
      if (depth === 0) return text.slice(openIndex, i + 1);
    }
  }
  throw new Error('не найден конец функции ringCrossed');
}

const at = src.indexOf('function ringCrossed(');
if (at < 0) {
  console.error('✗ в public/app.js нет ringCrossed');
  process.exit(1);
}
const open = src.indexOf('{', at);
const body = scanBalanced(src, open);
const decl = src.slice(at, open) + body;   /* «function ringCrossed(g) { … }» */
const state = { pos: { x: 0, y: 0, z: 0 } };
const ringCrossed = new Function('state', decl + '; return ringCrossed;')(state);

let failed = 0;
const check = (name, got, want) => {
  if (got !== want) {
    failed++;
    console.error(`✗ ${name}: получено ${got}, ожидалось ${want}`);
  } else {
    console.log(`✓ ${name}`);
  }
};

/** Ворота в начале координат, плоскость ZY (нормаль +X). */
function gate(opts) {
  return Object.assign({ pos: [0, 5, 0], r: 2.9, faceYaw: Math.PI / 2 }, opts || {});
}

const run = (g, points) => {
  let done = false;
  for (const [x, y, z] of points) {
    state.pos = { x, y, z };
    if (ringCrossed(g)) done = true;
  }
  return done;
};

/* 1. Прямой пролёт через центр: 3 кадра снаружи → внутри → снаружи. */
check('пролёт через центр', run(gate(), [[-6, 5, 0], [-1, 5, 0], [1.2, 5, 0]]), true);

/* 2. Зависание перед рамой (внутри старой сферы, но плоскость не пересечена). */
check('зависание перед рамой', run(gate(), [[1.5, 5, 0], [1.2, 5, 0], [1.4, 5, 0]]), false);

/* 3. Пролёт рядом с рамой: плоскость пересечена, но мимо проёма. */
check('пролёт мимо (сбоку)', run(gate(), [[-6, 5, 6], [0, 5, 6], [6, 5, 6]]), false);
check('пролёт мимо (сверху)', run(gate(), [[-6, 9.5, 0], [0, 9.5, 0], [6, 9.5, 0]]), false);

/* 4. «Туннель»: между кадрами 20 м — точка пересечения всё равно в проёме. */
check('высокая скорость, центр', run(gate(), [[-11, 5, 0], [11, 5, 0]]), true);

/* 5. То же, но траектория проходит мимо: интерполяция даёт смещение. */
check('высокая скорость, мимо', run(gate(), [[-11, 5, 7], [11, 5, 7]]), false);

/* 6. Гоночная квадратная рама: угол 2.8/2.8 при r = 2.9 засчитывается,
      а круглое кольцо в той же точке — нет (угол вне окружности). */
const square = gate({ raceGate: true });
const round = gate();
check('квадратная рама: угол', run(square, [[-6, 7.8, 2.8], [6, 7.8, 2.8]]), true);
check('круглое кольцо: угол', run(round, [[-6, 7.8, 2.8], [6, 7.8, 2.8]]), false);

/* 7. Пересечение засчитывается только в прямом направлении; обратный
   пролёт (облёт и возврат задним ходом) не засчитывается. */
const g7 = gate();
state.pos = { x: -3, y: 5, z: 0 };
check('первый кадр — только запоминаем', ringCrossed(g7), false);
state.pos = { x: 3, y: 5, z: 0 };
check('прямое пересечение засчитано', ringCrossed(g7), true);
state.pos = { x: 2, y: 5, z: 0 };
check('внутри проёма повторно не засчитывается', ringCrossed(g7), false);
state.pos = { x: -2, y: 5, z: 0 };
check('обратный проход не засчитан', ringCrossed(g7), false);
state.pos = { x: 3, y: 5, z: 0 };
check('повторный прямой проход засчитан', ringCrossed(g7), true);
const g7back = gate();
state.pos = { x: 3, y: 5, z: 0 };
ringCrossed(g7back);
state.pos = { x: -3, y: 5, z: 0 };
check('старт из положительной полуплоскости назад — не зачёт', ringCrossed(g7back), false);

/* 8. Телепорт (спавн/перестановка) не должен засчитывать ворота. */
const g8 = gate();
state.pos = { x: -100, y: 5, z: 0 };
ringCrossed(g8);
state.pos = { x: 100, y: 5, z: 0 };
check('телепорт через плоскость — не зачёт', ringCrossed(g8), false);

if (failed) {
  console.error(`\nПровалено проверок: ${failed}`);
  process.exit(1);
}
console.log('\nOK: зачёт ворот по плоскости работает как задумано.');
