#!/usr/bin/env node
/**
 * Браузерный smoke: реальный Chrome загружает страницу, проверяет
 * одиночный предстартовый отсчёт на трассе с лимитом времени и вызывает
 * compBeginHeat() на ?debug. Ловит ReferenceError/TDZ, которые node --check
 * не видит. Если Chrome не установлен, тест пропускается (код 0).
 *
 *   node tools/test-browser-smoke.mjs
 *   CHROME_BIN=/usr/bin/google-chrome node tools/test-browser-smoke.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from '../relay/node_modules/ws/wrapper.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const chromeCandidates = [
  process.env.CHROME_BIN,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);
const chrome = chromeCandidates.find((p) => existsSync(p));
if (!chrome) {
  console.log('SKIP: Chrome/Chromium не найден (укажите CHROME_BIN)');
  process.exit(0);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const relayPort = 19400 + Math.floor(Math.random() * 200);
const cdpPort = 19600 + Math.floor(Math.random() * 200);
const dataDir = mkdtempSync(join(tmpdir(), 'fly-browser-relay-'));
const profile = mkdtempSync(join(tmpdir(), 'fly-browser-chrome-'));
let relay = null;
let browser = null;
let cdp = null;

async function waitHttp(url, attempts = 40) {
  for (let i = 0; i < attempts; i++) {
    try {
      const r = await fetch(url);
      if (r.ok) return true;
    } catch (_) {}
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

async function cdpCall(method, params) {
  return new Promise((resolveCall, reject) => {
    const id = ++cdpState.id;
    cdpState.pending.set(id, { resolve: resolveCall, reject });
    cdp.send(JSON.stringify({ id, method, params: params || {} }));
  });
}
const cdpState = { id: 0, pending: new Map(), exceptions: [] };

async function evalPage(expression) {
  const out = await cdpCall('Runtime.evaluate', { expression, returnByValue: true });
  return out.result?.result?.value;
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
  if (!(await waitHttp(`http://127.0.0.1:${relayPort}/healthz`))) {
    throw new Error('релей не запустился');
  }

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

  /* Одиночная гонка на время: 3-2-1-СТАРТ!, таймер и физика стоят до нуля. */
  const soloStart = await evalPage(`(() => { try {
    const quit = document.getElementById('stQuit');
    if (quit) quit.click();
    window.flyLoadLevel('time-trial');
    return Object.assign({ ok:true }, window.flyDebugSolo());
  } catch (e) { return { ok:false, error:String(e && (e.stack || e)) }; } })()`);
  console.log('soloStart=' + JSON.stringify(soloStart));
  if (!soloStart || !soloStart.ok || !soloStart.active || soloStart.elapsed !== 0
    || soloStart.text !== '3' || !soloStart.shown || soloStart.levelId !== 'time-trial') {
    throw new Error('одиночный отсчёт не стартовал');
  }
  await sleep(500);
  const soloMid = await evalPage('window.flyDebugSolo()');
  console.log('soloMid=' + JSON.stringify(soloMid));
  if (!soloMid || !soloMid.active || soloMid.elapsed !== 0 || !soloMid.shown) {
    throw new Error('во время одиночного отсчёта таймер или отсчёт сломались');
  }
  let soloRun = null;
  for (let i = 0; i < 100; i++) {
    await sleep(100);
    soloRun = await evalPage('window.flyDebugSolo()');
    if (soloRun && !soloRun.active) break;
  }
  await sleep(250);
  soloRun = await evalPage('window.flyDebugSolo()');
  console.log('soloRun=' + JSON.stringify(soloRun));
  if (!soloRun || soloRun.active || soloRun.elapsed <= 0.1) {
    throw new Error('после одиночного отсчёта гонка не началась');
  }
  const soloRetry = await evalPage(`(() => { try {
    window.flyLoadLevel('time-trial');
    return Object.assign({ ok:true }, window.flyDebugSolo());
  } catch (e) { return { ok:false, error:String(e && (e.stack || e)) }; } })()`);
  console.log('soloRetry=' + JSON.stringify(soloRetry));
  if (!soloRetry || !soloRetry.ok || !soloRetry.active || soloRetry.elapsed !== 0
    || soloRetry.text !== '3' || !soloRetry.shown) {
    throw new Error('повторный запуск не сбросил одиночный отсчёт');
  }
  const noCountdown = await evalPage(`(() => { try {
    window.flyLoadLevel('takeoff');
    return Object.assign({ ok:true }, window.flyDebugSolo());
  } catch (e) { return { ok:false, error:String(e && (e.stack || e)) }; } })()`);
  console.log('noCountdown=' + JSON.stringify(noCountdown));
  if (!noCountdown || !noCountdown.ok || noCountdown.active || noCountdown.shown
    || noCountdown.levelId !== 'takeoff') {
    throw new Error('отсчёт появился на уровне без лимита времени');
  }

  const expr = `(() => { try {
    const boot = document.getElementById('lvName')?.textContent || '';
    if (!window.flyDebugCompBegin) return { ok:false, error:'debug hooks missing', boot };
    const c = { phase:'countdown', startsInMs:120, countdownMs:60, pickMs:60,
      track:'utt1', mode:'angle', model:'racing', motor:'2807', prop:'5', battery:'6s',
      currentHeat:{ startToken:'browser-smoke' },
      activeHeat:null, stationIds:['R109-01'] };
    window.flyDebugCompBegin(c, { station:'R109-01', sid:1 });
    /* NEW-03: сборка соревнования применяется в памяти, но НЕ пишется в
       localStorage — личная сборка ученика не затирается. */
    const mem = window.flyDebugCfg ? window.flyDebugCfg() : {};
    const savedRaw = localStorage.getItem('pioneer-web-fly-cfg');
    const saved = savedRaw ? JSON.parse(savedRaw) : null;
    const solo = window.flyDebugSolo ? window.flyDebugSolo() : {};
    return { ok:true, boot, phase:window.flyDebugRace.phase,
      active:window.flyDebugRace.active, epoch:window.flyDebugRace.epoch,
      memModel: Number(mem.model), memMotor: Number(mem.motor),
      memProp: Number(mem.prop), memBattery: Number(mem.battery),
      savedRaw: savedRaw === null ? null : saved,
      soloActive: !!solo.active };
  } catch (e) { return { ok:false, error:String(e && (e.stack || e)) }; } })()`;
  const out = await cdpCall('Runtime.evaluate', { expression: expr, returnByValue: true });
  const value = out.result?.result?.value;
  console.log('browser=' + JSON.stringify(value));
  if (!value || !value.ok || !value.active || value.epoch !== 'browser-smoke'
    || value.memModel !== 2 || value.memMotor !== 2 || value.memProp !== 2 || value.memBattery !== 3
    || value.savedRaw !== null
    || value.soloActive
    || /Загрузка/.test(value.boot) || cdpState.exceptions.length) {
    if (cdpState.exceptions.length) {
      console.error('exceptions=' + JSON.stringify(cdpState.exceptions.map(
        (e) => e.text || e.exception?.description || 'exception',
      )));
    }
    throw new Error('браузерный smoke не прошёл');
  }
  console.log('OK: браузер загрузил уровень и выполнил старт соревнования');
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
