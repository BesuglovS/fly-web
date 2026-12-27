#!/usr/bin/env node
/**
 * Браузерная проверка GLB-ассетов: все 15 трасс, свободный полёт и упражнение
 * грузятся с ассетами и без JS-исключений, переключение уровней туда-обратно
 * не ломает кэш, а ?assets=off оставляет процедурные фолбэки.
 *
 *   node tools/test-browser-assets.mjs
 *   CHROME_BIN=/usr/bin/google-chrome node tools/test-browser-assets.mjs
 *   FLY_ASSET_SHOTS=<dir> node tools/test-browser-assets.mjs  (скриншоты)
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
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
  console.log('SKIP: Chrome/Chromium не найден (задайте CHROME_BIN)');
  process.exit(0);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const relayPort = 19700 + Math.floor(Math.random() * 150);
const cdpPort = 19900 + Math.floor(Math.random() * 150);
const dataDir = mkdtempSync(join(tmpdir(), 'fly-assets-relay-'));
const profile = mkdtempSync(join(tmpdir(), 'fly-assets-chrome-'));
const shotsDir = process.env.FLY_ASSET_SHOTS || '';
let relay = null, browser = null, cdp = null;
const cdpState = { id: 0, pending: new Map(), exceptions: [] };

async function waitHttp(url, attempts = 40) {
  for (let i = 0; i < attempts; i++) {
    try { if ((await fetch(url)).ok) return true; } catch (_) {}
    await sleep(150);
  }
  return false;
}
async function openPage() {
  for (let i = 0; i < 60; i++) {
    await sleep(120);
    try {
      const tabs = await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json();
      const page = tabs.find((t) => t.type === 'page');
      if (page) return page;
    } catch (_) {}
  }
  throw new Error('CDP не ответил');
}
function cdpCall(method, params) {
  return new Promise((resolveCall, reject) => {
    const id = ++cdpState.id;
    cdpState.pending.set(id, { resolve: resolveCall, reject });
    cdp.send(JSON.stringify({ id, method, params: params || {} }));
  });
}
async function evalExpr(expression) {
  const res = await cdpCall('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (res.result?.exceptionDetails) throw new Error('evaluate: ' + JSON.stringify(res.result.exceptionDetails));
  return res.result?.result?.value;
}
async function waitFor(expression, timeoutMs = 12000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try { const v = await evalExpr(expression); if (v) return v; } catch (_) {}
    await sleep(150);
  }
  return null;
}
const PACKS = {
  utt1: 'stadium', utt2: 'stadium', utt5: 'stadium', utt4: 'stadium',
  forest: 'forest', city: 'city', village: 'village',
  quarry: 'quarry', port: 'port', alpine: 'alpine', metro: 'metro', skyport: 'skyport',
  foundry: 'foundry', city17: 'city17', ravenholm: 'ravenholm', 'free-flight': 'free', takeoff: 'free',
};

async function loadAndWait(id) {
  const r = await evalExpr(`(() => { if (!window.flyLoadLevel) return 'no-hook'; window.flyLoadLevel(${JSON.stringify(id)}); return 'ok'; })()`);
  if (r !== 'ok') throw new Error(`${id}: ${r}`);
  const wait = await evalExpr(`window.flyPreloadAssets(${JSON.stringify(PACKS[id])}).then(() => true)`);
  if (!wait) throw new Error(`${id}: preload failed`);
  await sleep(350);
  return evalExpr(`window.flyDebugAssets()`);
}
async function shot(name) {
  if (!shotsDir) return;
  const r = await cdpCall('Page.captureScreenshot', { format: 'png' });
  const data = r.result?.data;
  if (data) writeFileSync(join(shotsDir, name + '.png'), Buffer.from(data, 'base64'));
}

try {
  if (shotsDir) mkdirSync(shotsDir, { recursive: true });
  relay = spawn(process.execPath, [join(ROOT, 'relay', 'server.js')], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(relayPort), FLY_DATA_DIR: dataDir,
      FLY_SYNC_TOKEN: '', FLY_SYNC_URL: '', FLY_EXPORT_TOKEN: '',
    },
    stdio: 'ignore',
  });
  if (!(await waitHttp(`http://127.0.0.1:${relayPort}/healthz`))) throw new Error('релей не запустился');
  browser = spawn(chrome, [
    '--headless=new', '--disable-gpu', '--enable-unsafe-swiftshader',
    '--no-first-run', '--no-default-browser-check', '--window-size=1440,900',
    `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`,
    `http://127.0.0.1:${relayPort}/?debug`,
  ], { stdio: 'ignore' });
  const page = await openPage();
  cdp = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { cdp.once('open', res); cdp.once('error', rej); });
  cdp.on('message', (raw) => {
    let msg; try { msg = JSON.parse(String(raw)); } catch (_) { return; }
    if (msg.method === 'Runtime.exceptionThrown') cdpState.exceptions.push(msg.params.exceptionDetails);
    const pending = msg.id && cdpState.pending.get(msg.id);
    if (pending) { cdpState.pending.delete(msg.id); pending.resolve(msg); }
  });
  await cdpCall('Runtime.enable', {});
  await cdpCall('Page.enable', {});
  const hooks = await waitFor(`!!(window.flyDebugAssets && window.flyPreloadAssets && window.flyLoadLevel)`);
  if (!hooks) throw new Error('отладочные хуки не появились');

  const problems = [];
  const report = [];
  for (const id of Object.keys(PACKS)) {
    const s = await loadAndWait(id);
    report.push(s);
    const expectFailed = (s.failed || []).length;
    if (expectFailed) problems.push(`${id}: не загрузились ${s.failed.join(',')}`);
    if ((s.pending || []).length) problems.push(`${id}: остались pending ${s.pending.join(',')}`);
    if (!(s.assetRoots > 0)) problems.push(`${id}: в сцене нет asset-групп`);
    if (!(s.assetMeshes > 0)) problems.push(`${id}: GLB-меши не попали в сцену`);
    if (!(s.instancedItems > 0 || s.instances > 0)) problems.push(`${id}: ассеты не инстанцированы/не созданы`);
    if (!(s.drawCalls > 0 && s.triangles > 0)) problems.push(`${id}: renderer.info пуст`);
    console.log(`  ${id.padEnd(8)} loaded=${s.loaded.length} roots=${s.assetRoots} inst=${s.instancedItems} draws=${s.drawCalls} tris=${s.triangles}`);
    if (shotsDir) {
      await evalExpr(`(() => { const s = document.getElementById('startScreen'); if (s) s.classList.remove('show'); document.body.classList.add('asset-shot'); return true; })()`);
      await sleep(200);
      await shot('level-' + id);
    }
  }
  /* Кэш переживает смену уровня: city -> village -> city без новых ошибок. */
  await loadAndWait('city');
  const c1 = await evalExpr(`window.flyDebugAssets()`);
  const c2 = await loadAndWait('city');
  if (c2.failed.length || c2.loaded.length < c1.loaded.length) problems.push('повторный заход в city сломал кэш ассетов');

  /* ?assets=off: только процедурные фолбэки, без asset-групп и исключений. */
  await cdpCall('Page.navigate', { url: `http://127.0.0.1:${relayPort}/?debug&assets=off` });
  const hooks2 = await waitFor(`!!(window.flyDebugAssets && window.flyPreloadAssets && window.flyLoadLevel)`);
  if (!hooks2) throw new Error('хуки не появились после assets=off');
  const off = await loadAndWait('city');
  if (!off.disabled) problems.push('assets=off: библиотека не отключена');
  if (off.assetMeshes !== 0) problems.push(`assets=off: в сцене ${off.assetMeshes} GLB-мешей`);
  if ((off.loaded || []).length !== 0) problems.push('assets=off: ассеты всё равно загружены');
  console.log(`  assets=off: disabled=${off.disabled} meshes=${off.assetMeshes} draws=${off.drawCalls} tris=${off.triangles}`);
  if (cdpState.exceptions.length) {
    problems.push('JS exceptions: ' + JSON.stringify(cdpState.exceptions.map(
      (e) => e.text || e.exception?.description || 'exception')));
  }
  if (problems.length) throw new Error(problems.join('; '));
  console.log('OK: ассеты загружены на всех трассах и в свободном полёте, кэш и фолбэк работают');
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
