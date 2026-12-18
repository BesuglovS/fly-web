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
  const briefGates = /(\d+)\s+ворот/.exec((lv.name || '') + ' ' + (lv.brief || ''));
  lv.gateCount = lv.literalGates
    ? lv.gateTypes.length
    : (briefGates ? Number(briefGates[1]) : null);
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
/* Единый реестр названий трасс (public/tracks.js) — вместо четырёх копий. */
try { compareRegistry('tracks.js TRACKS', nameMapKeys(read('public/tracks.js'), 'const TRACKS')); } catch (e) { fail(String(e.message || e)); }

/* --- модели БПЛА: DRONE_MODELS (app.js) — единый справочник --- */
let appDroneIds = [];
const appDroneNames = {};
try {
  const at = app.indexOf('const DRONE_MODELS = [');
  const open = app.indexOf('[', at);
  const block = scanBalanced(app, open).text;
  for (const obj of splitTopLevelObjects(block)) {
    const idm = /\bid\s*:\s*'([^']+)'/.exec(obj);
    const nm = /\bname\s*:\s*'([^']+)'/.exec(obj);
    if (idm) {
      appDroneIds.push(idm[1]);
      if (nm) appDroneNames[idm[1]] = nm[1];
    }
  }
} catch (e) { fail('DRONE_MODELS: ' + String(e.message || e)); }
function compareDroneRegistry(label, list) {
  const got = new Set(list);
  const want = new Set(appDroneIds);
  for (const id of want) if (!got.has(id)) fail(`${label}: нет модели «${id}»`);
  for (const id of got) if (!want.has(id)) fail(`${label}: лишняя модель «${id}»`);
  registries.push(`${label} (${got.size})`);
}
try { compareDroneRegistry('relay/server.js DRONES', quotedArray(read('relay/server.js'), 'const DRONES')); } catch (e) { fail(String(e.message || e)); }
try { compareDroneRegistry('relay/results.js RECORD_DRONES', quotedArray(read('relay/results.js'), 'const RECORD_DRONES')); } catch (e) { fail(String(e.message || e)); }
try { compareDroneRegistry('server/lib/http.php FLY_DRONES', quotedArray(read('server/lib/http.php'), 'const FLY_DRONES')); } catch (e) { fail(String(e.message || e)); }
try {
  const src = read('public/drones.js');
  const at = src.indexOf('export const DRONES =');
  const open = src.indexOf('{', at);
  const block = scanBalanced(src, open).text;
  const entries = {};
  for (const m of block.matchAll(/(\w+)\s*:\s*'([^']+)'/g)) entries[m[1]] = m[2];
  compareDroneRegistry('drones.js DRONES', Object.keys(entries));
  for (const [id, name] of Object.entries(entries)) {
    if (appDroneNames[id] && appDroneNames[id] !== name) {
      fail(`drones.js DRONES: название ${id}="${name}", а в app.js "${appDroneNames[id]}"`);
    }
  }
} catch (e) { fail(String(e.message || e)); }

/* --- параметры сборки: моторы/винты/аккумуляторы --- */
function appOptionIds(marker) {
  const at = app.indexOf(marker);
  const open = app.indexOf('[', at);
  const block = scanBalanced(app, open).text;
  const ids = [];
  for (const obj of splitTopLevelObjects(block)) {
    const m = /\bid\s*:\s*'([^']+)'/.exec(obj);
    if (m) ids.push(m[1]);
  }
  return ids;
}
function compareOptionRegistry(label, list, want) {
  const got = new Set(list);
  const wantSet = new Set(want);
  for (const id of wantSet) if (!got.has(id)) fail(`${label}: нет параметра «${id}»`);
  for (const id of got) if (!wantSet.has(id)) fail(`${label}: лишний параметр «${id}»`);
  registries.push(`${label} (${got.size})`);
}
function mapKeysFromBlock(src, marker) {
  const at = src.indexOf(marker);
  const open = src.indexOf('{', at);
  const block = scanBalanced(src, open).text;
  return [...block.matchAll(/'([^']+)'\s*:\s*'/g)].map((m) => m[1]);
}
try {
  const droneSrc = read('public/drones.js');
  const groups = [
    ['MOTOR_OPTS', 'const MOTOR_OPTS = [', 'MOTORS'],
    ['PROP_OPTS', 'const PROP_OPTS = [', 'PROPS'],
    ['BATTERY_OPTS', 'const BATTERY_OPTS = [', 'BATTERIES'],
  ];
  for (const [appMarker, appFull, mapName] of groups) {
    const ids = appOptionIds(appFull);
    compareOptionRegistry(`drones.js ${mapName}`, mapKeysFromBlock(droneSrc, `export const ${mapName} =`), ids);
    compareOptionRegistry('relay/server.js ' + mapName, quotedArray(read('relay/server.js'), 'const ' + mapName), ids);
    compareOptionRegistry('relay/results.js RECORD_' + mapName, quotedArray(read('relay/results.js'), 'const RECORD_' + mapName), ids);
    compareOptionRegistry('server/lib/http.php FLY_' + mapName, quotedArray(read('server/lib/http.php'), 'const FLY_' + mapName), ids);
  }
} catch (e) { fail(String(e.message || e)); }

/* --- нормативы трасс на сервере и на релее (star3/star2/timeLimit) ---
   Сервер сам проверяет время и считает звёзды, поэтому его копия нормативов
   обязана совпадать с LEVELS — иначе честный результат отвергается. */
function limBlock(src, marker){
  const at = markerIndex(src, marker);
  /* PHP-константа — массив `[`, JS-объект — `{`: берём ближайшую скобку. */
  const a = src.indexOf('[', at);
  const b = src.indexOf('{', at);
  const open = (a >= 0 && (b < 0 || a < b)) ? a : b;
  return scanBalanced(src, open).text;
}
function compareLimits(label, parsed){
  const byTrack = new Map(levels.filter((l) => l.race && l.raceId).map((l) => [l.raceId, l]));
  for (const [track, lim] of parsed){
    const lv = byTrack.get(track);
    if (!lv) { fail(`${label}: лишняя трасса «${track}»`); continue; }
    for (const k of ['star3', 'star2', 'timeLimit', 'gates']){
      const want = k === 'gates' ? lv.gateCount : lv[k];
      if (want == null) { fail(`${label}/${track}: в LEVELS нет ${k}`); continue; }
      if (Number(lim[k]) !== Number(want)) {
        fail(`${label}/${track}: ${k}=${lim[k]}, а в LEVELS ${want}`);
      }
    }
  }
  for (const track of byTrack.keys()){
    if (!parsed.has(track)) fail(`${label}: нет трассы «${track}»`);
  }
}
try {
  const block = limBlock(read('relay/results.js'), 'const RACE_LIMITS');
  const parsed = new Map();
  for (const m of block.matchAll(/([a-z0-9]+)\s*:\s*\{\s*star3\s*:\s*([\d.]+)\s*,\s*star2\s*:\s*([\d.]+)\s*,\s*timeLimit\s*:\s*([\d.]+)\s*,\s*gates\s*:\s*([\d.]+)\s*\}/g)){
    parsed.set(m[1], {
      star3: Number(m[2]), star2: Number(m[3]),
      timeLimit: Number(m[4]), gates: Number(m[5]),
    });
  }
  compareLimits('relay/results.js RACE_LIMITS', parsed);
  registries.push(`RACE_LIMITS (${parsed.size})`);
} catch (e) { fail(String(e.message || e)); }
try {
  const block = limBlock(read('server/lib/http.php'), 'const FLY_RACE_LIMITS');
  const parsed = new Map();
  for (const m of block.matchAll(/'([a-z0-9]+)'\s*=>\s*\[\s*'star3'\s*=>\s*([\d.]+)\s*,\s*'star2'\s*=>\s*([\d.]+)\s*,\s*'timeLimit'\s*=>\s*([\d.]+)\s*,\s*'gates'\s*=>\s*([\d.]+)\s*\]/g)){
    parsed.set(m[1], {
      star3: Number(m[2]), star2: Number(m[3]),
      timeLimit: Number(m[4]), gates: Number(m[5]),
    });
  }
  compareLimits('server/lib/http.php FLY_RACE_LIMITS', parsed);
  registries.push(`FLY_RACE_LIMITS (${parsed.size})`);
} catch (e) { fail(String(e.message || e)); }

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
