#!/usr/bin/env node
/**
 * Браузерная проверка коллайдеров динамических препятствий на всех трассах:
 * Chrome загружает страницу (?debug), по очереди открывает все гоночные трассы
 * и для каждого solid из levelDyn проверяет:
 *  - размеры/координаты (конечные, положительные; формы box/cylinder);
 *  - что видимая геометрия препятствия не выходит за коллайдер на всём ходу
 *    анимации (плотная выборка по времени, центр коллайдера с учётом offset);
 *  - что коллайдер движется вместе с препятствием;
 *  - что resolveCollisions реально выталкивает дрон и отражает скорость.
 * Без Chrome тест пропускается (код 0).
 *
 *   node tools/test-browser-dyn-colliders.mjs
 *   CHROME_BIN=/usr/bin/google-chrome node tools/test-browser-dyn-colliders.mjs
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
const dataDir = mkdtempSync(join(tmpdir(), 'fly-dyn-relay-'));
const profile = mkdtempSync(join(tmpdir(), 'fly-dyn-chrome-'));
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
    if (!window.flyDebugDynInfo || !window.flyDebugDynCollide || !window.flyLoadLevel) {
      return { ok:false, error:'debug hooks missing' };
    }
    const races = window.flyLevels.filter(l => l.race);
    const times = [];
    for (let t = 0; t <= 24.0001; t += 0.25) times.push(Number(t.toFixed(2)));
    const finite = (v) => [v.pos, v.cpos, v.visMin, v.visMax, v.visSize, v.visCenter,
      v.size || [], [v.radius, v.halfLen, v.yaw]]
      .flat().filter((x) => x !== undefined && x !== null).every(Number.isFinite);
    const out = [];
    for (const lv of races) {
      window.flyLoadLevel(lv.id);
      const base = window.flyDebugDynInfo();
      if (!base.count) {
        out.push({ id:lv.id, raceId:lv.raceId, terrain:lv.terrain || '', count:0 });
        continue;
      }
      const agg = base.solids.map((s, si) => ({
        si, shape:s.shape, size:s.size || null, radius:s.radius, halfLen:s.halfLen,
        firstPos:s.pos.slice(), moved:0, worstUnder:0, worstAxis:'',
        maxCenter:0, finite:true, visible:true, validShape:s.shape === 'cylinder'
          ? (s.radius > 0 && s.halfLen > 0)
          : (Array.isArray(s.size) && s.size.length === 3 && s.size.every((v) => v > 0)),
      }));
      for (const t of times) {
        const info = window.flyDebugDynInfo(t);
        for (let si = 0; si < info.count; si++) {
          const s = info.solids[si], a = agg[si];
          if (!finite(s)) a.finite = false;
          if (!s.visible) a.visible = false;
          if (s.shape !== 'cylinder' && s.size && s.size.length === 3) {
            for (let k = 0; k < 3; k++) {
              const cMin = s.cpos[k] - s.size[k] / 2;
              const cMax = s.cpos[k] + s.size[k] / 2;
              const under = Math.max(cMin - s.visMin[k], s.visMax[k] - cMax);
              if (under > a.worstUnder) { a.worstUnder = under; a.worstAxis = 'XYZ'[k]; }
            }
          }
          const centerDist = Math.hypot(s.cpos[0] - s.visCenter[0],
            s.cpos[1] - s.visCenter[1], s.cpos[2] - s.visCenter[2]);
          if (centerDist > a.maxCenter) a.maxCenter = centerDist;
          const moved = Math.hypot(s.pos[0] - a.firstPos[0], s.pos[1] - a.firstPos[1], s.pos[2] - a.firstPos[2]);
          if (moved > a.moved) a.moved = moved;
        }
      }
      const collide = [];
      for (let i = 0; i < base.count; i++) collide.push(window.flyDebugDynCollide(i));
      out.push({ id:lv.id, raceId:lv.raceId, terrain:lv.terrain || '', count:base.count, solids:agg, collide });
    }
    return { ok:true, tracks:races.length, out };
  } catch (e) { return { ok:false, error:String(e && (e.stack || e)) }; } })()`;
  const res = await cdpCall('Runtime.evaluate', { expression: expr, returnByValue: true });
  const value = res.result?.result?.value;
  if (!value || !value.ok) throw new Error('не удалось собрать данные: ' + JSON.stringify(value));

  const problems = [];
  const shutterMaps = new Set(['forest', 'city', 'village', 'port', 'alpine', 'metro', 'city17', 'ravenholm']);
  const dynamicMaps = new Set(['forest', 'city', 'village', 'quarry', 'port', 'alpine',
    'metro', 'skyport', 'foundry', 'city17', 'ravenholm']);
  for (const lv of value.out) {
    if (!dynamicMaps.has(lv.terrain)) {
      if (lv.count !== 0) problems.push(`${lv.id}: неожиданные динамические solids (${lv.count})`);
      console.log(`- ${lv.id}: динамических препятствий нет`);
      continue;
    }
    const expectedCount = shutterMaps.has(lv.terrain) ? 7 : 6;
    if (lv.count !== expectedCount) problems.push(`${lv.id}: solids ${lv.count}, ожидалось ${expectedCount}`);
    const line = [];
    for (let si = 0; si < lv.count; si++) {
      const s = lv.solids[si];
      const col = lv.collide[si];
      if (!s.finite) problems.push(`${lv.id} solid#${si}: нечисловые координаты`);
      if (!s.visible) problems.push(`${lv.id} solid#${si}: объект скрыт`);
      if (!s.validShape) problems.push(`${lv.id} solid#${si}: битый размер/форма`);
      if (s.worstUnder > 0.02) {
        problems.push(`${lv.id} solid#${si}: визуал выходит за коллайдер по оси ${s.worstAxis} на ${s.worstUnder.toFixed(3)} м`);
      }
      if (s.maxCenter > 0.55) {
        problems.push(`${lv.id} solid#${si}: центр коллайдера смещён от визуала на ${s.maxCenter.toFixed(2)} м`);
      }
      if (s.moved < 0.02) problems.push(`${lv.id} solid#${si}: коллайдер не движется (${s.moved.toFixed(3)} м)`);
      if (!col || !(col.moved > 0.02)) problems.push(`${lv.id} solid#${si}: resolveCollisions не выталкивает (moved=${col && col.moved})`);
      if (!col || !(col.dv > 0.02)) problems.push(`${lv.id} solid#${si}: скорость не отражается (dv=${col && col.dv})`);
      line.push(`${si}:${s.shape}${s.shape === 'cylinder'
        ? ` r${s.radius.toFixed(2)}/h${s.halfLen.toFixed(1)}`
        : ` ${s.size.map((v) => v.toFixed(1)).join('x')}`} move=${s.moved.toFixed(1)} under=${s.worstUnder.toFixed(3)} push=${col ? col.moved.toFixed(2) : '?'}`);
    }
    console.log(`- ${lv.id} (${lv.terrain}): ${lv.count} solids\n    ${line.join('\n    ')}`);
  }
  if (value.tracks !== 15) problems.push(`гоночных трасс ${value.tracks}, ожидалось 15`);

  if (cdpState.exceptions.length) {
    problems.push('JS exceptions: ' + JSON.stringify(cdpState.exceptions.map(
      (e) => e.text || e.exception?.description || 'exception',
    )));
  }
  if (problems.length) {
    console.error('\nПРОБЛЕМЫ:\n' + problems.slice(0, 120).map((p) => '  ✗ ' + p).join('\n'));
    if (problems.length > 120) console.error(`  … ещё ${problems.length - 120}`);
    throw new Error(`найдено проблем: ${problems.length}`);
  }
  console.log('\nOK: коллайдеры динамических препятствий проверены на всех 15 трассах');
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
