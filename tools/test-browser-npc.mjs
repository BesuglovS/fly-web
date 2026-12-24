#!/usr/bin/env node
/**
 * Браузерная проверка NPC свободного полёта: выбор карты/количества/сложности
 * в стартовом экране, движение, пауза, безопасность маршрутов на всех картах.
 * Без Chrome тест пропускается (код 0).
 *
 *   node tools/test-browser-npc.mjs
 *   CHROME_BIN=/usr/bin/google-chrome node tools/test-browser-npc.mjs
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
const relayPort = 19800 + Math.floor(Math.random() * 200);
const cdpPort = 20000 + Math.floor(Math.random() * 200);
const dataDir = mkdtempSync(join(tmpdir(), 'fly-npc-relay-'));
const profile = mkdtempSync(join(tmpdir(), 'fly-npc-chrome-'));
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
async function ev(expression) {
  const res = await cdpCall('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  const out = res.result || {};
  if (out.exceptionDetails) {
    throw new Error('JS exception: ' + (out.exceptionDetails.exception?.description || out.exceptionDetails.text));
  }
  return out.result ? out.result.value : undefined;
}

function freeSettingsScript(map, count, difficulty) {
  return `(() => { try {
    const $ = (s) => document.querySelector(s);
    const start = $('#startScreen');
    if (!start.classList.contains('show')) $('#menuBtn').click();
    if (!$('#startScreen').classList.contains('show')) return { ok:false, error:'start screen did not open' };
    const back = $('#stBack');
    if (back && !document.querySelector('button[data-target="free"]')) back.click();
    const freeBtn = document.querySelector('button[data-target="free"]');
    if (!freeBtn) return { ok:false, error:'free flight entry missing' };
    freeBtn.click();
    const mapBtn = document.querySelector('button[data-map="${map}"]');
    if (!mapBtn) return { ok:false, error:'map button missing' };
    mapBtn.click();
    const diff = $('#stNpcDiff');
    const cnt = $('#stNpcCount');
    if (!diff || !cnt || !$('#stFreeGo')) return { ok:false, error:'npc controls missing' };
    diff.value = '${difficulty}';
    diff.dispatchEvent(new Event('change', { bubbles:true }));
    cnt.value = '${count}';
    cnt.dispatchEvent(new Event('change', { bubbles:true }));
    const hint = ($('#stNpcHint') || {}).textContent || '';
    const diffDisabled = !!diff.disabled;
    $('#stFreeGo').click();
    return { ok:true, hint, diffDisabled, overlay: $('#overlay').classList.contains('show'), level: location.hash };
  } catch (e) { return { ok:false, error:String(e && (e.stack || e)) }; } })()`;
}

function summaryOf(info) {
  if (!info) return null;
  return {
    active: info.active, map: info.map, count: info.count, difficulty: info.difficulty,
    label: info.label, safe: info.safe, routes: info.routes,
    custom: info.pilots.map((p) => p.name),
    groupChildren: info.groupChildren, minPairDist: info.minPairDist,
  };
}
function distBetween(a, b) {
  let sum = 0;
  for (let i = 0; i < a.pilots.length; i++) {
    const p = a.pilots[i], q = b.pilots[i];
    if (!p || !q) return Infinity;
    sum += Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z);
  }
  return sum;
}
function checkSnapshot(info, name) {
  const problems = [];
  if (!info.active) return [`${name}: NPC не активны`];
  if (!(info.count > 0) || info.count !== info.pilots.length) problems.push(`${name}: count=${info.count}, pilots=${info.pilots.length}`);
  if (!info.safe) problems.push(`${name}: маршрут или борт в препятствии`);
  if (!info.routes.length) problems.push(`${name}: нет маршрутов`);
  for (const r of info.routes) {
    if (!r.safe) problems.push(`${name}: маршрут ${r.index} пересекает препятствие`);
    if (!(r.length > 150)) problems.push(`${name}: короткий маршрут ${r.index}: ${r.length}`);
  }
  for (const p of info.pilots) {
    if (![p.x, p.y, p.z, p.speed, p.yaw, p.pitch, p.roll].every(Number.isFinite)) problems.push(`${name}: NaN у ${p.name}`);
    if (!(p.safe)) problems.push(`${name}: ${p.name} вне безопасной зоны`);
    if (!(p.speed > 0.5)) problems.push(`${name}: ${p.name} стоит (${p.speed})`);
    if (!(p.y > 4.5)) problems.push(`${name}: ${p.name} слишком низко (${p.y})`);
  }
  if (info.minPairDist != null && info.count > 1 && !(info.minPairDist > 1.2)) problems.push(`${name}: NPC слиплись (${info.minPairDist} м)`);
  if (info.label && !/Соперники:\s*\d+/.test(info.label)) problems.push(`${name}: подпись HUD «${info.label}»`);
  return problems;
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

  const problems = [];
  /* Ждём загрузку module-init (в preflight Chrome может стартовать медленнее
     фиксированных 2.2 с), а не полагаемся на один sleep. */
  let hasHook = false;
  for (let i = 0; i < 100 && !hasHook; i++) {
    await sleep(200);
    hasHook = await ev(`typeof window.flyDebugNpc === 'function' && typeof window.flyLoadLevel === 'function'`).catch(() => false);
  }
  if (!hasHook) throw new Error('отладочные хуки не найдены (нужен ?debug)');

  /* --- 1. Город, 3 соперника, эксперт: UI, движение, пауза --- */
  const s1 = await ev(freeSettingsScript('city', 3, 'expert'));
  if (!s1.ok) throw new Error('не удалось открыть свободный полёт: ' + JSON.stringify(s1));
  if (s1.overlay) problems.push('после «Взлететь» остался оверлей');
  if (!/Соперники:\s*3/.test(s1.hint) || !/Эксперт/.test(s1.hint)) problems.push(`подсказка настроек: «${s1.hint}»`);
  await sleep(700);
  const cityA = await ev('window.flyDebugNpc()');
  await sleep(650);
  const cityB = await ev('window.flyDebugNpc()');
  problems.push(...checkSnapshot(cityA, 'city/3/expert'));
  if (cityA.map !== 'city' || cityA.count !== 3 || cityA.difficulty !== 'expert') {
    problems.push(`city/3/expert: получено map=${cityA.map} count=${cityA.count} diff=${cityA.difficulty}`);
  }
  if (cityA.groupChildren !== 3) problems.push(`city/3/expert: групп ${cityA.groupChildren}`);
  if (!(distBetween(cityA, cityB) > 2)) problems.push('city/3/expert: NPC не двигаются');
  const lvObj = await ev(`(document.getElementById('lvObj') || {}).textContent || ''`);
  if (!/Соперники:\s*3\s*·\s*Эксперт/.test(lvObj)) problems.push(`строка уровня без NPC: «${lvObj}»`);
  const movedSpeed = cityB.pilots.map((p) => p.speed);

  await ev(`window.dispatchEvent(new KeyboardEvent('keydown', { code:'Escape' }))`);
  await sleep(180);
  const pausedA = await ev('window.flyDebugNpc()');
  await sleep(500);
  const pausedB = await ev('window.flyDebugNpc()');
  if (!(await ev(`document.getElementById('overlay').classList.contains('show')`))) problems.push('пауза не открылась');
  if (distBetween(pausedA, pausedB) > 1e-9) problems.push('на паузе NPC продолжают двигаться');
  await ev(`window.dispatchEvent(new KeyboardEvent('keydown', { code:'Escape' }))`);
  await sleep(500);
  const resumed = await ev('window.flyDebugNpc()');
  if (!(distBetween(pausedB, resumed) > 0.5)) problems.push('после паузы NPC не продолжили движение');

  /* --- 2. Каньон, 7 соперников, новичок --- */
  const s2 = await ev(freeSettingsScript('canyon', 7, 'novice'));
  if (!s2.ok) throw new Error('не удалось открыть каньон: ' + JSON.stringify(s2));
  await sleep(800);
  const canyonA = await ev('window.flyDebugNpc()');
  await sleep(600);
  const canyonB = await ev('window.flyDebugNpc()');
  problems.push(...checkSnapshot(canyonA, 'canyon/7/novice'));
  if (canyonA.map !== 'canyon' || canyonA.count !== 7 || canyonA.difficulty !== 'novice') {
    problems.push(`canyon/7/novice: получено map=${canyonA.map} count=${canyonA.count} diff=${canyonA.difficulty}`);
  }
  if (new Set(canyonA.pilots.map((p) => p.name)).size !== 7) problems.push('canyon/7: имена NPC не уникальны');
  if (!(distBetween(canyonA, canyonB) > 2)) problems.push('canyon/7: NPC не двигаются');
  const newbieMax = Math.max(...canyonB.pilots.map((p) => p.speed));
  if (movedSpeed.length && !(newbieMax < Math.max(...movedSpeed) + 0.5)) {
    problems.push(`новичок не медленнее эксперта: ${newbieMax.toFixed(1)} vs ${Math.max(...movedSpeed).toFixed(1)}`);
  }

  /* --- 3. Луг, 0 соперников: чистый свободный полёт без NPC --- */
  const s3 = await ev(freeSettingsScript('meadow', 0, 'amateur'));
  if (!s3.ok) throw new Error('не удалось открыть луг: ' + JSON.stringify(s3));
  if (!s3.diffDisabled) problems.push('при 0 соперников сложность не заблокирована');
  await sleep(450);
  const meadow0 = await ev('window.flyDebugNpc()');
  if (meadow0.active || meadow0.count !== 0) problems.push(`meadow/0: NPC активны (${meadow0.count})`);
  if (meadow0.prefCount !== 0) problems.push('meadow/0: настройка количества не сохранилась');
  const lvObj0 = await ev(`(document.getElementById('lvObj') || {}).textContent || ''`);
  if (/Соперники:/.test(lvObj0)) problems.push(`meadow/0: в строке уровня лишние NPC: «${lvObj0}»`);

  /* --- 4. Луг, 1 соперник, любитель: настройка снова включается --- */
  const s4 = await ev(freeSettingsScript('meadow', 1, 'amateur'));
  if (!s4.ok) throw new Error('не удалось открыть луг с 1 NPC: ' + JSON.stringify(s4));
  await sleep(700);
  const meadow1A = await ev('window.flyDebugNpc()');
  await sleep(550);
  const meadow1B = await ev('window.flyDebugNpc()');
  problems.push(...checkSnapshot(meadow1A, 'meadow/1/amateur'));
  if (meadow1A.map !== 'meadow' || meadow1A.count !== 1 || meadow1A.difficulty !== 'amateur') {
    problems.push(`meadow/1/amateur: получено map=${meadow1A.map} count=${meadow1A.count} diff=${meadow1A.difficulty}`);
  }
  if (!(distBetween(meadow1A, meadow1B) > 0.5)) problems.push('meadow/1: NPC не двигается');

  if (cdpState.exceptions.length) {
    problems.push('JS exceptions: ' + JSON.stringify(cdpState.exceptions.map(
      (e) => e.text || e.exception?.description || 'exception',
    )));
  }
  if (problems.length) throw new Error(problems.join('; '));

  console.log('OK: NPC свободного полёта — карта/количество/сложность, движение, пауза и безопасность маршрутов');
  console.log(`  Город / 3 / Эксперт: маршруты ${cityA.routes.map((r) => r.length + 'м').join(', ')}, скорость ${Math.max(...movedSpeed).toFixed(1)} м/с`);
  console.log(`  Каньон / 7 / Новичок: маршруты ${canyonA.routes.map((r) => r.length + 'м').join(', ')}, макс. скорость ${newbieMax.toFixed(1)} м/с`);
  console.log(`  Луг / 1 / Любитель: маршрут ${meadow1A.routes.map((r) => r.length + 'м').join(', ')}; без NPC: ${meadow0.label || '—'}`);
  console.log(`  Сводно: ${JSON.stringify(summaryOf(cityA))}`);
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
