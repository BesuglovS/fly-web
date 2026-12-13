#!/usr/bin/env node
/**
 * Проверка кодировки текстовых файлов проекта.
 *
 *   node tools/check-encoding.mjs
 *
 * Что ищет:
 *  - невалидный UTF-8 (файл сохранён в cp1251/ANSI);
 *  - «двойную перекодировку» — UTF-8, прочитанный как cp1251 и снова
 *    сохранённый в UTF-8. Так один раз уже сломались records.html /
 *    results.html / results-admin.html: браузер показывал «Р”РѕСЃРєР°».
 *
 * Код возврата: 0 — всё в порядке, 1 — найдены проблемы.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = process.argv[2] ? resolve(process.argv[2]) : resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TEXT_EXT = /\.(html|css|js|mjs|php|md|json|ps1|conf|txt|svg|ya?ml)$/i;
const SKIP_DIR = new Set(['.git', 'node_modules', 'data', 'dist']);
const SKIP_FILE = /^(three\.module\.min\.js|package-lock\.json|fly-relay\.zip)$/;

/* Двойная перекодировка: cp1251-байты 0x80–0xBF, показанные как кириллица.
   «Р°», «Рµ», «СЃ», «вЂ» и т.п. В обычном русском тексте таких пар нет. */
const DOUBLE_ENCODED = /(?:Р[°µѕЅєјїЃ‚ѓ„…†‡€‰Љ‹ЊЌЋЏђ‘’“”•–—™љ›њќћџ]|С[Ѓ‚ѓ„…†‡€‰Љ‹ЊЌЋЏђ‘’“”•–—™љ›њќћџ]|вЂ)/g;
const DOUBLE_LIMIT = 3;

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIR.has(name)) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (TEXT_EXT.test(name) && !SKIP_FILE.test(name)) out.push(p);
  }
  return out;
}

const SELF = fileURLToPath(import.meta.url);
const files = walk(ROOT).filter((file) => resolve(file) !== SELF);
const problems = [];
for (const file of files) {
  let buf;
  try {
    buf = readFileSync(file);
  } catch (err) {
    problems.push(`${file}: не читается (${err.message})`);
    continue;
  }
  let text = '';
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch (_) {
    problems.push(`${file}: невалидный UTF-8 (сохранён в другой кодировке?)`);
    continue;
  }
  const hits = (text.match(DOUBLE_ENCODED) || []).length;
  if (hits >= DOUBLE_LIMIT) {
    problems.push(`${file}: похоже на двойную перекодировку UTF-8→cp1251→UTF-8 (${hits} совпадений)`);
  }
}

if (problems.length) {
  console.error('Кодировка: найдены проблемы:\n  ' + problems.join('\n  '));
  process.exit(1);
}
console.log(`Кодировка: OK (${files.length} текстовых файлов, UTF-8 без двойной перекодировки).`);
