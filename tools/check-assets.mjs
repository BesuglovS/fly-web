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
const MAX_TOTAL = 20 * 1024 * 1024;
const MAX_FILE = 1400 * 1024;
const MAX_TRIS = 22000;
const MAX_TEX_PIXELS = 1024 * 1024;          // одна текстура ≤ 1024×1024
const MAX_TOTAL_TEX_PIXELS = 4 * 1024 * 1024; // суммарный бюджет на файл

function imageDims(buf) {
  if (!buf || buf.length < 24) return null;
  if (buf[0] === 0x89 && buf.toString('ascii', 1, 4) === 'PNG') {
    return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let off = 2;
    while (off + 4 <= buf.length) {
      if (buf[off] !== 0xff) { off++; continue; }
      const marker = buf[off + 1];
      if (marker === 0xd8 || marker === 0xd9) { off += 2; continue; }
      const len = buf.readUInt16BE(off + 2);
      if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
        if (off + 9 > buf.length) return null;
        return { h: buf.readUInt16BE(off + 5), w: buf.readUInt16BE(off + 7) };
      }
      off += 2 + Math.max(2, len);
    }
  }
  return null;
}

function checkImages(file, json, buf, key) {
  const images = Array.isArray(json.images) ? json.images : [];
  if (!images.length) return;
  const jsonLen = buf.readUInt32LE(12);
  const binChunk = 20 + jsonLen;
  const hasBin = binChunk + 8 <= buf.length && buf.toString('ascii', binChunk + 4, binChunk + 8) === 'BIN\0';
  const binStart = hasBin ? binChunk + 8 : -1;
  let totalPixels = 0;
  for (const img of images) {
    let bytes = null;
    if (img.uri && /^data:/i.test(String(img.uri))) {
      const b64 = String(img.uri).split(',')[1] || '';
      try { bytes = Buffer.from(b64, 'base64'); } catch (_) { bytes = null; }
    } else if (img.bufferView != null && hasBin) {
      const bv = json.bufferViews?.[img.bufferView];
      if (bv) {
        const start = binStart + (Number(bv.byteOffset) || 0);
        const len = Number(bv.byteLength) || 0;
        if (start >= 0 && start + len <= buf.length) bytes = buf.subarray(start, start + len);
      }
    }
    if (!bytes) continue;
    const dims = imageDims(bytes);
    if (!dims || !(dims.w > 0 && dims.h > 0)) continue;
    const px = dims.w * dims.h;
    if (px > MAX_TEX_PIXELS) {
      throw new Error(`${key}: текстура ${dims.w}×${dims.h} больше ${Math.round(Math.sqrt(MAX_TEX_PIXELS))}²`);
    }
    totalPixels += px;
    if (totalPixels > MAX_TOTAL_TEX_PIXELS) {
      throw new Error(`${key}: суммарный бюджет текстур превышен (${totalPixels} px)`);
    }
  }
}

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
  const external = (uri) => !!uri && !/^data:/i.test(String(uri));
  if (json.buffers?.some((b) => external(b.uri))) throw new Error('внешний buffer URI');
  if (json.images?.some((i) => external(i.uri))) throw new Error('внешняя текстура');
  checkImages(file, json, buf, file);
  let tris = 0;
  for (const mesh of json.meshes || []) {
    for (const prim of mesh.primitives || []) {
      if (prim.mode != null && ![4, 5, 6].includes(prim.mode)) continue;
      const acc = prim.indices != null ? json.accessors?.[prim.indices] : json.accessors?.[prim.attributes?.POSITION];
      const count = Number(acc?.count) || 0;
      if (!count) continue;
      if (prim.mode === 5 || prim.mode === 6) tris += Math.max(0, count - 2);
      else tris += Math.floor(count / 3);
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
