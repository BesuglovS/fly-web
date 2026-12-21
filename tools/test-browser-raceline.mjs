#!/usr/bin/env node
/**
 * Браузерный smoke идеальной гоночной линии: Chrome загружает страницу
 * (?debug), по очереди открывает все 15 гоночных трасс и проверяет, что
 * для каждой построена линия (2 трубки) и что геометрия конечна.
 * Без Chrome тест пропускается (код 0).
 *
 *   node tools/test-browser-raceline.mjs
 *   CHROME_BIN=/usr/bin/google-chrome node tools/test-browser-raceline.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from '../relay/node_modules/ws/wrapper.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const chrome = [
  process.env.CHROME_BIN,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean).find((p) => existsSync(p));
if (!chrome) {
  console.log('SKIP: Chrome/Chromium не найден (укажите CHROME_BIN)');
  process.exit(0);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const relayPort = 19400 + Math.floor(Math.random() * 200);
const cdpPort = 19600 + Math.floor(Math.random() * 200);
const dataDir = mkdtempSync(join(tmpdir(), 'fly-raceline-relay-'));
const profile = mkdtempSync(join(tmpdir(), 'fly-raceline-chrome-'));
let relay = null;
let browser = null;
let cdp = null;

async function waitHttp(url, attempts = 40) {
  for (let i = 0; i < attempts; i++) {
    try { if ((await fetch(url)).ok) return true; } catch (_) {}
    await sleep(150);
  }
  return false;
}

async function openPage() {
  for (let i = 0; i < 50; i++) {
    await sleep(120);
    try {
      const tabs = await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json();
      const page = tabs.find((t) => t.type === 'page');
      if (page) return page;
    } catch (_) {}
  }
  throw new Error('CDP не поднялся');
}

const cdpState = { id: 0, pending: new Map(), exceptions: [] };
async function cdpCall(method, params) {
  return new Promise((resolveCall, reject) => {
    const id = ++cdpState.id;
    cdpState.pending.set(id, { resolve: resolveCall, reject });
    cdp.send(JSON.stringify({ id, method, params: params || {} }));
  });
}

try {
  relay = spawn(process.execPath, [join(ROOT, 'relay', 'server.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(relayPort),
      FLY_DATA_DIR: dataDir,
      FLY_SYNC_TOKEN: '',
      FLY_SYNC_URL: '',
      FLY_EXPORT_TOKEN: '',
    },
    stdio: 'ignore',
  });
  if (!(await waitHttp(`http://127.0.0.1:${relayPort}/healthz`))) throw new Error('релей не запустился');

  browser = spawn(chrome, [
    '--headless=new', '--disable-gpu', '--enable-unsafe-swiftshader',
    '--no-first-run', '--no-default-browser-check',
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${profile}`,
    `http://127.0.0.1:${relayPort}/?debug`,
  ], { stdio: 'ignore' });

  const page = await openPage();
  cdp = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolveOpen, reject) => {
    cdp.once('open', resolveOpen);
    cdp.once('error', reject);
  });
  cdp.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(String(raw)); } catch (_) { return; }
    if (msg.method === 'Runtime.exceptionThrown') cdpState.exceptions.push(msg.params.exceptionDetails);
    const pending = msg.id && cdpState.pending.get(msg.id);
    if (pending) {
      cdpState.pending.delete(msg.id);
      pending.resolve(msg);
    }
  });
  await cdpCall('Runtime.enable', {});
  await sleep(2200);

  const expr = `(() => { try {
    if (!window.flyLevels || !window.flyLoadLevel || !window.flyDebugRaceLine) {
      return { ok:false, error:'debug hooks missing' };
    }
    const races = window.flyLevels.filter(l => l.race);
    const out = [];
    for (const lv of races) {
      window.flyLoadLevel(lv.raceId || lv.id);
      const info = window.flyDebugRaceLine();
      out.push(info);
    }
    return { ok:true, tracks:races.length, out };
  } catch (e) { return { ok:false, error:String(e && (e.stack || e)) }; } })()`;
  const res = await cdpCall('Runtime.evaluate', { expression: expr, returnByValue: true });
  const value = res.result?.result?.value;
  if (!value || !value.ok) throw new Error('не удалось собрать линии: ' + JSON.stringify(value));
  const problems = [];
  for (const info of value.out) {
    if (!info.race) { problems.push(`${info.id}: не гоночная трасса`); continue; }
    if (info.tubes < 2) problems.push(`${info.id}: трубок линии ${info.tubes}`);
    if (info.hasCurve) continue;
    if (!(info.points >= 20)) problems.push(`${info.id}: мало точек (${info.points})`);
    if (!info.finite) problems.push(`${info.id}: нечисловые координаты`);
    if (!(info.length > 0) || !(info.lapTime > 0)) problems.push(`${info.id}: нет длины/времени`);
    if (!(info.maxSpeed > 0 && info.maxSpeed <= 10.5 + 1e-6)) problems.push(`${info.id}: скорость ${info.maxSpeed}`);
    if (info.blocked > 0) problems.push(`${info.id}: точек в препятствиях/ниже рельефа ${info.blocked}`);
  }
  if (value.tracks !== 15) problems.push(`гоночных трасс ${value.tracks}, ожидалось 15`);
  if (cdpState.exceptions.length) {
    problems.push('JS exceptions: ' + JSON.stringify(cdpState.exceptions.map(
      (e) => e.text || e.exception?.description || 'exception',
    )));
  }
  if (problems.length) throw new Error(problems.join('; '));
  console.log('OK: идеальная линия построена на всех ' + value.tracks + ' гоночных трассах');
  for (const info of value.out) {
    console.log(`  ${info.raceId || info.id}: точек ${info.points || 'curve'}, длина ${(info.length || 0).toFixed(1)} м, время ${(info.lapTime || 0).toFixed(1)} с`);
  }
} catch (err) {
  console.error('FAIL: ' + (err && err.stack ? err.stack : err));
  process.exitCode = 1;
} finally {
  try { cdp?.close(); } catch (_) {}
  try { browser?.kill(); } catch (_) {}
  try { relay?.kill(); } catch (_) {}
  await sleep(250);
  for (const dir of [dataDir, profile]) {
    try { rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  }
}
