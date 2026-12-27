#!/usr/bin/env node
/**
 * Браузерная проверка NPC одиночных гонок: настройки в списке трасс,
 * старт после отсчёта, табло, ошибки (промах и рамка), возврат, пауза,
 * перезапуск без NPC и безопасность маршрутов на всех 15 трассах.
 * Без Chrome тест пропускается (код 0).
 *
 *   node tools/test-browser-npc-race.mjs
 *   CHROME_BIN=/usr/bin/google-chrome node tools/test-browser-npc-race.mjs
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
const relayPort = 20600 + Math.floor(Math.random() * 200);
const cdpPort = 20800 + Math.floor(Math.random() * 200);
const dataDir = mkdtempSync(join(tmpdir(), 'fly-npc-race-relay-'));
const profile = mkdtempSync(join(tmpdir(), 'fly-npc-race-chrome-'));
let relay = null, browser = null, cdp = null;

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
async function waitFor(expr, timeoutMs, intervalMs = 150) {
  const end = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < end) {
    last = await ev(expr);
    if (last && last.done) return last;
    await sleep(intervalMs);
  }
  return last;
}

function startRaceScript(trackId, count, difficulty) {
  return `(() => { try {
    const $ = (s) => document.querySelector(s);
    if (!$('#startScreen').classList.contains('show')) $('#menuBtn').click();
    if (!$('#startScreen').classList.contains('show')) return { ok:false, error:'start screen did not open' };
    const back = $('#stBack');
    if (back) back.click();
    const racesBtn = document.querySelector('button[data-target="races"]');
    if (!racesBtn) return { ok:false, error:'races entry missing' };
    racesBtn.click();
    const cnt = $('#stNpcCount');
    const diff = $('#stNpcDiff');
    if (!cnt || !diff) return { ok:false, error:'npc controls missing in races list' };
    diff.value = '${difficulty}';
    diff.dispatchEvent(new Event('change', { bubbles:true }));
    cnt.value = '${count}';
    cnt.dispatchEvent(new Event('change', { bubbles:true }));
    const hint = ($('#stNpcHint') || {}).textContent || '';
    const diffDisabled = !!diff.disabled;
    const track = document.querySelector('#stCard button[data-id="${trackId}"]');
    if (!track) return { ok:false, error:'track button missing' };
    track.click();
    return { ok:true, hint, diffDisabled, saved: localStorage.getItem('pioneer-web-fly-npc') };
  } catch (e) { return { ok:false, error:String(e && (e.stack || e)) }; } })()`;
}

function snapPilots(info) {
  return (info && info.pilots ? info.pilots : []).map((p) => [p.x, p.y, p.z, p.travel, p.gateIndex, p.speed]);
}
function sameSnap(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) for (let j = 0; j < a[i].length; j++) {
    if (Math.abs(a[i][j] - b[i][j]) > 1e-9) return false;
  }
  return true;
}
function movedSnap(a, b) {
  if (a.length !== b.length) return 0;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.hypot(a[i][0] - b[i][0], a[i][1] - b[i][1], a[i][2] - b[i][2]);
  return sum;
}

try {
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
    '--no-first-run', '--no-default-browser-check',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`,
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
    if (pending) { cdpState.pending.delete(msg.id); pending.resolve(msg); }
  });
  await cdpCall('Runtime.enable', {});

  const problems = [];
  /* В preflight Chrome может грузить module-init дольше 2.2 с — ждём хуки. */
  let hooks = false;
  for (let i = 0; i < 100 && !hooks; i++) {
    await sleep(200);
    hooks = await ev(`typeof window.flyDebugNpcRace === 'function' && typeof window.flyDebugNpcRaceForce === 'function'`).catch(() => false);
  }
  if (!hooks) throw new Error('отладочные хуки гонки NPC не найдены');

  /* --- 1. UTT-5, 1 эксперт: выбор в списке трасс, отсчёт, старт, финиш --- */
  const s1 = await ev(startRaceScript('utt5', 1, 'expert'));
  if (!s1.ok) throw new Error('не удалось запустить UTT-5: ' + JSON.stringify(s1));
  if (!/Соперники:\s*1/.test(s1.hint) || !/Эксперт/.test(s1.hint)) problems.push(`подсказка настроек гонки: «${s1.hint}»`);
  const pre = await ev('window.flyDebugNpcRace()');
  if (!pre.active || pre.count !== 1 || pre.lvId !== 'utt5' || pre.difficulty !== 'expert') {
    problems.push(`utt5/1: state=${JSON.stringify({ active:pre.active, count:pre.count, lvId:pre.lvId, diff:pre.difficulty })}`);
  }
  if (pre.closed !== false) problems.push('utt5: маршрут должен быть открытым (старт → кольца → посадка)');
  if (pre.routeLength < 100 || pre.gateDists.length !== 9) problems.push(`utt5: длина ${pre.routeLength}, ворот ${pre.gateDists.length}`);
  if (!pre.routeSafe) problems.push('utt5: линия маршрута пересекает препятствие');
  const gd0 = pre.gateDists;
  for (let i = 1; i < gd0.length; i++) if (gd0[i] + 0.8 < gd0[i - 1]) problems.push(`utt5: ворота ${i} не по порядку (${gd0[i]})`);

  const holdA = await ev('window.flyDebugNpcRace()');
  await sleep(600);
  const holdB = await ev('window.flyDebugNpcRace()');
  if (!sameSnap(snapPilots(holdA), snapPilots(holdB))) problems.push('на предстартовом отсчёте NPC уже двигаются');
  if (!(await ev('!!(window.flyDebugSolo && window.flyDebugSolo().active)'))) problems.push('отсчёт UTT-5 не активен');

  let started = await waitFor(`(() => { const i = window.flyDebugNpcRace(); const s = window.flyDebugSolo ? window.flyDebugSolo() : {}; return { done: !s.active, info:i }; })()`, 7000);
  if (!started || !started.done) problems.push('отсчёт UTT-5 не завершился');
  await sleep(700);
  const goA = await ev('window.flyDebugNpcRace()');
  await sleep(800);
  const goB = await ev('window.flyDebugNpcRace()');
  if (!(movedSnap(snapPilots(goA), snapPilots(goB)) > 0.5)) problems.push('после «СТАРТ!» NPC не начали движение');
  if (!(goB.pilots[0].speed > 0.5)) problems.push('после «СТАРТ!» скорость NPC осталась нулевой');
  if (!goB.boardShown) problems.push('табло гонки NPC не показано');
  if (!/ГОНКА/.test(goB.boardText) || !/Сокол/.test(goB.boardText) || !/Вы/.test(goB.boardText)) {
    problems.push(`табло без нужных строк: «${goB.boardText}»`);
  }
  if (goA.place !== 1 && goA.place !== 2) problems.push(`место игрока на старте: ${goA.place}`);
  const lvObj = await ev(`(document.getElementById('lvObj') || {}).textContent || ''`);
  if (!/Место:\s*[12]\s*\/\s*2/.test(lvObj)) problems.push(`строка уровня без места: «${lvObj}»`);

  const fin = await waitFor(`(() => { const i = window.flyDebugNpcRace(); const p = i.pilots[0]; return { done: p && p.mode === 'finished', info:i, p }; })()`, 40000, 250);
  if (!fin || !fin.done) {
    problems.push(`эксперт не финишировал на UTT-5 за 40 с: mode=${fin && fin.p ? fin.p.mode : '?'}, gates=${fin && fin.p ? fin.p.gateIndex : '?'}`);
  } else {
    await sleep(250);
    const finInfo = await ev('window.flyDebugNpcRace()');
    if (fin.p.gateIndex !== 9) problems.push(`UTT-5: финиш с ${fin.p.gateIndex} ворот из 9`);
    if (!(fin.p.finishTime > 5 && fin.p.finishTime < 40)) problems.push(`UTT-5: время финиша ${fin.p.finishTime}`);
    if (finInfo.place !== 2) problems.push(`игрок стоял на старте, но место ${finInfo.place} вместо 2`);
    if (!/\d+[.,]\d+ с/.test(finInfo.boardText)) problems.push(`в табло нет времени финиша: «${finInfo.boardText}»`);
  }

  /* --- 2. Все 15 трасс: маршрут из ideal line, ворота по порядку, безопасность --- */
  const allTracks = await ev(`(() => { try {
    const races = window.flyLevels.filter(l => l.race);
    const out = [];
    for (const lv of races) {
      window.flyLoadLevel(lv.id);
      const i = window.flyDebugNpcRace();
      out.push({ id:lv.id, active:i.active, count:i.count, closed:i.closed, len:i.routeLength,
        gates:i.gateDists.length, expected:lv.gates.length, dists:i.gateDists, safe:i.routeSafe,
        board:i.boardShown, place:i.place, errors:i.pilots.map(p => p.planned.length) });
    }
    return { ok:true, out };
  } catch (e) { return { ok:false, error:String(e && (e.stack || e)) }; } })()`);
  if (!allTracks.ok) problems.push('обход трасс: ' + allTracks.error);
  else {
    if (allTracks.out.length !== 15) problems.push(`трасс ${allTracks.out.length}, ожидалось 15`);
    for (const t of allTracks.out) {
      if (!t.active || t.count !== 1) problems.push(`${t.id}: NPC не созданы`);
      if (t.gates !== t.expected) problems.push(`${t.id}: ворот на линии ${t.gates}, в уровне ${t.expected}`);
      if (!t.safe) problems.push(`${t.id}: маршрут пересекает статическое препятствие`);
      if (!(t.len > 80)) problems.push(`${t.id}: слишком короткая линия ${t.len}`);
      if (!t.board) problems.push(`${t.id}: табло не показано`);
      if (!(t.place >= 1 && t.place <= 2)) problems.push(`${t.id}: место ${t.place}`);
      for (let i = 1; i < t.dists.length; i++) {
        if (t.dists[i] + 0.8 < t.dists[i - 1]) {
          problems.push(`${t.id}: ворота ${i} не по порядку (${t.dists[i - 1]} → ${t.dists[i]})`);
          break;
        }
      }
    }
  }

  /* --- 3. UTT-2, 2 эксперта: принудительные промах и удар в рамку --- */
  const s2 = await ev(startRaceScript('utt2', 2, 'expert'));
  if (!s2.ok) throw new Error('не удалось запустить UTT-2: ' + JSON.stringify(s2));
  const forced = await ev(`(() => {
    const a = window.flyDebugNpcRaceForce(0, 'miss');
    const b = window.flyDebugNpcRaceForce(1, 'frame');
    return { a, b };
  })()`);
  if (!forced.a.ok || !forced.b.ok) {
    problems.push(`принудительная ошибка не запланирована: ${JSON.stringify(forced)}`);
  }
  await waitFor(`(() => { const s = window.flyDebugSolo ? window.flyDebugSolo() : {}; return { done: !s.active }; })()`, 7000);
  await sleep(400);

  const errs = await waitFor(`(() => {
    const i = window.flyDebugNpcRace();
    const a = i.pilots[0], b = i.pilots[1];
    return { done: !!(a && b && a.missCount >= 1 && b.hitCount >= 1), a, b, boardText:i.boardText, place:i.place };
  })()`, 18000, 80);
  if (!errs || !errs.done) {
    problems.push(`ошибки не сработали: miss=${errs && errs.a ? errs.a.missCount : '?'}, hit=${errs && errs.b ? errs.b.hitCount : '?'}`);
  } else {
    if (errs.a.gateIndex !== 0) problems.push(`после промаха счётчик ворот ${errs.a.gateIndex}, ожидалось 0`);
    if (errs.b.gateIndex !== 0) problems.push(`после удара счётчик ворот ${errs.b.gateIndex}, ожидалось 0`);
    if (!errs.a.recover || errs.a.recover.type !== 'miss') problems.push('промах не перевёл борт в возврат');
    if (!errs.b.recover || errs.b.recover.type !== 'frame') problems.push('удар не перевёл борт в возврат');
    if (!(errs.b.impactSeq >= 1) || !errs.b.lastImpact || errs.b.lastImpact.gateIndex !== 0) problems.push('нет отметки удара в рамку');
    if (!(errs.b.hitCount === 1 && errs.a.missCount === 1)) problems.push('счётчики ошибок неверны');
    if (!/рамка|возврат/.test(errs.boardText)) problems.push(`в табло нет статуса ошибки: «${errs.boardText}»`);
  }
  const rec = await waitFor(`(() => {
    const i = window.flyDebugNpcRace();
    const a = i.pilots[0], b = i.pilots[1];
    return { done: !!(a && b && a.gateIndex >= 1 && b.gateIndex >= 1 && a.mode !== 'recover' && b.mode !== 'recover'), a, b, info:i };
  })()`, 22000, 150);
  if (!rec || !rec.done) {
    problems.push(`после ошибок борта не вернулись к воротам: gates=${rec && rec.a ? rec.a.gateIndex : '?'}/${rec && rec.b ? rec.b.gateIndex : '?'}`);
  } else {
    if (!(rec.a.recoveryCount >= 1 && rec.b.recoveryCount >= 1)) problems.push('возврат не зафиксирован');
    if (rec.a.planned.some((e) => e.gateIndex === 0) || rec.b.planned.some((e) => e.gateIndex === 0)) {
      problems.push('после возврата ошибка на тех же воротах осталась в плане');
    }
  }

  /* --- 4. Пауза и возобновление --- */
  await ev(`window.dispatchEvent(new KeyboardEvent('keydown', { code:'Escape' }))`);
  await sleep(200);
  const pauseA = snapPilots(await ev('window.flyDebugNpcRace()'));
  await sleep(450);
  const pauseB = snapPilots(await ev('window.flyDebugNpcRace()'));
  if (!(await ev(`document.getElementById('overlay').classList.contains('show')`))) problems.push('пауза не открылась');
  if (!sameSnap(pauseA, pauseB)) problems.push('на паузе гоночные NPC продолжают двигаться');
  await ev(`window.dispatchEvent(new KeyboardEvent('keydown', { code:'Escape' }))`);
  await sleep(500);
  const resume = snapPilots(await ev('window.flyDebugNpcRace()'));
  if (!(movedSnap(pauseB, resume) > 0.3)) problems.push('после паузы гоночные NPC не продолжили движение');

  /* --- 4b. Окно финиша игрока: место и список участников --- */
  const overlay = await ev(`(() => { try {
    window.flyDebugCompleteLevel();
    const o = document.getElementById('overlay');
    return { show:o.classList.contains('show'), text:o.textContent, hasNote:!!document.getElementById('soloRecordNote'),
      boardShown:document.getElementById('raceBoard').classList.contains('show') };
  } catch (e) { return { error:String(e && (e.stack || e)) }; } })()`);
  if (overlay.error) problems.push('окно финиша: ' + overlay.error);
  else {
    if (!overlay.show) problems.push('окно финиша не открылось');
    if (!/Победа в гонке!/.test(overlay.text)) problems.push(`в окне финиша нет заголовка победы: «${overlay.text.slice(0, 120)}»`);
    if (!/1-е место из 3/.test(overlay.text)) problems.push(`в окне финиша нет места: «${overlay.text.slice(0, 160)}»`);
    if (!/Сокол/.test(overlay.text) || !/Вьюга/.test(overlay.text) || !/в гонке/.test(overlay.text)) {
      problems.push(`в окне финиша нет списка соперников: «${overlay.text.slice(0, 200)}»`);
    }
    if (!/Время:/.test(overlay.text) || !overlay.hasNote) problems.push(`в окне финиша пропали время/отправка рекорда: «${overlay.text.slice(0, 240)}»`);
    if (overlay.boardShown) problems.push('после финиша игрока табло не скрыто');
  }

  /* --- 5. 0 соперников: гонка без NPC и без табло --- */
  const s3 = await ev(startRaceScript('utt5', 0, 'amateur'));
  if (!s3.ok) throw new Error('не удалось запустить UTT-5 без NPC: ' + JSON.stringify(s3));
  if (!s3.diffDisabled) problems.push('при 0 соперников сложность не заблокирована');
  await sleep(350);
  const zero = await ev('window.flyDebugNpcRace()');
  if (zero.active || zero.count !== 0) problems.push(`0 соперников: NPC активны (${zero.count})`);
  if (zero.boardShown) problems.push('0 соперников: табло осталось на экране');
  const lvObj0 = await ev(`(document.getElementById('lvObj') || {}).textContent || ''`);
  if (/Место:/.test(lvObj0)) problems.push(`0 соперников: в строке уровня осталось место: «${lvObj0}»`);

  if (cdpState.exceptions.length) {
    problems.push('JS exceptions: ' + JSON.stringify(cdpState.exceptions.map(
      (e) => e.text || e.exception?.description || 'exception',
    )));
  }
  if (problems.length) throw new Error(problems.join('; '));

  console.log('OK: NPC одиночных гонок — выбор в списке трасс, отсчёт, табло, ошибки/возврат, пауза и все 15 трасс');
  if (fin && fin.p) console.log(`  UTT-5 / 1 / Эксперт: финиш ${fin.p.finishTime} с, ворот ${fin.p.gateIndex}/9, маршрут ${pre.routeLength} м`);
  console.log(`  Ошибки на UTT-2: промах=${errs && errs.a ? errs.a.missCount : '?'}, рамка=${errs && errs.b ? errs.b.hitCount : '?'}, возврат=${rec && rec.a ? rec.a.recoveryCount : '?'}/${rec && rec.b ? rec.b.recoveryCount : '?'}`);
  console.log(`  Трасс проверено: ${allTracks.ok ? allTracks.out.length : 0}; без NPC: active=${zero.active}, board=${zero.boardShown}`);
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
