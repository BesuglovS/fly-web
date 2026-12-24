#!/usr/bin/env node
/**
 * Браузерная проверка системы опыта/достижений:
 *  - финиш урока даёт XP, достижение и карточку пилота в окне финиша;
 *  - снимок ранга за сегодня не меняется от сегодняшнего XP (прогноз растёт);
 *  - скрытый/новый события показывают тост;
 *  - страница /pilot.html рисует ранг, график, статистику и достижения.
 * Без Chrome тест пропускается (код 0).
 *
 *   node tools/test-browser-pilot.mjs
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
const relayPort = 19600 + Math.floor(Math.random() * 200);
const cdpPort = 19800 + Math.floor(Math.random() * 200);
const dataDir = mkdtempSync(join(tmpdir(), 'fly-browser-pilot-relay-'));
const profile = mkdtempSync(join(tmpdir(), 'fly-browser-pilot-chrome-'));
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
const cdpState = { id: 0, pending: new Map(), exceptions: [] };
async function cdpCall(method, params) {
  return new Promise((resolveCall, reject) => {
    const id = ++cdpState.id;
    cdpState.pending.set(id, { resolve: resolveCall, reject });
    cdp.send(JSON.stringify({ id, method, params: params || {} }));
  });
}
async function evalPage(expression) {
  const out = await cdpCall('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  const res = out.result?.result;
  return res && 'value' in res ? res.value : undefined;
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

try {
  relay = spawn(process.execPath, [join(ROOT, 'relay', 'server.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(relayPort), FLY_DATA_DIR: dataDir, FLY_SYNC_TOKEN: '', FLY_SYNC_URL: '', FLY_EXPORT_TOKEN: '' },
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
  await new Promise((resolveOpen, reject) => { cdp.once('open', resolveOpen); cdp.once('error', reject); });
  cdp.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(String(raw)); } catch (_) { return; }
    if (msg.method === 'Runtime.exceptionThrown') cdpState.exceptions.push(msg.params.exceptionDetails);
    const pending = msg.id && cdpState.pending.get(msg.id);
    if (pending) { cdpState.pending.delete(msg.id); pending.resolve(msg); }
  });
  await cdpCall('Runtime.enable', {});
  await cdpCall('Page.enable', {});
  await sleep(2200);

  /* 1. Сброс пилота, закрытие стартового экрана, финиш урока. */
  const fin = await evalPage(`(() => { try {
    const quit = document.getElementById('stQuit');
    if (quit) quit.click();
    window.flyPilotReset();
    window.flyLoadLevel('takeoff');
    window.flyDebugCompleteLevel();
    return { ok:true, pilot: window.flyPilot(), summary: window.flyPilotSummary(),
      overlay: (document.getElementById('overlay')?.textContent || '').slice(0, 400),
      card: !!document.querySelector('#overlay .pilot-result-card') };
  } catch (e) { return { ok:false, error:String(e && (e.stack || e)) }; } })()`);
  console.log('finish=' + JSON.stringify({ ok: fin.ok, card: fin.card, error: fin.error, summary: fin.summary && {
    windowXp: fin.summary.windowXp, todayXp: fin.summary.todayXp, forecast: fin.summary.forecast.windowXp,
    unlocked: fin.summary.unlocked, rank: fin.summary.rank && fin.summary.rank.title } }));
  assert(fin && fin.ok, 'финиш урока упал: ' + (fin && fin.error));
  assert(fin.card, 'в окне финиша нет карточки пилота');
  assert(fin.overlay.includes('Первый шаг') || fin.overlay.includes('опыт') || fin.overlay.includes('XP'), 'в окне финиша нет текста опыта/достижения');
  const p = fin.pilot;
  assert(p.stats.levels.takeoff && p.stats.levels.takeoff.done, 'урок не записан в статистику пилота');
  assert(p.stats.levels.takeoff.clean === true, 'урок без рестартов не отмечен чистым');
  assert(Object.keys(p.dailyXp).length === 1, 'дневная корзина XP не создана');
  const dayXp = Object.values(p.dailyXp)[0];
  assert(dayXp >= 25 + 15 + 10 + 30, 'XP урока/серии/достижения не начислен: ' + dayXp);
  assert(p.achievements['first-lesson'], 'достижение «Первый шаг» не открыто');
  assert(p.pending.some(e => e.kind === 'lesson' && e.ref === 'takeoff'), 'событие урока не в очереди синхронизации');
  assert(fin.summary.windowXp === 0, 'сегодняшний снимок ранга не должен включать XP, набранный после сброса: ' + fin.summary.windowXp);
  assert(fin.summary.forecast.windowXp === dayXp, 'прогноз на завтра не равен дневной корзине: ' + fin.summary.forecast.windowXp);

  /* 2. Тост: новое событие карты даёт XP и уведомление. */
  const toast = await evalPage(`(() => { try {
    const res = window.flyPilotEvent({ kind:'map', ref:'meadow' });
    const el = document.querySelector('#pilotToasts .pilot-toast');
    return { ok:true, xp: res.xp, unlocked: (res.unlocked || []).map(a => a.id),
      toast: !!el, text: el ? el.textContent : '' };
  } catch (e) { return { ok:false, error:String(e && (e.stack || e)) }; } })()`);
  console.log('toast=' + JSON.stringify(toast));
  assert(toast && toast.ok, 'событие карты упало: ' + (toast && toast.error));
  assert(toast.xp > 0, 'карта не дала XP');
  assert(toast.unlocked.includes('first-map'), 'достижение первой карты не открыто');
  assert(toast.toast && toast.text.includes('Свободный полёт'), 'тост достижения не показан');

  /* 3. Рестарты и касания: счётчик рестартов уходит в событие урока. */
  const restart = await evalPage(`(() => { try {
    window.flyPilotReset();
    window.flyLoadLevel('slalom');
    window.flyDebugRestart();
    window.flyDebugCompleteLevel();
    return { ok:true, pilot: window.flyPilot() };
  } catch (e) { return { ok:false, error:String(e && (e.stack || e)) }; } })()`);
  assert(restart.ok, 'рестарт упал: ' + restart.error);
  const p2 = restart.pilot;
  assert(p2.stats.levels.slalom && p2.stats.levels.slalom.clean === false, 'после рестарта урок не должен быть чистым');
  assert(p2.stats.restarts >= 1, 'рестарт не учтён в статистике');

  /* 4. Страница «Лётная книжка» из того же localStorage. */
  await cdpCall('Page.navigate', { url: `http://127.0.0.1:${relayPort}/pilot.html` });
  await sleep(1800);
  const pageInfo = await evalPage(`(() => {
    try {
      const hero = document.getElementById('pilHero');
      const stats = document.getElementById('pilStats');
      return {
        ok: true,
        title: document.title,
        hero: hero ? hero.textContent.slice(0, 300) : '',
        rankTitle: (document.querySelector('.pil-rank-title') || {}).textContent || '',
        statsText: stats ? stats.textContent.slice(0, 200) : '',
        total: document.querySelectorAll('#pilAch .pil-ach').length,
        unlocked: document.querySelectorAll('#pilAch .pil-ach.unlocked').length,
        chart: !!document.getElementById('pilChart') && document.getElementById('pilChart').width > 0,
        auth: (document.getElementById('pilAuth') || {}).textContent || '',
        error: (document.getElementById('pilError') || {}).textContent || '',
      };
    } catch (e) { return { ok:false, error:String(e && (e.stack || e)) }; }
  })()`);
  console.log('pilotPage=' + JSON.stringify({ ok: pageInfo.ok, rankTitle: pageInfo.rankTitle,
    total: pageInfo.total, unlocked: pageInfo.unlocked, chart: pageInfo.chart, error: pageInfo.error }));
  assert(pageInfo && pageInfo.ok, 'страница пилота упала: ' + (pageInfo && pageInfo.error));
  assert(pageInfo.title.includes('Лётная книжка'), 'неверный заголовок страницы пилота');
  assert(pageInfo.rankTitle && pageInfo.hero.includes('XP'), 'карточка ранга не отрисована');
  assert(pageInfo.total >= 40, 'сетка достижений не отрисована: ' + pageInfo.total);
  assert(pageInfo.unlocked >= 1, 'открытые достижения не подсвечены на странице');
  assert(pageInfo.chart, 'график 30 дней не нарисован');
  assert(pageInfo.statsText.includes('Полёты'), 'статистика не отрисована');
  assert(!pageInfo.error, 'на странице пилота ошибка: ' + pageInfo.error);

  assert(cdpState.exceptions.length === 0, 'JS-исключения на страницах: ' + JSON.stringify(cdpState.exceptions.slice(0, 2)));
  console.log('OK: браузерная проверка опыта/достижений и «Лётной книжки»');
} finally {
  try { if (cdp) cdp.close(); } catch (_) {}
  try { if (browser) browser.kill(); } catch (_) {}
  try { if (relay) relay.kill(); } catch (_) {}
  await sleep(250);
  try { rmSync(profile, { recursive: true, force: true }); } catch (_) {}
  try { rmSync(dataDir, { recursive: true, force: true }); } catch (_) {}
}
