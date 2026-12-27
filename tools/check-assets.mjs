#!/usr/bin/env node
/**
 * Проверка пилотного набора GLB-ассетов без браузера:
 * манифест, наличие файлов, бюджеты размера/треугольников, корректность GLB,
 * отсутствие внешних URI и покрытие всех ключей паков.
 *
 *   node tools/check-assets.mjs
 */
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ASSETS = join(ROOT, 'public', 'assets');
const MODELS = join(ASSETS, 'models');
const problems = [];
const MAX_TOTAL = 16 * 1024 * 1024;
const MAX_FILE = 1400 * 1024;
const MAX_TRIS = 22000;

function checkGlb(file) {
  const buf = readFileSync(file);
  if (buf.length < 20) throw new Error('слишком короткий файл');
  if (buf.toString('ascii', 0, 4) !== 'glTF') throw new Error('нет сигнатуры glTF');
  const version = buf.readUInt32LE(4);
  const length = buf.readUInt32LE(8);
  if (version !== 2) throw new Error('версия glTF ' + version);
  if (length !== buf.length) throw new Error(`длина в заголовке ${length} != ${buf.length}`);
  const jsonLen = buf.readUInt32LE(12);
  const jsonType = buf.toString('ascii', 16, 20);
  if (jsonType !== 'JSON') throw new Error('первый чанк не JSON');
  const json = JSON.parse(buf.toString('utf8', 20, 20 + jsonLen));
  if (json.buffers?.some((b) => b.uri)) throw new Error('внешний buffer URI');
  if (json.images?.some((i) => i.uri)) throw new Error('внешняя текстура');
  let tris = 0;
  for (const mesh of json.meshes || []) {
    for (const prim of mesh.primitives || []) {
      if (prim.mode != null && prim.mode !== 4) continue;
      const acc = prim.indices != null ? json.accessors?.[prim.indices] : json.accessors?.[prim.attributes?.POSITION];
      if (acc?.count) tris += Math.floor(acc.count / 3);
    }
  }
  return { bytes: buf.length, tris, meshes: (json.meshes || []).length, materials: (json.materials || []).length };
}

try {
  const manifest = JSON.parse(readFileSync(join(ASSETS, 'manifest.json'), 'utf8'));
  const keys = Object.keys(manifest.assets || {});
  const files = new Set();
  let total = 0;
  for (const key of keys) {
    const meta = manifest.assets[key];
    if (!meta || !meta.file) { problems.push(`${key}: нет file в манифесте`); continue; }
    const file = join(ASSETS, meta.file);
    files.add(meta.file.replace(/\\/g, '/'));
    if (!existsSync(file)) { problems.push(`${key}: файл ${meta.file} отсутствует`); continue; }
    try {
      const info = checkGlb(file);
      total += info.bytes;
      if (info.bytes > MAX_FILE) problems.push(`${key}: ${(info.bytes / 1024).toFixed(0)} КБ > ${MAX_FILE / 1024} КБ`);
      if (info.tris > MAX_TRIS) problems.push(`${key}: ${info.tris} треугольников > ${MAX_TRIS}`);
      if (!info.tris) problems.push(`${key}: 0 треугольников`);
      if (Array.isArray(meta.base) && meta.base.length !== 3) problems.push(`${key}: base должен быть [w,h,d]`);
    } catch (err) {
      problems.push(`${key}: битый GLB (${err.message})`);
    }
  }
  for (const pack of Object.values(manifest.packs || {})) {
    for (const key of pack) if (!manifest.assets[key]) problems.push(`пак ссылается на неизвестный ассет ${key}`);
  }
  for (const f of readdirSync(MODELS)) {
    if (f.endsWith('.glb') && !files.has('models/' + f)) problems.push(`лишний GLB без манифеста: ${f}`);
  }
  if (total > MAX_TOTAL) problems.push(`общий размер ${(total / 1048576).toFixed(2)} МБ > ${MAX_TOTAL / 1048576} МБ`);
  if (!existsSync(join(ASSETS, 'LICENSES.md'))) problems.push('нет public/assets/LICENSES.md');
  if (problems.length) throw new Error(problems.join('; '));
  console.log(`OK: ассетов ${keys.length}, паков ${Object.keys(manifest.packs).length}, ${(total / 1048576).toFixed(2)} МБ, все GLB корректны и укладываются в бюджеты`);
} catch (err) {
  console.error('FAIL: ' + (err && err.message ? err.message : err));
  process.exitCode = 1;
}
