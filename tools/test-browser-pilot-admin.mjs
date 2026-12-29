#!/usr/bin/env node
/**
 * Браузерная проверка страницы «Лётные книжки участников» (/pilot-admin.html):
 *  - список участников рисуется из ответа /api/results/pilot_admin.php;
 *  - фильтры/сортировка уходят в запрос;
 *  - «Открыть» загружает карточку участника: ранг, график, статистику,
 *    достижения; URL получает ?user=;
 *  - «← К списку» закрывает карточку и убирает user из URL.
 * API подменяется в странице (auth-web/PHP в тесте нет), релей раздаёт
 * статику public/. Без Chrome тест пропускается (код 0).
 *
 *   node tools/test-browser-pilot-admin.mjs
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
const dataDir = mkdtempSync(join(tmpdir(), 'fly-browser-pilotadmin-relay-'));
const profile = mkdtempSync(join(tmpdir(), 'fly-browser-pilotadmin-chrome-'));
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
  if (out.result?.exceptionDetails) {
    throw new Error('JS: ' + JSON.stringify(out.result.exceptionDetails.exception?.description || out.result.exceptionDetails.text));
  }
  return res && 'value' in res ? res.value : undefined;
}
async function waitFor(expression, timeout = 5000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const v = await evalPage(expression);
    if (v) return v;
    await sleep(100);
  }
  return false;
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

const SERVER_NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const LIST = {
  ok: true, updatedAt: Math.floor(SERVER_NOW / 1000), authOk: true,
  total: 2, page: 1, per: 25, pages: 1,
  participants: [
    {
      user_id: 501, name: 'Анна Пилот', class_name: '7 В',
      rank: { day: '2026-12-20', windowXp: 150, index: 1, rankId: 'trainee', title: 'Пилот-стажёр' },
      xpTotal: 450, todayXp: 150, achievements: 1, flights: 5, flightSec: 600, gates: 20,
      hasStats: true, statsUpdatedAt: Math.floor(SERVER_NOW / 1000), lastActiveDay: '2026-12-20',
    },
    {
      user_id: 502, name: 'Иван Новичок', class_name: '8 А',
      rank: { day: '2026-12-20', windowXp: 0, index: 0, rankId: 'cadet', title: 'Курсант' },
      xpTotal: 0, todayXp: 0, achievements: 0, flights: 0, flightSec: 0, gates: 0,
      hasStats: false, statsUpdatedAt: 0, lastActiveDay: '',
    },
  ],
  facets: { classes: ['7 В', '8 А'] },
};
const DETAIL = {
  ok: true, updatedAt: Math.floor(SERVER_NOW / 1000), authOk: true,
  participant: { user_id: 501, name: 'Анна Пилот', class_name: '7 В' },
  state: {
    day: '2026-12-20',
    serverNow: SERVER_NOW,
    rank: { day: '2026-12-20', windowXp: 150, index: 1, rankId: 'trainee', title: 'Пилот-стажёр' },
    forecast: { day: '2026-12-21', windowXp: 150, index: 1, rankId: 'trainee', title: 'Пилот-стажёр' },
    dailyXp: { '2026-12-20': 150 },
    xpTotal: 450,
    achievements: { 'first-lesson': { at: SERVER_NOW - 4 * 3600 * 1000, verified: false } },
    nextUpdateAt: Date.UTC(2026, 11, 20, 20, 0, 0),
  },
  stats: {
    flights: 5, gates: 20, flightSec: 600, distanceKm: 2, restarts: 1,
    levels: { takeoff: { done: true, stars: 3, best: 12.5, runs: 2, clean: true, acro: false } },
    tracks: { 'utt1|angle': { done: true, stars: 3, best: 38, runs: 2, clean: true } },
    style: { softLanding: true, lowBattery: false, motorFail: false, cleanRun: true, cleanRuns: 1, acroTrack: false },
    maps: { meadow: true },
    online: { races: 1, wins: 0, podiums: 1, tournaments: 0, tournamentWins: 0, pair: 0, fullGrid: 0, compHeats: 0, ratedRaces: 0 },
    streak: { days: 2, best: 4, lastDay: '2026-12-20' },
    freeSec: 0,
  },
  hasStats: true,
  statsUpdatedAt: Math.floor(SERVER_NOW / 1000),
};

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
    'about:blank',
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

  const stub = `(() => {
    const LIST = ${JSON.stringify(LIST)};
    const DETAIL = ${JSON.stringify(DETAIL)};
    window.__paRequests = [];
    const realFetch = window.fetch.bind(window);
    window.fetch = function(url, opts){
      const s = String(url && url.url ? url.url : url);
      if(s.indexOf('/api/results/pilot_admin.php') === 0){
        window.__paRequests.push(s);
        const u = new URL(s, location.origin);
        const id = u.searchParams.get('id');
        let body = LIST, status = 200;
        if(id){
          if(String(id) === '501') body = DETAIL;
          else { status = 404; body = { error: 'Участник не найден' }; }
        }
        return Promise.resolve(new Response(JSON.stringify(body), {
          status, headers: { 'Content-Type': 'application/json' },
        }));
      }
      return realFetch(url, opts);
    };
  })();`;
  await cdpCall('Page.addScriptToEvaluateOnNewDocument', { source: stub });
  await cdpCall('Page.navigate', { url: `http://127.0.0.1:${relayPort}/pilot-admin.html` });

  const ready = await waitFor(`document.querySelectorAll('#paList table tbody tr').length >= 2`);
  assert(ready, 'список участников не отрисован');
  const listInfo = await evalPage(`(() => ({
    title: document.title,
    rows: document.querySelectorAll('#paList table tbody tr').length,
    summary: (document.getElementById('paSummary') || {}).textContent || '',
    classes: Array.from(document.querySelectorAll('#paClass option')).map(o => o.value),
    sort: (document.getElementById('paSort') || {}).value || '',
    detailHidden: !!document.getElementById('paDetail').hidden,
    authHidden: !!document.getElementById('paAuth').hidden,
    error: (document.getElementById('paError') || {}).textContent || '',
    firstRow: (document.querySelector('#paList table tbody tr') || {}).textContent || '',
  }))()`);
  console.log('list=' + JSON.stringify(listInfo));
  assert(listInfo.title.includes('Лётные книжки'), 'неверный заголовок страницы');
  assert(listInfo.rows === 2, 'в списке не две строки: ' + listInfo.rows);
  assert(listInfo.summary.includes('Участников: 2'), 'сводка списка не показана: ' + listInfo.summary);
  assert(listInfo.classes.includes('7 В') && listInfo.classes.includes('__none__'), 'фасеты классов не заполнены');
  assert(listInfo.sort === 'xp', 'по умолчанию сортировка должна быть по убыванию XP: ' + listInfo.sort);
  assert(listInfo.firstRow.includes('Анна Пилот') && listInfo.firstRow.includes('Пилот-стажёр'), 'строка участника без имени/ранга');
  assert(listInfo.detailHidden, 'карточка участника должна быть скрыта до выбора');
  assert(!listInfo.error, 'ошибка страницы: ' + listInfo.error);

  /* Открыть книжку первого участника. */
  await evalPage(`document.querySelector('#paList button.pa-open').click()`);
  const detailReady = await waitFor(`!document.getElementById('paDetail').hidden && !!document.querySelector('#paHero .pil-rank-title')`);
  assert(detailReady, 'карточка участника не открылась');
  await sleep(250);
  const detailInfo = await evalPage(`(() => ({
    name: (document.getElementById('paDetailName') || {}).textContent || '',
    hero: (document.getElementById('paHero') || {}).textContent || '',
    rank: (document.querySelector('#paHero .pil-rank-title') || {}).textContent || '',
    stats: (document.getElementById('paStats') || {}).textContent || '',
    statsMeta: (document.getElementById('paStatsMeta') || {}).textContent || '',
    achTotal: document.querySelectorAll('#paAch .pil-ach').length,
    achUnlocked: document.querySelectorAll('#paAch .pil-ach.unlocked').length,
    chartW: (document.getElementById('paChart') || {}).width || 0,
    chartMeta: (document.getElementById('paChartMeta') || {}).textContent || '',
    noteHidden: !!document.getElementById('paDetailNote').hidden,
    search: location.search,
    reqs: window.__paRequests.slice(),
  }))()`);
  console.log('detail=' + JSON.stringify({
    name: detailInfo.name, rank: detailInfo.rank, achTotal: detailInfo.achTotal,
    achUnlocked: detailInfo.achUnlocked, chartW: detailInfo.chartW, noteHidden: detailInfo.noteHidden,
    search: detailInfo.search,
  }));
  assert(detailInfo.name === 'Анна Пилот', 'имя участника в карточке неверно: ' + detailInfo.name);
  assert(detailInfo.rank === 'Пилот-стажёр', 'ранг в карточке неверен: ' + detailInfo.rank);
  assert(detailInfo.hero.includes('450 XP'), 'общий опыт (xpTotal) не показан в карточке');
  assert(detailInfo.hero.includes('XP за 30 дней'), 'окно 30 дней не показано');
  assert(detailInfo.stats.includes('Полёты') && detailInfo.stats.includes('5'), 'статистика полётов не отрисована');
  assert(detailInfo.statsMeta.includes('обновлено'), 'время синхронизации статистики не показано');
  assert(detailInfo.achTotal >= 40, 'сетка достижений не отрисована: ' + detailInfo.achTotal);
  assert(detailInfo.achUnlocked === 1, 'открытые достижения не подсвечены: ' + detailInfo.achUnlocked);
  assert(detailInfo.chartW > 0 && detailInfo.chartMeta.includes('Сумма за окно'), 'график 30 дней не нарисован');
  assert(detailInfo.noteHidden, 'при hasStats=true примечание о статистике не должно показываться');
  assert(detailInfo.search.includes('user=501'), 'URL не содержит user=501: ' + detailInfo.search);
  assert(detailInfo.reqs.some((u) => u.includes('id=501')), 'запрос карточки не ушёл');

  /* Фильтр: поиск уходит в API и URL, карточка остаётся открытой. */
  await evalPage(`(() => {
    const q = document.getElementById('paQ');
    q.value = 'иван';
    document.getElementById('paListForm').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    return true;
  })()`);
  const filtered = await waitFor(`window.__paRequests.some(u => u.includes('q='))`);
  assert(filtered, 'поиск не отправил запрос с q');
  const afterFilter = await evalPage(`({ search: location.search, reqs: window.__paRequests.slice(), detailHidden: !!document.getElementById('paDetail').hidden })`);
  assert(afterFilter.reqs.some((u) => u.includes('q=%D0%B8%D0%B2%D0%B0%D0%BD') || u.includes('q=иван')), 'q не ушёл в запрос');
  assert(afterFilter.search.includes('user=501'), 'фильтр потерял открытую карточку из URL');
  assert(!afterFilter.detailHidden, 'фильтр закрыл карточку');

  /* Назад к списку: карточка скрыта, user убран из URL. */
  await evalPage(`document.getElementById('paBack').click()`);
  const backOk = await waitFor(`document.getElementById('paDetail').hidden && !location.search.includes('user=')`);
  assert(backOk, 'кнопка «К списку» не скрыла карточку/не убрала user из URL');

  assert(cdpState.exceptions.length === 0, 'JS-исключения на странице: ' + JSON.stringify(cdpState.exceptions.slice(0, 2)));
  console.log('OK: браузерная проверка «Лётных книжек участников» (администратор)');
} finally {
  try { if (cdp) cdp.close(); } catch (_) {}
  try { if (browser) browser.kill(); } catch (_) {}
  try { if (relay) relay.kill(); } catch (_) {}
  await sleep(250);
  try { rmSync(profile, { recursive: true, force: true }); } catch (_) {}
  try { rmSync(dataDir, { recursive: true, force: true }); } catch (_) {}
}
