#!/usr/bin/env node
/**
 * Браузерная проверка повторов заездов:
 *   1) живой релей записывает тестовую комнату (st + race_result);
 *   2) Chrome открывает /replays.html и видит карточку записи;
 *   3) /?replay=<id> загружает 3D-повтор: HUD, таймлайн идёт, пауза и
 *      выбор камеры работают, исключений JS нет.
 *
 *   node tools/test-browser-replay.mjs
 *   CHROME_BIN=/usr/bin/google-chrome node tools/test-browser-replay.mjs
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
const relayPort = 19900 + Math.floor(Math.random() * 100);
const cdpPort = 19960 + Math.floor(Math.random() * 100);
const dataDir = mkdtempSync(join(tmpdir(), 'fly-replay-relay-'));
const profile = mkdtempSync(join(tmpdir(), 'fly-replay-chrome-'));
let relay = null;
let browser = null;
let cdp = null;
const sockets = [];

async function waitHttp(url, attempts = 60) {
  for (let i = 0; i < attempts; i++) {
    try { if ((await fetch(url)).ok) return true; } catch (_) {}
    await sleep(120);
  }
  return false;
}

function wsClient() {
  const ws = new WebSocket(`ws://127.0.0.1:${relayPort}/ws`);
  const queue = [];
  const waiters = [];
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(String(raw)); } catch (_) { return; }
    const i = waiters.findIndex((w) => w.match(msg));
    if (i >= 0) {
      const w = waiters.splice(i, 1)[0];
      clearTimeout(w.timer);
      w.resolve(msg);
    } else {
      queue.push(msg);
    }
  });
  const api = {
    ws,
    open: new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); }),
    send(obj) { ws.send(JSON.stringify(obj)); },
    wait(match, ms = 3000) {
      const pre = queue.findIndex(match);
      if (pre >= 0) return Promise.resolve(queue.splice(pre, 1)[0]);
      return new Promise((resolve, reject) => {
        const w = { match, resolve };
        w.timer = setTimeout(() => reject(new Error('ws timeout')), ms);
        waiters.push(w);
      });
    },
    close() { try { ws.close(); } catch (_) {} },
  };
  sockets.push(api);
  return api;
}

async function seedReplay() {
  const host = wsClient();
  const guest = wsClient();
  await Promise.all([host.open, guest.open]);
  host.send({ t: 'hello', name: 'Хост повтора' });
  guest.send({ t: 'hello', name: 'Гость повтора' });
  const hh = await host.wait((m) => m.t === 'hello');
  const gh = await guest.wait((m) => m.t === 'hello');
  host.send({ t: 'create', title: 'Запись для браузера', max: 4 });
  const welcome = await host.wait((m) => m.t === 'welcome');
  guest.send({ t: 'join', roomId: welcome.room.id });
  await guest.wait((m) => m.t === 'welcome');
  host.send({ t: 'control', started: true });
  await host.wait((m) => m.t === 'room' && m.room && m.room.started);
  host.send({ t: 'control', raceStartedAt: Date.now(), race: 'utt1' });
  await guest.wait((m) => m.t === 'room' && Number(m.room && m.room.raceStartedAt) > 0);
  for (let i = 0; i < 70; i += 1) {
    host.send({ t: 'st', p: [i * 0.2, 1 + (i % 24) * 0.05, 0], q: [0, 0, 0, 1],
      s: [Math.sin(i * 0.22) * 0.6, Math.cos(i * 0.17) * 0.4, 0.2, -0.25] });
    guest.send({ t: 'st', p: [-i * 0.2, 1, (i % 24) * 0.15], q: [0, 0, 0, 1],
      s: [-Math.cos(i * 0.19) * 0.5, Math.sin(i * 0.13) * 0.35, -0.15, 0.3] });
    const sec = Math.round(i * 55) / 1000;
    host.send({ t: 'race', name: 'Хост повтора', prog: Math.min(10, Math.floor(i / 3) + 1), time: sec, done: false, failed: false, fin: null, track: 'utt1' });
    guest.send({ t: 'race', name: 'Гость повтора', prog: Math.min(10, Math.floor(i / 4)), time: sec, done: false, failed: false, fin: null, track: 'utt1' });
    await sleep(55);
  }
  host.send({
    t: 'race_result',
    race_key: 'browser-replay',
    track: 'utt1',
    rows: [
      { user_id: hh.self.id, name: 'Хост повтора', place: 1, fin: null, time: 1, prog: 1, done: false, failed: true },
      { user_id: gh.self.id, name: 'Гость повтора', place: 2, fin: null, time: 1, prog: 0, done: false, failed: true },
    ],
  });
  for (let i = 0; i < 60; i += 1) {
    const res = await fetch(`http://127.0.0.1:${relayPort}/api/replays`);
    const data = await res.json();
    if (Array.isArray(data.recordings) && data.recordings.length) return data.recordings[0];
    await sleep(80);
  }
  throw new Error('запись не появилась в /api/replays');
}

const cdpState = { id: 0, pending: new Map(), exceptions: [] };
function cdpCall(method, params) {
  return new Promise((resolveCall) => {
    const id = ++cdpState.id;
    cdpState.pending.set(id, resolveCall);
    cdp.send(JSON.stringify({ id, method, params: params || {} }));
  });
}
async function evalJs(expression) {
  const out = await cdpCall('Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise: true,
  });
  if (out.result?.exceptionDetails) {
    throw new Error('eval exception: ' + (out.result.exceptionDetails.text || ''));
  }
  return out.result?.result?.value;
}
async function waitExpr(fn, timeoutMs, label) {
  const end = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < end) {
    last = await evalJs(`(${fn.toString()})()`);
    if (last) return last;
    await sleep(180);
  }
  throw new Error('timeout: ' + label + ' (last=' + JSON.stringify(last) + ')');
}
async function openPage(url) {
  for (let i = 0; i < 60; i += 1) {
    await sleep(120);
    try {
      const tabs = await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json();
      const page = tabs.find((t) => t.type === 'page');
      if (page) return page;
    } catch (_) {}
  }
  throw new Error('CDP не поднялся');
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
  const rec = await seedReplay();

  browser = spawn(chrome, [
    '--headless=new', '--disable-gpu', '--enable-unsafe-swiftshader',
    '--no-first-run', '--no-default-browser-check',
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${profile}`,
    `http://127.0.0.1:${relayPort}/replays.html`,
  ], { stdio: 'ignore' });
  const page = await openPage();
  cdp = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { cdp.once('open', res); cdp.once('error', rej); });
  cdp.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(String(raw)); } catch (_) { return; }
    if (msg.method === 'Runtime.exceptionThrown') cdpState.exceptions.push(msg.params.exceptionDetails);
    const pending = msg.id && cdpState.pending.get(msg.id);
    if (pending) { cdpState.pending.delete(msg.id); pending(msg); }
  });
  await cdpCall('Runtime.enable', {});
  await cdpCall('Page.enable', {});

  const card = await waitExpr(() => {
    const el = document.querySelector('.rep-card');
    if (!el) return null;
    const link = el.querySelector('.rep-open');
    return { text: el.textContent || '', href: link ? link.getAttribute('href') : '' };
  }, 8000, 'replays list card');
  if (!/Запись для браузера/.test(card.text) || !/Свободная|Сетевая игра/.test(card.text)
    || card.href !== '/?replay=' + rec.id) {
    throw new Error('карточка списка неверна: ' + JSON.stringify(card));
  }

  await cdpCall('Page.navigate', { url: `http://127.0.0.1:${relayPort}/?replay=${encodeURIComponent(rec.id)}` });
  const hud = await waitExpr(() => {
    const play = document.getElementById('rpPlay');
    const title = document.querySelector('#replayHud .rp-title');
    const seek = document.getElementById('rpSeek');
    const views = document.querySelectorAll('#rpViews button[data-replay-view]');
    const leaders = document.querySelector('#rpViews button[data-replay-view="leaders"]');
    const director = document.querySelector('#rpViews button[data-replay-view="director"]');
    if (!play || !title || !seek || !leaders || !director || views.length < 5) return null;
    return {
      title: title.textContent || '',
      max: Number(seek.max),
      views: views.length,
      leaders: leaders.textContent.trim(),
      directorDisabled: !!director.disabled,
    };
  }, 15000, 'replay hud');
  if (!/Запись для браузера/.test(hud.title) || !(hud.max > 0) || hud.leaders !== 'Лидеры') {
    throw new Error('HUD повтора неверен: ' + JSON.stringify(hud));
  }
  if (hud.directorDisabled) throw new Error('кнопка режиссёра disabled для записи с таймлайном: ' + JSON.stringify(hud));
  const edl = await evalJs(`(() => { const a = document.getElementById('rpEdlJson'); const b = document.getElementById('rpEdlCsv'); return !!(a && b); })()`);
  if (!edl) throw new Error('нет кнопок экспорта EDL повтора (BD-08b)');

  const t1 = await evalJs(`document.getElementById('rpTime').textContent`);
  await sleep(300);
  const t2 = await evalJs(`document.getElementById('rpTime').textContent`);
  if (t1 === t2) throw new Error('таймлайн повтора не идёт: ' + t1);

  /* Пауза, выбор камеры «Лидеры» и камеры за пилотом. */
  const controls = await evalJs(`(() => {
    document.getElementById('rpPlay').click();
    const paused = document.getElementById('rpPlay').textContent;
    const tBefore = document.getElementById('rpTime').textContent;
    const leadersBtn = document.querySelector('#rpViews button[data-replay-view="leaders"]');
    leadersBtn.click();
    const leadersSel = leadersBtn.classList.contains('sel');
    const pilotBtn = document.querySelector('#rpViews button[data-replay-view]:not([data-replay-view="overview"]):not([data-replay-view="leaders"]):not([data-replay-view="director"])');
    pilotBtn.click();
    const sel = pilotBtn.classList.contains('sel');
    const leadersCleared = !leadersBtn.classList.contains('sel');
    return { paused, tBefore, sel, leadersSel, leadersCleared };
  })()`);
  await sleep(250);
  const tAfter = await evalJs(`document.getElementById('rpTime').textContent`);
  if (!/Играть|Заново/.test(controls.paused) || !controls.sel || !controls.leadersSel
    || !controls.leadersCleared || controls.tBefore !== tAfter) {
    throw new Error('управление повтором не сработало: ' + JSON.stringify({ controls, tAfter }));
  }
  const canvas = await evalJs(`(() => { const c = document.querySelector('#app canvas'); return !!c && c.width > 0 && c.height > 0; })()`);
  if (!canvas) throw new Error('canvas повтора не создан');
  const replaySticks = await waitExpr(() => {
    const panel = document.getElementById('rpStickPanel');
    const title = document.getElementById('rpStickTitle');
    if (!panel || panel.hidden || !title || !title.textContent.trim()) return null;
    const dots = panel.querySelectorAll('.stick-dot');
    if (dots.length < 2) return null;
    return { title: title.textContent.trim(), dots: dots.length, left: dots[0].style.left, top: dots[0].style.top };
  }, 3000, 'replay pilot sticks');
  if (!replaySticks.title.includes('СТИКИ')) throw new Error('панель стиков повтора без заголовка: ' + JSON.stringify(replaySticks));

  /* Режиссёрский вид: кнопка включается на записи v2 с таймлайном,
     статус плана виден, камера/план выбираются автоматически. */
  await evalJs(`(() => {
    const s = document.getElementById('rpSeek');
    s.value = String(Math.min(Number(s.max), 3200));
    s.dispatchEvent(new Event('input', { bubbles: true }));
    s.dispatchEvent(new Event('change', { bubbles: true }));
    document.querySelector('#rpViews button[data-replay-view="director"]').click();
  })()`);
  const director = await waitExpr(() => {
    const btn = document.querySelector('#rpViews button[data-replay-view="director"]');
    const st = document.getElementById('rpDirStatus');
    if (!btn || !btn.classList.contains('sel') || !st || st.hidden) return null;
    const text = st.textContent || '';
    if (!text.includes('🎬') || !text.trim()) return null;
    return { text };
  }, 4000, 'replay director view');
  if (/Старт заезда/.test(director.text)) throw new Error('режиссёр остался на стартовом плане после перемотки: ' + JSON.stringify(director));
  const directorSticks = await evalJs(`(() => {
    const panel = document.getElementById('rpStickPanel');
    const p = panel && !panel.hidden ? { dots: panel.querySelectorAll('.stick-dot').length, title: (document.getElementById('rpStickTitle') || {}).textContent || '' } : null;
    return p;
  })()`);
  if (directorSticks && directorSticks.dots < 2) throw new Error('панель стиков режиссёра без падов: ' + JSON.stringify(directorSticks));
  await evalJs(`document.querySelector('#rpViews button[data-replay-view="overview"]').click()`);
  await waitExpr(() => {
    const btn = document.querySelector('#rpViews button[data-replay-view="overview"]');
    const st = document.getElementById('rpDirStatus');
    return btn && btn.classList.contains('sel') && st && st.hidden ? { ok: true } : null;
  }, 3000, 'replay director off');
  await waitExpr(() => {
    const panel = document.getElementById('rpStickPanel');
    return panel && panel.hidden ? { ok: true } : null;
  }, 2000, 'replay sticks hidden on overview');

  /* D-04: deep-link на момент и режиссёрский вид (?replay=id&t=3200&director=1). */
  await cdpCall('Page.navigate', {
    url: `http://127.0.0.1:${relayPort}/?replay=${encodeURIComponent(rec.id)}&director=1&t=3200`,
  });
  const deep = await waitExpr(() => {
    const btn = document.querySelector('#rpViews button[data-replay-view="director"]');
    const st = document.getElementById('rpDirStatus');
    const time = document.getElementById('rpTime');
    const play = document.getElementById('rpPlay');
    if (!btn || !st || !time || !play) return null;
    if (!btn.classList.contains('sel') || st.hidden) return null;
    return { time: time.textContent || '', status: st.textContent || '', play: play.textContent || '' };
  }, 15000, 'replay deep link');
  if (!/^3\.2 с/.test(deep.time)) {
    throw new Error('deep-link не перемотал повтор на 3.2 с: ' + JSON.stringify(deep));
  }
  if (!/Играть/.test(deep.play)) {
    throw new Error('deep-link должен открывать момент на паузе: ' + JSON.stringify(deep));
  }
  if (!/🎬/.test(deep.status)) {
    throw new Error('deep-link не включил режиссёрский вид: ' + JSON.stringify(deep));
  }
  if (cdpState.exceptions.length) {
    throw new Error('JS exceptions: ' + JSON.stringify(cdpState.exceptions.map(
      (e) => e.exception?.description || e.text || 'exception',
    )));
  }
  console.log(JSON.stringify({ ok: true, id: rec.id, hud, director, t1, t2 }));
  console.log('OK: браузер открыл список повторов и 3D-повтор заезда');
} catch (err) {
  console.error('FAIL: ' + (err && err.stack ? err.stack : err));
  process.exitCode = 1;
} finally {
  for (const s of sockets) s.close();
  try { cdp?.close(); } catch (_) {}
  try { browser?.kill(); } catch (_) {}
  try { relay?.kill(); } catch (_) {}
  await sleep(250);
  for (const dir of [dataDir, profile]) {
    try { rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  }
}
