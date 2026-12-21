#!/usr/bin/env node
/**
 * Браузерная проверка режима студии:
 *   живой релей + Chrome-хост директорской комнаты, два WS-гонщика шлют
 *   st/race; на странице наблюдателя проверяются студийный план (дуэль),
 *   плашка фокуса и лента событий, колонка отставания, ручной override и
 *   выключение студии без JS-исключений.
 *
 *   node tools/test-browser-studio.mjs
 *   CHROME_BIN=/usr/bin/google-chrome node tools/test-browser-studio.mjs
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
const relayPort = 19900 + Math.floor(Math.random() * 80);
const cdpPort = 19990 + Math.floor(Math.random() * 80);
const dataDir = mkdtempSync(join(tmpdir(), 'fly-studio-relay-'));
const profile = mkdtempSync(join(tmpdir(), 'fly-studio-chrome-'));
const adminKey = 'studio-test-key';
let relay = null;
let browser = null;
let cdp = null;
const sockets = [];
let stTimer = null;
let raceTimer = null;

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
    send(obj) { try { ws.send(JSON.stringify(obj)); } catch (_) {} },
    wait(match, ms = 4000) {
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

try {
  relay = spawn(process.execPath, [join(ROOT, 'relay', 'server.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(relayPort),
      FLY_DATA_DIR: dataDir,
      ADMIN_KEY: adminKey,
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
    '--window-size=1280,800',
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${profile}`,
    `http://127.0.0.1:${relayPort}/?lan&debug&admin=${adminKey}&director=1`,
  ], { stdio: 'ignore' });

  let page = null;
  for (let i = 0; i < 60; i += 1) {
    await sleep(120);
    try {
      const tabs = await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json();
      page = tabs.find((t) => t.type === 'page');
      if (page) break;
    } catch (_) {}
  }
  if (!page) throw new Error('CDP не поднялся');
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

  await waitExpr(() => {
    const s = window.flyDebugNet && window.flyDebugNet.snapshot();
    return !!(s && s.relayReady);
  }, 12000, 'relayReady');
  await waitExpr(() => {
    const b = document.getElementById('netDirector');
    return !!(b && !b.disabled);
  }, 8000, 'netDirector button');
  await evalJs('document.getElementById("netDirector").click()');
  const room = await waitExpr(() => {
    const s = flyDebugNet && flyDebugNet.snapshot();
    return s && s.active && s.roomId ? s : null;
  }, 8000, 'director room');

  const guests = [];
  for (const name of ['Аня', 'Боря']) {
    const g = wsClient();
    await g.open;
    g.send({ t: 'hello', name });
    await g.wait((m) => m.t === 'hello');
    g.send({ t: 'join', roomId: room.roomId });
    await g.wait((m) => m.t === 'welcome');
    guests.push(g);
  }
  await waitExpr(() => {
    const s = flyDebugNet && flyDebugNet.snapshot();
    return !!(s && s.peers.filter((p) => p.open).length >= 2);
  }, 8000, 'host sees two guests');

  await evalJs('flyDebugNet.start()');
  await waitExpr(() => {
    const s = flyDebugNet && flyDebugNet.snapshot();
    return !!(s && s.active && s.raceActive);
  }, 8000, 'race started');
  await evalJs(`(() => {
    const r = window.flyDebugRace;
    r.active = true; r.phase = 'running';
    r.startedAt = performance.now() - 5000;
    r.countdown = 0; r.countdownEndsAt = 0;
  })()`);

  stTimer = setInterval(() => {
    const t = Date.now() / 1000;
    guests[0].send({ t: 'st', p: [0.2 * Math.sin(t), 2.5, 4 + 2 * Math.sin(t * 0.5)], q: [0, 0, 0, 1],
      s: [0.55 * Math.sin(t * 1.7), 0.35 * Math.cos(t * 1.3), 0.4 * Math.cos(t), -0.3 * Math.sin(t * 0.9)] });
    guests[1].send({ t: 'st', p: [0.6 + 0.2 * Math.cos(t), 2.6, 5 + 2 * Math.sin(t * 0.5)], q: [0, 0, 0, 1],
      s: [-0.45 * Math.cos(t * 1.5), -0.25 * Math.sin(t * 1.1), 0.5 * Math.sin(t * 1.8), 0.35 * Math.cos(t * 0.8)] });
  }, 55);
  raceTimer = setInterval(() => {
    guests[0].send({ t: 'race', name: 'Аня', prog: 10, time: 5.0, done: false, failed: false, fin: null, track: 'utt1' });
    guests[1].send({ t: 'race', name: 'Боря', prog: 9, time: 5.0, done: false, failed: false, fin: null, track: 'utt1' });
  }, 160);

  const hud = await waitExpr(() => {
    const h = document.getElementById('specHud');
    if (!h || !h.classList.contains('studio')) return null;
    const btn = document.querySelector('#specViews .studio-toggle.on');
    const title = document.getElementById('studioCardTitle');
    const body = document.getElementById('studioCardBody');
    const table = document.getElementById('specTableBody');
    if (!btn || !title || !body || !table) return null;
    const rows = table.querySelectorAll('.st-row');
    if (!rows.length || !table.querySelector('.st-gap')) return null;
    const titleText = title.textContent || '';
    const bodyText = body.textContent || '';
    const focusRows = table.querySelectorAll('.st-row.focus').length;
    if (!titleText || titleText === 'Старт' || !bodyText.includes('Ворота') || focusRows < 1) return null;
    const pip = document.getElementById('studioPipLabel');
    const pipName = document.getElementById('studioPipName');
    const stickWidgets = Array.from(body.querySelectorAll('.stick-widget'))
      .filter((w) => !w.hidden && w.querySelectorAll('.stick-dot').length === 2);
    const firstDot = stickWidgets.length ? stickWidgets[0].querySelector('.stick-dot') : null;
    const pipSticks = document.getElementById('studioPipSticks');
    const pipStickDots = pipSticks ? pipSticks.querySelectorAll('.stick-dot') : [];
    return {
      badge: (document.getElementById('specBadge') || {}).textContent || '',
      title: titleText,
      body: bodyText,
      btn: btn.textContent || '',
      focusRows,
      context: (document.getElementById('studioContext') || {}).textContent || '',
      mapTitle: (document.getElementById('specMapTitle') || {}).textContent || '',
      pipShown: !!(pip && pip.classList.contains('show')),
      pipName: (pipName && pipName.textContent) || '',
      stickCount: stickWidgets.length,
      stickLeft: firstDot ? firstDot.style.left : '',
      pipSticks: !!(pipSticks && !pipSticks.hidden && pipStickDots.length === 2),
    };
  }, 9000, 'studio HUD');
  if (!hud.badge.includes('СТУДИЯ') || !hud.title.trim() || !hud.body.includes('Ворота')) {
    throw new Error('студийная плашка пустая: ' + JSON.stringify(hud));
  }
  if (!hud.body.includes('до финиша')) {
    throw new Error('в карточке фокуса нет прогресса до финиша: ' + JSON.stringify(hud));
  }
  if (!hud.context.includes('НАБЛЮДАТЕЛЕМ')) {
    throw new Error('нет контекста заезда: ' + JSON.stringify(hud));
  }
  if (hud.focusRows < 1) throw new Error('в таблице нет подсветки фокуса: ' + JSON.stringify(hud));
  if (!hud.pipShown || !hud.pipName) {
    throw new Error('в дуэли нет PiP-окна FPV: ' + JSON.stringify(hud));
  }
  if (hud.pipName !== 'Боря') {
    throw new Error('PiP должен показывать преследователя (Боря): ' + JSON.stringify(hud));
  }
  if (hud.stickCount < 1) throw new Error('в карточке фокуса нет падов стиков: ' + JSON.stringify(hud));
  if (!hud.pipSticks) throw new Error('в PiP нет падов стиков преследователя: ' + JSON.stringify(hud));
  const movedFn = new Function(`
    return function(){
      const body = document.getElementById('studioCardBody');
      const w = body && body.querySelector('.stick-widget');
      const dot = w && w.querySelector('.stick-dot');
      return (dot && dot.style.left && dot.style.left !== ${JSON.stringify(hud.stickLeft)})
        ? { left: dot.style.left, pip: !!(document.querySelector('#studioPipSticks .stick-dot')) }
        : null;
    };
  `)();
  const movedSticks = await waitExpr(movedFn, 3000, 'studio sticks move');
  if (!movedSticks) throw new Error('пады стиков в карточке не обновляются');
  const broadcastSticks = await waitExpr(() => {
    try {
      const o = JSON.parse(localStorage.getItem('fly-studio-broadcast') || 'null');
      if (!o || !o.sticks) return null;
      const focus = Array.isArray(o.sticks.focus) ? o.sticks.focus : [];
      const pip = o.sticks.pip || null;
      const first = focus[0] || pip;
      if (!first || !Number.isFinite(Number(first.lx))) return null;
      return { focus: focus.length, pip: !!pip, lx: Number(first.lx) };
    } catch (_) { return null; }
  }, 4000, 'broadcast sticks snapshot');
  if (!broadcastSticks.focus && !broadcastSticks.pip) {
    throw new Error('в снапшоте OBS-оверлея нет стиков: ' + JSON.stringify(broadcastSticks));
  }
  const desk = await waitExpr(() => {
    const d = document.getElementById('studioDesk');
    if (!d || d.hidden) return null;
    const bits = d.querySelectorAll('.desk-bit');
    const preview = document.getElementById('studioDeskPreview');
    return bits.length >= 6 && preview && preview.textContent.trim() !== '—'
      ? { bits: bits.length, preview: preview.textContent.trim() } : null;
  }, 4000, 'studio desk v2');
  if (!desk || desk.bits < 6) throw new Error('пульт v2 не отрисован: ' + JSON.stringify(desk));

  await evalJs('document.getElementById("specLayoutBtn").click()');
  const compactLayout = await waitExpr(() => {
    const h = document.getElementById('specHud');
    const b = document.getElementById('specLayoutBtn');
    if (!h || !b || !h.classList.contains('studio-compact')) return null;
    return { btn: b.textContent || '' };
  }, 3000, 'compact layout');
  await evalJs('document.getElementById("specLayoutBtn").click()');
  const cleanLayout = await waitExpr(() => {
    const h = document.getElementById('specHud');
    if (!h || !h.classList.contains('studio-clean') || h.classList.contains('studio-compact')) return null;
    return true;
  }, 3000, 'clean layout');
  await evalJs('document.getElementById("specLayoutBtn").click()');
  await waitExpr(() => {
    const h = document.getElementById('specHud');
    return !!(h && !h.classList.contains('studio-clean') && !h.classList.contains('studio-compact'));
  }, 3000, 'full layout');

  await evalJs('window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyB", bubbles: true }))');
  const hotLayout = await waitExpr(() => {
    const h = document.getElementById('specHud');
    const b = document.getElementById('specLayoutBtn');
    if (!h || !h.classList.contains('studio-compact') || !b) return null;
    return b.textContent || '';
  }, 3000, 'hotkey layout');
  await evalJs('window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyB", bubbles: true }))');
  await evalJs('window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyB", bubbles: true }))');
  await waitExpr(() => {
    const h = document.getElementById('specHud');
    return !!(h && !h.classList.contains('studio-clean') && !h.classList.contains('studio-compact'));
  }, 3000, 'hotkey full layout');

  clearInterval(raceTimer);
  raceTimer = null;
  /* Лидер на последних воротах — студия переходит на камеру у ворот. */
  guests[0].send({ t: 'race', name: 'Аня', prog: 39, time: 10.0, done: false, failed: false, fin: null, track: 'utt1' });
  guests[1].send({ t: 'race', name: 'Боря', prog: 20, time: 10.0, done: false, failed: false, fin: null, track: 'utt1' });
  const gateView = await waitExpr(() => {
    const badge = document.getElementById('specBadge');
    const title = document.getElementById('studioCardTitle');
    const bt = (badge && badge.textContent) || '';
    const tt = (title && title.textContent) || '';
    if (!bt.includes('ВОРОТА') || !tt.includes('Ворота')) return null;
    return { badge: bt, title: tt };
  }, 5000, 'gate camera shot');
  guests[0].send({ t: 'race', name: 'Аня', prog: 40, time: 12.3, done: true, failed: false, fin: 12.3, track: 'utt1' });
  const finished = await waitExpr(() => {
    const feed = document.getElementById('studioFeed');
    const badge = document.getElementById('specBadge');
    const text = (feed && feed.textContent) || '';
    const bt = (badge && badge.textContent) || '';
    if (!text.includes('Финиш') || !bt.includes('СТУДИЯ')) return null;
    const row = feed.querySelector('.studio-event[data-clock]');
    return { feed: text, badge: bt, eventClock: row ? row.dataset.clock : '' };
  }, 5000, 'finish event feed');
  if (!finished.eventClock) throw new Error('у события ленты нет таймкода для повтора: ' + JSON.stringify(finished));

  /* Клик по событию ленты запускает повтор именно этого момента (REPLAY-рамка). */
  await evalJs('document.querySelector("#studioFeed .studio-event").click()');
  const eventReplay = await waitExpr(() => {
    const frame = document.getElementById('studioReplayFrame');
    const badge = document.getElementById('specBadge');
    if (!frame || frame.hidden || !badge || !badge.textContent.includes('ПОВТОР')) return null;
    return { badge: badge.textContent, label: (frame.querySelector('span') || {}).textContent || '' };
  }, 2000, 'replay by feed event');
  if (!/REPLAY/.test(eventReplay.label)) throw new Error('нет метки REPLAY: ' + JSON.stringify(eventReplay));
  await waitExpr(() => {
    const frame = document.getElementById('studioReplayFrame');
    return frame && frame.hidden ? { ok: true } : null;
  }, 5000, 'event replay ended');

  await evalJs('document.querySelector("#specViews button[data-view=\\"overview\\"]").click()');
  const manual = await waitExpr(() => {
    const tag = document.getElementById('studioTag');
    const title = document.getElementById('studioCardTitle');
    const btn = document.querySelector('#specViews .studio-toggle');
    const lock = document.querySelector('#specViews .studio-lock');
    if (!tag || tag.textContent !== 'РУЧНОЙ ВЫБОР') return null;
    if (!lock || lock.style.display === 'none') return null;
    return {
      tag: tag.textContent,
      title: (title && title.textContent) || '',
      btn: (btn && btn.textContent) || '',
      lockShown: true,
    };
  }, 4000, 'manual override');
  if (!manual.btn.includes('с')) throw new Error('нет отсчёта ручного override: ' + JSON.stringify(manual));

  await evalJs('document.querySelector("#specViews .studio-lock").click()');
  const locked = await waitExpr(() => {
    const tag = document.getElementById('studioTag');
    const btn = document.querySelector('#specViews .studio-toggle');
    const lock = document.querySelector('#specViews .studio-lock');
    if (!tag || !tag.textContent.includes('🔒') || !btn || !lock) return null;
    if (!btn.textContent.includes('🔒') || lock.textContent !== '🔒') return null;
    return { tag: tag.textContent, btn: btn.textContent, lock: lock.textContent };
  }, 4000, 'manual lock');

  /* Клик по «Студия» при ручном выборе возвращает авто, не выключая студию. */
  await evalJs('document.querySelector("#specViews .studio-toggle").click()');
  const backAuto = await waitExpr(() => {
    const h = document.getElementById('specHud');
    const tag = document.getElementById('studioTag');
    const badge = document.getElementById('specBadge');
    if (!h || !h.classList.contains('studio') || !tag || tag.textContent !== 'СТУДИЯ') return null;
    return { badge: (badge && badge.textContent) || '' };
  }, 4000, 'return to auto');

  /* Новые возможности режиссёра: фильтр ленты, звук, freecam, повтор −10 с. */
  await evalJs('document.getElementById("studioFeedBtn").click()');
  const feedFilter = await waitExpr(() => {
    const b = document.getElementById('studioFeedBtn');
    return b && b.textContent.includes('крупные') ? { text: b.textContent } : null;
  }, 2000, 'feed filter');
  await evalJs('document.getElementById("studioSoundBtn").click()');
  const soundBtn = await waitExpr(() => {
    const b = document.getElementById('studioSoundBtn');
    return b && b.textContent.includes('🔊') ? { text: b.textContent } : null;
  }, 2000, 'sound toggle');

  /* Пульт режиссёра: открытие, сохранение настроек, пресеты камер. */
  await evalJs('document.getElementById("studioTuneBtn").click()');
  const tunePanel = await waitExpr(() => {
    const p = document.getElementById('studioTune');
    const a = document.getElementById('stAggr');
    const d = document.getElementById('stDelay');
    if (!p || p.hidden || !a || !d) return null;
    return { hidden: p.hidden };
  }, 2000, 'tuner panel');
  await evalJs(`(() => {
    const set = (id, v) => { const el = document.getElementById(id); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); };
    set('stAggr', '0.8');
    set('stDelay', '2');
  })()`);
  const tuneSaved = await waitExpr(() => {
    try{
      const o = JSON.parse(localStorage.getItem('pioneer-web-fly-studio-cfg') || 'null');
      if (!o || Math.abs(Number(o.aggression) - 0.8) > 0.001) return null;
      if (Math.abs(Number(o.delayMs) - 2) > 0.001) return null;
      return { aggression: o.aggression, delayMs: o.delayMs };
    }catch(_){ return null; }
  }, 2000, 'tuner persisted');
  await evalJs(`(() => {
    const el = document.getElementById('stDelay');
    el.value = '0';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await evalJs(`(() => {
    const b = document.querySelector('#studioTune .st-cam[data-cam="1"]');
    b.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
  })()`);
  const presetSaved = await waitExpr(() => {
    try{
      const o = JSON.parse(localStorage.getItem('pioneer-web-fly-studio-cfg') || 'null');
      const c = o && Array.isArray(o.cams) ? o.cams[0] : null;
      return c && Number.isFinite(Number(c.x)) && Number.isFinite(Number(c.fov)) ? c : null;
    }catch(_){ return null; }
  }, 2000, 'camera preset saved');
  await evalJs('document.querySelector("#studioTune .st-cam[data-cam=\\"1\\"]").click()');
  await waitExpr(() => {
    const b = document.querySelector('#specViews .studio-freecam');
    const badge = document.getElementById('specBadge');
    return b && b.classList.contains('on') && badge && badge.textContent.includes('ОПЕРАТОР')
      ? { ok: true } : null;
  }, 2500, 'camera preset applied');
  await evalJs('document.querySelector("#specViews .studio-freecam").click()');
  await waitExpr(() => {
    const b = document.querySelector('#specViews .studio-freecam');
    return b && !b.classList.contains('on') ? { ok: true } : null;
  }, 2500, 'preset freecam off');

  await evalJs('document.querySelector("#specViews .studio-freecam").click()');
  const freecam = await waitExpr(() => {
    const b = document.querySelector('#specViews .studio-freecam');
    const badge = document.getElementById('specBadge');
    return b && b.classList.contains('on') && badge && badge.textContent.includes('ОПЕРАТОР')
      ? { btn: b.textContent, badge: badge.textContent } : null;
  }, 2500, 'freecam on');
  await evalJs('document.querySelector("#specViews .studio-freecam").click()');
  await waitExpr(() => {
    const b = document.querySelector('#specViews .studio-freecam');
    return b && !b.classList.contains('on') ? { ok: true } : null;
  }, 2500, 'freecam off');
  await evalJs('document.querySelector("#specViews .studio-instant").click()');
  const instant = await waitExpr(() => {
    const b = document.querySelector('#specViews .studio-instant');
    const badge = document.getElementById('specBadge');
    const frame = document.getElementById('studioReplayFrame');
    if (!b || !b.classList.contains('on') || !badge || !badge.textContent.includes('ПОВТОР')) return null;
    if (!frame || frame.hidden) return null;
    return { badge: badge.textContent };
  }, 3000, 'instant replay');
  await evalJs('document.querySelector("#specViews .studio-instant").click()');
  await waitExpr(() => {
    const frame = document.getElementById('studioReplayFrame');
    return frame && frame.hidden ? { ok: true } : null;
  }, 2500, 'instant replay frame hidden');

  await evalJs('document.querySelector("#specViews .studio-toggle").click()');
  const off = await waitExpr(() => {
    const h = document.getElementById('specHud');
    const btn = document.querySelector('#specViews .studio-toggle');
    if (!h || h.classList.contains('studio') || !btn) return null;
    return { btn: btn.textContent || '', on: btn.classList.contains('on') };
  }, 4000, 'studio off');
  if (off.on) throw new Error('кнопка студии осталась активной');

  clearInterval(stTimer);
  stTimer = null;
  /* Внешний OBS-оверлей (отдельная browser-source, не iframe из-за CSP
     frame-src 'none'): читает последний снапшот из localStorage и рисует пады
     стиков даже в clean-раскладке. */
  await cdpCall('Page.navigate', { url: `http://127.0.0.1:${relayPort}/broadcast-overlay.html?layout=clean` });
  await sleep(350);
  const overlaySticks = await waitExpr(() => {
    const root = document.getElementById('ovRoot');
    const sticks = document.getElementById('ovSticks');
    if (!root || !sticks || sticks.hidden) return null;
    const dots = sticks.querySelectorAll('.ov-pad-dot');
    if (dots.length < 2) return null;
    return { layout: root.dataset.layout || '', dots: dots.length, left: dots[0].style.left,
      title: (document.getElementById('ovSticksTitle') || {}).textContent || '' };
  }, 5000, 'broadcast overlay sticks');
  if (overlaySticks.layout !== 'clean') {
    throw new Error('OBS-оверлей: блок стиков должен быть виден и в clean-раскладке: ' + JSON.stringify(overlaySticks));
  }
  if (cdpState.exceptions.length) {
    throw new Error('JS exceptions: ' + JSON.stringify(
      cdpState.exceptions.map((e) => e.exception?.description || e.text),
    ));
  }
  console.log(JSON.stringify({
    ok: true,
    room: room.roomId,
    hud: { badge: hud.badge, title: hud.title, context: hud.context, focusRows: hud.focusRows,
      pip: { shown: hud.pipShown, name: hud.pipName } },
    gateView,
    layouts: { compact: compactLayout, clean: cleanLayout, hotLayout },
    finish: finished.feed,
    eventReplay,
    manual,
    locked,
    backAuto,
    off,
    features: { feedFilter, soundBtn, tunePanel, tuneSaved, presetSaved, freecam, instant, desk },
    sticks: { card: hud.stickCount, pip: hud.pipSticks, overlay: overlaySticks },
  }));
  console.log('OK: режим студии — план, события, раскладки, фиксация и возврат к авто');
} catch (err) {
  console.error('FAIL: ' + (err && err.stack ? err.stack : err));
  process.exitCode = 1;
} finally {
  if (stTimer) clearInterval(stTimer);
  if (raceTimer) clearInterval(raceTimer);
  for (const s of sockets) { try { s.close(); } catch (_) {} }
  try { cdp?.close(); } catch (_) {}
  try { browser?.kill(); } catch (_) {}
  try { relay?.kill(); } catch (_) {}
  await sleep(300);
  try { rmSync(profile, { recursive: true, force: true }); } catch (_) {}
  try { rmSync(dataDir, { recursive: true, force: true }); } catch (_) {}
}
