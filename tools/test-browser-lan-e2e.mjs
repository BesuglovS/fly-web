#!/usr/bin/env node
/**
 * LAN E2E: два реальных Chrome-клиента через временный релей.
 * Проверяет создание/вход в комнату, обмен состоянием, общий старт,
 * серверный таймер и возврат гостя после reload (resume-token/raceElapsed).
 *
 *   node tools/test-browser-lan-e2e.mjs
 *   CHROME_BIN=/usr/bin/google-chrome node tools/test-browser-lan-e2e.mjs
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
const relayPort = 19700 + Math.floor(Math.random() * 120);
const cdpBase = 19850 + Math.floor(Math.random() * 80);
const dataDir = mkdtempSync(join(tmpdir(), 'fly-e2e-relay-'));
let relay = null;
const browsers = [];
const clients = [];

async function waitHttp(url, attempts = 50) {
  for (let i = 0; i < attempts; i++) {
    try { if ((await fetch(url)).ok) return true; } catch (_) {}
    await sleep(150);
  }
  return false;
}

async function openClient(name, cdpPort) {
  const profile = mkdtempSync(join(tmpdir(), 'fly-e2e-chrome-'));
  const proc = spawn(chrome, [
    '--headless=new', '--disable-gpu', '--enable-unsafe-swiftshader',
    '--no-first-run', '--no-default-browser-check',
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${profile}`,
    `http://127.0.0.1:${relayPort}/?lan&debug`,
  ], { stdio: 'ignore' });
  browsers.push({ proc, profile });
  let page = null;
  for (let i = 0; i < 60; i++) {
    await sleep(120);
    try {
      const tabs = await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json();
      page = tabs.find((t) => t.type === 'page');
      if (page) break;
    } catch (_) {}
  }
  if (!page) throw new Error(name + ': CDP не поднялся');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  const api = {
    name, ws, id: 0, pending: new Map(), exceptions: [],
    call(method, params) {
      return new Promise((res) => {
        const id = ++api.id;
        api.pending.set(id, res);
        ws.send(JSON.stringify({ id, method, params: params || {} }));
      });
    },
    async eval(expression) {
      const out = await api.call('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: true,
      });
      return out.result?.result?.value;
    },
    async waitFor(fn, timeoutMs, label) {
      const end = Date.now() + timeoutMs;
      let last = null;
      while (Date.now() < end) {
        last = await api.eval(`(${fn.toString()})()`);
        if (last) return last;
        await sleep(200);
      }
      throw new Error(name + ': timeout ' + label + ': ' + JSON.stringify(last));
    },
  };
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(String(raw)); } catch (_) { return; }
    if (msg.method === 'Runtime.exceptionThrown') api.exceptions.push(msg.params.exceptionDetails);
    const pending = msg.id && api.pending.get(msg.id);
    if (pending) { api.pending.delete(msg.id); pending(msg); }
  });
  await api.call('Runtime.enable', {});
  await api.call('Page.enable', {});
  await api.waitFor(() => !!window.flyDebugNet, 12000, 'debug hooks');
  await api.eval('flyDebugNet.connect()');
  await api.waitFor(() => !!(window.flyDebugNet && window.flyDebugNet.snapshot().relayReady), 12000, 'relayReady');
  clients.push(api);
  return api;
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

  const a = await openClient('host', cdpBase);
  await a.eval('flyDebugNet.create()');
  const room = await a.waitFor(() => {
    const s = flyDebugNet.snapshot();
    return s.active ? s : null;
  }, 8000, 'host room');

  const b = await openClient('guest', cdpBase + 1);
  await b.eval('flyDebugNet.quick()');
  await b.waitFor(() => {
    const s = flyDebugNet.snapshot();
    return s.active && s.roomId ? s : null;
  }, 8000, 'guest room');
  await a.waitFor(() => {
    const s = flyDebugNet.snapshot();
    return s.peers.some((p) => p.open) ? s : null;
  }, 8000, 'host sees guest');

  await a.eval('flyDebugNet.start()');
  const hostRunning = await a.waitFor(() => {
    const s = flyDebugNet.snapshot();
    return s.raceActive && s.phase === 'running' ? s : null;
  }, 15000, 'host race running');
  const guestRunning = await b.waitFor(() => {
    const s = flyDebugNet.snapshot();
    return s.raceActive && s.phase === 'running' ? s : null;
  }, 15000, 'guest race running');
  if (!hostRunning.epoch || hostRunning.epoch !== guestRunning.epoch) {
    throw new Error('epoch гонщиков не совпал: ' + hostRunning.epoch + ' / ' + guestRunning.epoch);
  }

  /* Часы релея: без синхронизации дедлайн старта считался бы от момента
     доставки сообщения, и станции стартовали бы в разное время. */
  const hostClock = await a.waitFor(() => {
    const s = flyDebugNet.snapshot();
    return s.clockOk ? s : null;
  }, 8000, 'host relay clock');
  const guestClock = await b.waitFor(() => {
    const s = flyDebugNet.snapshot();
    return s.clockOk ? s : null;
  }, 8000, 'guest relay clock');
  if (!(hostClock.clockRtt >= 0 && hostClock.clockRtt < 2000)
    || !(guestClock.clockRtt >= 0 && guestClock.clockRtt < 2000)) {
    throw new Error('RTT замера часов слишком велик: '
      + hostClock.clockRtt + ' / ' + guestClock.clockRtt);
  }

  /* Ждём, пока серверное время выйдет за prestart, затем F5 гостя: он должен
     вернуться в ту же running-попытку, а не запустить новый отсчёт. */
  await a.waitFor(() => {
    const s = flyDebugNet.snapshot();
    return s.elapsed > 11 ? s : null;
  }, 15000, 'server elapsed');
  await b.call('Page.reload', { ignoreCache: true });
  await b.waitFor(() => !!window.flyDebugNet, 12000, 'guest debug after reload');
  await b.eval('flyDebugNet.connect()');
  const resumed = await b.waitFor(() => {
    if (!window.flyDebugNet) return null;
    const s = flyDebugNet.snapshot();
    return s.active && s.raceActive && s.phase === 'running' && s.elapsed > 1 ? s : null;
  }, 12000, 'guest resume running');
  if (resumed.epoch !== hostRunning.epoch) {
    throw new Error('после reconnect epoch изменился: ' + resumed.epoch + ' / ' + hostRunning.epoch);
  }
  if (a.exceptions.length || b.exceptions.length) {
    throw new Error('JS exceptions: ' + JSON.stringify({
      host: a.exceptions.map((e) => e.exception?.description || e.text),
      guest: b.exceptions.map((e) => e.exception?.description || e.text),
    }));
  }

  console.log(JSON.stringify({
    ok: true,
    room: room.roomId,
    host: { elapsed: Number(hostRunning.elapsed.toFixed(2)), epoch: hostRunning.epoch },
    guest: { elapsed: Number(guestRunning.elapsed.toFixed(2)), epoch: guestRunning.epoch },
    resumed: { elapsed: Number(resumed.elapsed.toFixed(2)), epoch: resumed.epoch },
  }));
  console.log('OK: LAN E2E — create/join/start/state/reconnect');
} catch (err) {
  console.error('FAIL: ' + (err && err.stack ? err.stack : err));
  process.exitCode = 1;
} finally {
  for (const c of clients) { try { c.ws.close(); } catch (_) {} }
  for (const b of browsers) { try { b.proc.kill(); } catch (_) {} }
  try { relay?.kill(); } catch (_) {}
  await sleep(300);
  for (const b of browsers) { try { rmSync(b.profile, { recursive: true, force: true }); } catch (_) {} }
  try { rmSync(dataDir, { recursive: true, force: true }); } catch (_) {}
}
