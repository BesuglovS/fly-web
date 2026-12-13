#!/usr/bin/env node
/**
 * Проверка описаний уровней и реестров трасс без сборки и зависимостей.
 *
 *   node tools/check-levels.mjs
 *
 * Что проверяется:
 *  - структура LEVELS в public/app.js (id, name, brief, start, gates, raceId,
 *    нормативы star3/star2/timeLimit, terrain, constraints, obstacles);
 *  - уникальность id и raceId;
 *  - сверка raceId с реестрами relay/server.js (RACES, COMP_TIMEOUT),
 *    server/lib/http.php (FLY_RACES), relay/results.js (RECORD_TRACKS)
 *    и картами названий (NET_RACE_NAMES, TRACK_NAMES);
 *  - совпадение чисел в тексте brief («Норматив — N с», «три звезды — до N с»)
 *    с полями star2/star3/timeLimit, чтобы подписи не расходились с физикой.
 *
 * Код возврата: 0 — ошибок нет, 1 — есть.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = process.argv[2]
  ? resolve(process.argv[2])
  : resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(resolve(ROOT, rel), 'utf8');

const app = read('public/app.js');
const errors = [];
const warnings = [];
const fail = (msg) => errors.push(msg);
const warn = (msg) => warnings.push(msg);

/* --- вырезаем сбалансированный фрагмент, пропуская строки и комментарии --- */
function scanBalanced(src, openIndex) {
  const open = src[openIndex];
  const close = open === '[' ? ']' : open === '{' ? '}' : ')';
  let depth = 0;
  let i = openIndex;
  while (i < src.length) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i);
      i = nl < 0 ? src.length : nl + 1;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end < 0 ? src.length : end + 2;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      const quote = c;
      i++;
      while (i < src.length) {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === quote) { i++; break; }
        i++;
      }
      continue;
    }
    if (c === open) depth++;
    else if (c === close) {
      depth--;
      if (depth === 0) return { start: openIndex, end: i + 1, text: src.slice(openIndex, i + 1) };
    }
    i++;
  }
  throw new Error(`не найден закрывающий ${close} от позиции ${openIndex}`);
}

/* --- объекты первого уровня вложенности внутри литерала массива --- */
function splitTopLevelObjects(arrayText) {
  const out = [];
  let i = 1; // после '['
  while (i < arrayText.length - 1) {
    const c = arrayText[i];
    if (c === '/' && arrayText[i + 1] === '/') {
      const nl = arrayText.indexOf('\n', i);
      i = nl < 0 ? arrayText.length : nl + 1;
      continue;
    }
    if (c === '/' && arrayText[i + 1] === '*') {
      const end = arrayText.indexOf('*/', i + 2);
      i = end < 0 ? arrayText.length : end + 2;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      const quote = c;
      i++;
      while (i < arrayText.length) {
        if (arrayText[i] === '\\') { i += 2; continue; }
        if (arrayText[i] === quote) { i++; break; }
        i++;
      }
      continue;
    }
    if (c === '{') {
      const obj = scanBalanced(arrayText, i);
      out.push(obj.text);
      i = obj.end;
      continue;
    }
    i++;
  }
  return out;
}

function markerIndex(src, marker) {
  const i = src.indexOf(marker);
  if (i < 0) throw new Error(`не найден маркер «${marker}»`);
  return i;
}

/* --- разбор LEVELS --- */
const levelsOpen = markerIndex(app, 'const LEVELS = [') + 'const LEVELS = '.length;
const levelsBlock = scanBalanced(app, levelsOpen);
const levelObjs = splitTopLevelObjects(levelsBlock.text);

const field = (obj, name) => {
  const m = new RegExp(`\\b${name}\\s*:\\s*([\\d.]+)`, 'm').exec(obj);
  return m ? Number(m[1]) : null;
};
const strField = (obj, name) => {
  const m = new RegExp(`\\b${name}\\s*:\\s*'((?:[^'\\\\]|\\\\.)*)'`, 'm').exec(obj);
  return m ? m[1] : null;
};

const KNOWN_TERRAIN = new Set([
  'forest', 'city', 'village', 'quarry', 'port', 'alpine',
  'metro', 'skyport', 'foundry', 'city17', 'ravenholm',
]);
const GATE_TYPES = ['ring', 'hover', 'heading', 'altitude', 'land'];

const levels = [];
for (const [i, obj] of levelObjs.entries()) {
  const lv = {
    index: i,
    id: strField(obj, 'id'),
    name: strField(obj, 'name'),
    brief: strField(obj, 'brief'),
    race: /\brace\s*:\s*true\b/.test(obj),
    raceId: strField(obj, 'raceId'),
    terrain: strField(obj, 'terrain'),
    atmosphere: strField(obj, 'atmosphere'),
    timeLimit: field(obj, 'timeLimit'),
    star3: field(obj, 'star3'),
    star2: field(obj, 'star2'),
    hasStart: /^\s*start\s*:/m.test(obj),
    hasGates: /^\s*gates\s*:/m.test(obj),
    literalGates: /^\s*gates\s*:\s*\[/m.test(obj),
    gateTypes: [...obj.matchAll(/\btype\s*:\s*'(ring|hover|heading|altitude|land)'/g)].map((m) => m[1]),
  };
  levels.push(lv);

  const at = `LEVELS[${i}]${lv.id ? ` (${lv.id})` : ''}`;
  if (!lv.id) fail(`${at}: нет id`);
  if (!lv.name) fail(`${at}: нет name`);
  if (!lv.brief) fail(`${at}: нет brief`);
  if (!lv.hasStart) fail(`${at}: нет start`);
  if (!lv.hasGates) fail(`${at}: нет gates`);
  if (lv.literalGates){
    if (!lv.gateTypes.length) fail(`${at}: gates[] без type`);
    for (const t of lv.gateTypes){
      if (!GATE_TYPES.includes(t)) fail(`${at}: неизвестный type «${t}»`);
    }
  }
  for (const k of ['timeLimit', 'star3', 'star2']){
    if (lv[k] != null && !(lv[k] > 0)) fail(`${at}: ${k} должен быть > 0`);
  }
  if (lv.star3 != null && lv.star2 != null && lv.star3 >= lv.star2){
    fail(`${at}: star3 (${lv.star3}) должен быть меньше star2 (${lv.star2})`);
  }
  if (lv.star2 != null && lv.timeLimit != null && lv.star2 >= lv.timeLimit){
    fail(`${at}: star2 (${lv.star2}) должен быть меньше timeLimit (${lv.timeLimit})`);
  }
  if (lv.race && !lv.raceId) fail(`${at}: для race нужен raceId`);
  if (!lv.race && lv.raceId) warn(`${at}: raceId у нетрассового уровня`);
  if (lv.terrain && !KNOWN_TERRAIN.has(lv.terrain)) fail(`${at}: неизвестный terrain «${lv.terrain}»`);

  /* числа в brief должны совпадать с полями */
  if (lv.brief){
    const limit = /Лимит\s*[—-]\s*(\d+(?:[.,]\d+)?)\s*с/.exec(lv.brief);
    const norm = /Норматив\s*[—-]\s*(\d+(?:[.,]\d+)?)\s*с/.exec(lv.brief);
    const stars = /три звезды\s*[—-]\s*до\s*(\d+(?:[.,]\d+)?)\s*с/.exec(lv.brief);
    const num = (m) => Number(String(m[1]).replace(',', '.'));
    if (limit && lv.timeLimit != null && num(limit) !== lv.timeLimit){
      fail(`${at}: в brief «Лимит ${num(limit)} с», а timeLimit ${lv.timeLimit}`);
    }
    if (norm && lv.star2 != null && num(norm) !== lv.star2){
      fail(`${at}: в brief «Норматив ${num(norm)} с», а star2 ${lv.star2}`);
    }
    if (norm && lv.star2 == null){
      warn(`${at}: в brief есть норматив, но нет star2`);
    }
    if (stars && lv.star3 != null && num(stars) !== lv.star3){
      fail(`${at}: в brief «три звезды ${num(stars)} с», а star3 ${lv.star3}`);
    }
  }
}

const ids = levels.map((l) => l.id).filter(Boolean);
const dupIds = ids.filter((id, i) => ids.indexOf(id) !== i);
for (const id of new Set(dupIds)) fail(`повтор id «${id}»`);

const raceIds = levels.filter((l) => l.race).map((l) => l.raceId).filter(Boolean);
const dupRaceIds = raceIds.filter((id, i) => raceIds.indexOf(id) !== i);
for (const id of new Set(dupRaceIds)) fail(`повтор raceId «${id}»`);

/* --- сверка с серверными/релейными реестрами --- */
function quotedArray(src, marker) {
  const at = markerIndex(src, marker);
  const open = src.indexOf('[', at);
  const block = scanBalanced(src, open);
  return [...block.text.matchAll(/'([^']+)'/g)].map((m) => m[1]);
}
function objectKeys(src, marker) {
  const at = markerIndex(src, marker);
  const open = src.indexOf('{', at);
  const block = scanBalanced(src, open);
  return [...block.text.matchAll(/(?:^|[,{\s])([A-Za-z_]\w*)\s*:/gm)].map((m) => m[1]);
}
function nameMapKeys(src, marker) {
  const at = markerIndex(src, marker);
  const open = src.indexOf('{', at);
  const block = scanBalanced(src, open);
  return [...block.text.matchAll(/(?:^|[,{\s])([a-z][\w]*)\s*:\s*'/gm)].map((m) => m[1]);
}

const registries = [];
function compareRegistry(label, list) {
  const got = new Set(list);
  const want = new Set(raceIds);
  for (const id of want) if (!got.has(id)) fail(`${label}: нет трассы «${id}»`);
  for (const id of got) if (!want.has(id)) fail(`${label}: лишняя трасса «${id}»`);
  registries.push(`${label} (${got.size})`);
}

try { compareRegistry('relay/server.js RACES', quotedArray(read('relay/server.js'), 'const RACES')); } catch (e) { fail(String(e.message || e)); }
try { compareRegistry('relay/server.js COMP_TIMEOUT', objectKeys(read('relay/server.js'), 'const COMP_TIMEOUT')); } catch (e) { fail(String(e.message || e)); }
try { compareRegistry('server/lib/http.php FLY_RACES', quotedArray(read('server/lib/http.php'), 'const FLY_RACES')); } catch (e) { fail(String(e.message || e)); }
try { compareRegistry('relay/results.js RECORD_TRACKS', quotedArray(read('relay/results.js'), 'const RECORD_TRACKS')); } catch (e) { fail(String(e.message || e)); }
try { compareRegistry('app.js NET_RACE_NAMES', nameMapKeys(app, 'const NET_RACE_NAMES')); } catch (e) { fail(String(e.message || e)); }
try { compareRegistry('records.js TRACK_NAMES', nameMapKeys(read('public/records.js'), 'const TRACK_NAMES')); } catch (e) { fail(String(e.message || e)); }
try { compareRegistry('results.js TRACK_NAMES', nameMapKeys(read('public/results.js'), 'const TRACK_NAMES')); } catch (e) { fail(String(e.message || e)); }
try { compareRegistry('results-admin.js TRACK_NAMES', nameMapKeys(read('public/results-admin.js'), 'const TRACK_NAMES')); } catch (e) { fail(String(e.message || e)); }

/* --- итог --- */
const lessonCount = levels.filter((l) => !l.race).length;
console.log(`Уровней: ${levels.length} (уроков ${lessonCount}, трасс ${raceIds.length})`);
console.log(`Реестры: ${registries.join(', ')}`);
if (warnings.length){
  console.log('\nПредупреждения:');
  for (const w of warnings) console.log('  • ' + w);
}
if (errors.length){
  console.error('\nОшибки:');
  for (const e of errors) console.error('  ✗ ' + e);
  process.exit(1);
}
console.log('\nOK: описания уровней и реестры согласованы.');
