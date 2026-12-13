#!/usr/bin/env node
/**
 * Проверка public/fly-relay.zip по полному манифесту + SHA256.
 *
 *   node tools/check-relay-zip.mjs
 *   node tools/check-relay-zip.mjs --root . --zip public/fly-relay.zip
 *
 * Что проверяется (стандартными средствами Node, без распаковки во временный
 * каталог и без зависимостей — важно для CI и машин без bsdtar):
 *
 *  1. Архив читается и содержит обязательные файлы: страницы public/,
 *     relay/server.js, relay/results.js, package.json, package-lock.json,
 *     purge-old-results.js, README и СOБРАННЫЙ relay/node_modules/ws — без него
 *     распакованный релей не запустится без `npm install`.
 *  2. Версия bundled `ws` совпадает с `relay/package-lock.json` и удовлетворяет
 *     диапазону из `relay/package.json` (ловит забытый `npm ci` после обновления
 *     зависимости, из-за которого в ZIP осталась уязвимая 8.22.0).
 *  3. Полный манифест: каждый файл `public/**` (кроме самого ZIP) и `relay/**`
 *     (кроме `relay/data/**` и `relay/test/**`) присутствует в архиве с тем же
 *     SHA256; в архиве нет лишних файлов вне этого набора.
 *
 * Полное сравнение `relay/node_modules/**` требует установленных зависимостей
 * (`cd relay && npm ci --omit=dev` или `npm install`). Если их нет, сравнение
 * пропускается с предупреждением, но обязательные файлы ws и версии всё равно
 * проверяются.
 *
 * Код возврата: 0 — архив актуален, 1 — устарел/повреждён/не найден.
 */
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF_DIR = dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root') out.root = argv[++i];
    else if (a === '--zip') out.zip = argv[++i];
    else if (a === '--help' || a === '-h') out.help = true;
    else {
      console.error(`Неизвестный аргумент: ${a}`);
      process.exit(2);
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log('Использование: node tools/check-relay-zip.mjs [--root <каталог>] [--zip <файл>]');
  process.exit(0);
}

const ROOT = args.root ? resolve(args.root) : resolve(SELF_DIR, '..');
const ZIP = args.zip ? resolve(args.zip) : join(ROOT, 'public', 'fly-relay.zip');

const EXCLUDE = [
  'public/fly-relay.zip',
  'relay/node_modules/.package-lock.json',
  /^relay\/data\//,
  /^relay\/test\//,
];

/* Сравнение игнорирует CRLF/LF: ZIP собирается на Windows из рабочего дерева
   (CRLF), а CI проверяет его из git-чекаута на Linux (LF). Байтовые различия
   только в переводах строк не должны считаться устаревшим архивом. */
const TEXT_EXT = /\.(html|css|js|mjs|php|md|json|ps1|conf|txt|svg|ya?ml)$/i;

/* Обязательные файлы: архив должен запускаться без `npm install`, поэтому
   bundled ws входит в минимум наравне со статикой и сервером релея. */
const REQUIRED = [
  'public/index.html',
  'public/app.js',
  'public/style.css',
  'public/three.module.min.js',
  'public/tracks.js',
  'public/ui-format.js',
  'public/fpv-utils.js',
  'public/net-clock.js',
  'public/records.html',
  'public/records.js',
  'public/records.css',
  'public/results.html',
  'public/results.js',
  'public/results.css',
  'public/results-admin.html',
  'public/results-admin.js',
  'public/results-admin.css',
  'public/pair-race.html',
  'public/pair-race.css',
  'public/station.html',
  'public/station.js',
  'public/favicon.svg',
  'public/favicon.ico',
  'public/academy-logo.png',
  'public/api/signal/_bootstrap.php',
  'relay/server.js',
  'relay/supervisor.js',
  'relay/results.js',
  'relay/package.json',
  'relay/package-lock.json',
  'relay/purge-old-results.js',
  'relay/README.md',
  'relay/node_modules/ws/package.json',
  'relay/node_modules/ws/index.js',
  'relay/node_modules/ws/wrapper.mjs',
];

function fail(message, details = []) {
  console.error(`[STALE] ${message}`);
  for (const line of details) console.error(`  ${line}`);
  if (!message.includes('Пересоберите')) {
    console.error('  Пересоберите: .\\tools\\build-relay-zip.ps1  (Windows PowerShell)');
  }
  process.exit(1);
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function normalizeText(name, buf) {
  if (!TEXT_EXT.test(name)) return buf;
  const text = buf.toString('latin1');
  if (text.indexOf('\r') < 0) return buf;
  return Buffer.from(text.replace(/\r\n?/g, '\n'), 'latin1');
}

function contentHash(name, buf) {
  return sha256(normalizeText(name, buf));
}

function normalizeName(name) {
  return name.replace(/\\/g, '/').replace(/^\.\//, '');
}

/** Читает ZIP через central directory; поддержаны stored (0) и deflate (8). */
function readZip(buf) {
  if (buf.length < 22 || buf.readUInt32LE(0) !== 0x04034b50) {
    throw new Error('это не ZIP-файл (нет локального заголовка)');
  }
  const minEocd = Math.max(0, buf.length - 65557);
  let eocd = -1;
  for (let i = buf.length - 22; i >= minEocd; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('не найден конец central directory (EOCD)');

  const count = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff) {
    throw new Error('ZIP64 не поддерживается проверкой — пересоберите архив без ZIP64');
  }

  const entries = new Map();
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) {
      throw new Error(`повреждён central directory (запись ${i + 1})`);
    }
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const uncompSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = normalizeName(buf.toString('utf8', p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith('/')) continue; // каталог
    if (flags & 0x1) throw new Error(`архив зашифрован (${name})`);
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) {
      throw new Error('ZIP64 не поддерживается проверкой — пересоберите архив без ZIP64');
    }

    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`повреждён локальный заголовок (${name})`);
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buf.length) throw new Error(`обрезаны данные (${name})`);
    const raw = buf.subarray(dataStart, dataEnd);

    let data;
    if (method === 0) data = raw;
    else if (method === 8) data = inflateRawSync(raw);
    else throw new Error(`метод сжатия ${method} не поддержан (${name})`);

    if (data.length !== uncompSize) {
      throw new Error(`размер после распаковки не совпал (${name})`);
    }
    entries.set(name, { hash: contentHash(name, data), size: data.length, data });
  }
  return entries;
}

function walkFiles(dir, relPrefix, out) {
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    const rel = `${relPrefix}/${name}`;
    if (EXCLUDE.some((rule) => (rule instanceof RegExp ? rule.test(rel) : rule === rel))) continue;
    const st = statSync(abs);
    if (st.isDirectory()) walkFiles(abs, rel, out);
    else if (st.isFile()) out.push({ abs, rel });
  }
}

function versionParts(version) {
  return String(version)
    .split(/[.+-]/)
    .slice(0, 3)
    .map((part) => Number.parseInt(part, 10) || 0);
}

function compareVersions(a, b) {
  const pa = versionParts(a);
  const pb = versionParts(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

/* ─── 1. Чтение архива ─────────────────────────────────────────── */
if (!existsSync(ZIP)) {
  fail(`архив не найден: ${ZIP}`);
}
let archive;
try {
  archive = readZip(readFileSync(ZIP));
} catch (err) {
  fail(`не читается ${ZIP}: ${err.message}`);
}
if (archive.size === 0) fail('архив пуст');

const problems = [];
const missingRequired = REQUIRED.filter((rel) => !archive.has(rel));
if (missingRequired.length) {
  problems.push(`нет обязательных файлов (${missingRequired.length}): ${missingRequired.join(', ')}`);
}

/* ─── 2. Версия bundled ws ─────────────────────────────────────── */
const lockFile = join(ROOT, 'relay', 'package-lock.json');
const pkgFile = join(ROOT, 'relay', 'package.json');
let lockWsVersion = null;
let declaredWs = null;
try {
  lockWsVersion = JSON.parse(readFileSync(lockFile, 'utf8'))?.packages?.['node_modules/ws']?.version || null;
} catch (_) {
  problems.push('не читается relay/package-lock.json');
}
try {
  declaredWs = JSON.parse(readFileSync(pkgFile, 'utf8'))?.dependencies?.ws || null;
} catch (_) {
  problems.push('не читается relay/package.json');
}

const zipWsEntry = archive.get('relay/node_modules/ws/package.json');
let zipWsVersion = null;
if (zipWsEntry) {
  try {
    zipWsVersion = JSON.parse(zipWsEntry.data.toString('utf8')).version || null;
  } catch (_) {
    problems.push('relay/node_modules/ws/package.json в архиве повреждён');
  }
}
if (zipWsVersion && lockWsVersion && zipWsVersion !== lockWsVersion) {
  problems.push(`в архиве ws ${zipWsVersion}, в package-lock ${lockWsVersion} — архив устарел`);
}
if (zipWsVersion && declaredWs) {
  const range = declaredWs.trim().replace(/^[\^~]|^>=|^>|^=/, '').trim();
  if (compareVersions(zipWsVersion, range) < 0) {
    problems.push(`в архиве ws ${zipWsVersion}, а package.json требует ${declaredWs}`);
  }
}

/* ─── 3. Полный манифест ───────────────────────────────────────── */
const localFiles = [];
walkFiles(join(ROOT, 'public'), 'public', localFiles);
walkFiles(join(ROOT, 'relay'), 'relay', localFiles);

const haveInstalledWs = existsSync(join(ROOT, 'relay', 'node_modules', 'ws', 'package.json'));
const skippedModules = [];
const expected = new Map();
for (const { abs, rel } of localFiles) {
  if (!haveInstalledWs && rel.startsWith('relay/node_modules/')) {
    skippedModules.push(rel);
    continue;
  }
  expected.set(rel, contentHash(rel, readFileSync(abs)));
}

const missing = [];
const differing = [];
for (const [rel, hash] of expected) {
  if (!archive.has(rel)) missing.push(rel);
  else if (archive.get(rel).hash !== hash) differing.push(rel);
}

const extra = [];
let unverifiedModules = 0;
for (const rel of archive.keys()) {
  if (expected.has(rel)) continue;
  if (!haveInstalledWs && rel.startsWith('relay/node_modules/')) {
    unverifiedModules += 1;
    continue;
  }
  extra.push(rel);
}

if (missing.length) {
  problems.push(`нет в архиве (${missing.length}): ${missing.slice(0, 20).join(', ')}${missing.length > 20 ? ', …' : ''}`);
}
if (differing.length) {
  problems.push(`отличается SHA256 (${differing.length}): ${differing.slice(0, 20).join(', ')}${differing.length > 20 ? ', …' : ''}`);
}
if (extra.length) {
  problems.push(`лишнее в архиве (${extra.length}): ${extra.slice(0, 20).join(', ')}${extra.length > 20 ? ', …' : ''}`);
}

if (problems.length) {
  fail('fly-relay.zip устарел или повреждён', problems);
}

const moduleNote = haveInstalledWs
  ? `зависимости сверены по полному манифесту (${archive.size} файлов)`
  : `сверено ${expected.size} файлов; relay/node_modules не установлен — ` +
    `${unverifiedModules || skippedModules.length} файлов зависимостей не сверялись (нужен \`npm ci --omit=dev\` в relay/)`;
console.log(`[OK] fly-relay.zip актуален: ws ${zipWsVersion || '?'}, ${moduleNote}.`);
