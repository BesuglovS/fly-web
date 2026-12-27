'use strict';

/**
 * Проверки записи заездов и 3D-повтора:
 *   - модуль relay/replays.js: выборки, переподключение, результаты, ротация;
 *   - живой релей: обычная комната, парная гонка (наблюдатель не пишется),
 *     соревнование (заезд с station-клиентами), HTTP API /api/replays.
 */

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const WebSocket = require('ws');
const replays = require('../replays');

const BASE_PORT = 22000 + Math.floor(Math.random() * 500);
let portSeq = 0;
function nextPort() { portSeq += 1; return BASE_PORT + portSeq * 3; }

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function startRelay(port, extraEnv) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fly-replays-test-'));
  const env = Object.assign({}, process.env, {
    PORT: String(port),
    FLY_DATA_DIR: dataDir,
    FLY_SYNC_TOKEN: '',
    FLY_SYNC_URL: '',
    FLY_EXPORT_TOKEN: '',
    FLY_REPLAY_KEEP: '100',
    FLY_REPLAY_MAX_MB: '100',
  }, extraEnv || {});
  const proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.testDataDir = dataDir;
  return new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => {
      try { proc.kill(); } catch (_) {}
      try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (_) {}
      reject(new Error('релей не запустился: ' + out));
    }, 15000);
    proc.stdout.on('data', (d) => {
      out += d;
      if (out.includes('fly LAN relay')) {
        clearTimeout(timer);
        resolve(proc);
      }
    });
    proc.stderr.on('data', (d) => { out += d; });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      if (code !== null && !proc.testStopped) {
        reject(new Error('релей завершился с кодом ' + code + ': ' + out));
      }
    });
  });
}
async function stopRelay(relay) {
  if (!relay) return;
  relay.testStopped = true;
  try { relay.kill(); } catch (_) {}
  await new Promise((resolve) => {
    if (relay.exitCode !== null) return resolve();
    const timer = setTimeout(resolve, 2500);
    relay.once('exit', () => { clearTimeout(timer); resolve(); });
  });
  try { fs.rmSync(relay.testDataDir, { recursive: true, force: true }); } catch (_) {}
}

function client(port) {
  const ws = new WebSocket('ws://127.0.0.1:' + port + '/ws');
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
  return {
    ws,
    open: new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); }),
    send(obj) { ws.send(JSON.stringify(obj)); },
    wait(match, ms = 3000) {
      const pre = queue.findIndex(match);
      if (pre >= 0) return Promise.resolve(queue.splice(pre, 1)[0]);
      return new Promise((resolve, reject) => {
        const w = { match, resolve };
        w.timer = setTimeout(() => {
          const i = waiters.indexOf(w);
          if (i >= 0) waiters.splice(i, 1);
          reject(new Error('не дождались сообщения'));
        }, ms);
        waiters.push(w);
      });
    },
    drain() { queue.length = 0; },
    close() { try { ws.close(); } catch (_) {} },
  };
}

async function fetchJson(url, opts) {
  const res = await fetch(url, opts);
  let data = null;
  try { data = await res.json(); } catch (_) {}
  return { status: res.status, data };
}

async function waitReplays(port, count, ms = 4000) {
  const end = Date.now() + ms;
  let last = null;
  while (Date.now() < end) {
    const r = await fetchJson('http://127.0.0.1:' + port + '/api/replays');
    last = r;
    if (r.status === 200 && r.data && Array.isArray(r.data.recordings)
      && r.data.recordings.length >= count) {
      return r.data.recordings;
    }
    await sleep(50);
  }
  throw new Error('не дождались записей повторов: ' + JSON.stringify(last));
}

test('модуль записи: телеметрия, переподключение, результаты и детали', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fly-replays-unit-'));
  try {
    assert.equal(replays.initReplays({ dataDir: dir }), true);
    const sid = replays.begin({
      roomId: 7,
      kind: 'room',
      title: 'Тестовая комната',
      track: 'utt1',
      mode: 'angle',
      startedAt: 1000,
      pilots: [
        { key: 'u:1', userId: 1, clientId: 1, name: 'Аня', station: '' },
        { key: 'u:2', userId: 2, clientId: 2, name: 'Боря', station: '' },
      ],
    });
    assert.match(sid, /^r[0-9a-z]+-[0-9a-z]+-[0-9a-f]{6}$/);
    assert.equal(replays.addSample(7, { clientId: 1, name: 'Аня' }, [1, 2, 3], [0, 0, 0, 2], 1200), true);
    assert.equal(replays.addSample(7, { clientId: 1, name: 'Аня' }, [2, 3, 4], [0, 0, 0, 1], 1250), true);
    /* Битый пакет не пишется. */
    assert.equal(replays.addSample(7, { clientId: 1, name: 'Аня' }, [NaN, 0, 0], [0, 0, 0, 1], 1300), false);
    /* Боря «перезагрузил страницу»: новый clientId, то же имя — трек продолжается. */
    replays.clientLeft(7, 2);
    assert.equal(replays.addSample(7, { clientId: 22, name: 'Боря' }, [5, 6, 7], [0, 0, 0, 1], 1400), true);
    assert.equal(replays.addSample(7, { clientId: 1, name: 'Аня' }, [3, 3, 4], [0, 0, 0, 1], 1420, { v: [1.5, -2, 3], ct: 0.12, s: [0.126, -1.2, 0.5, 1] }), true);
    assert.equal(replays.addEvent(7, { kind: 'start', priority: 3, ids: [] }, 1100), true);
    /* Таймлайн race-состояния для режиссёрского вида: изменения, gt, без дублей. */
    assert.equal(replays.addRace(7, { clientId: 1 }, { prog: 2, time: 0.4, done: false, failed: false, gt: [100, 350] }, 1500), true);
    assert.equal(replays.addRace(7, { clientId: 1 }, { prog: 2, time: 0.4, done: false, failed: false, gt: [100, 350] }, 1550), true);
    assert.equal(replays.addRace(7, { clientId: 1 }, { prog: 3, time: 0.9, done: false, failed: false, gt: [500, 200] }, 1600), true);
    assert.equal(replays.addRace(7, { clientId: 1 }, { prog: 10, time: 12.5, done: true, failed: false, fin: 12.5, gt: [100, 350, 900] }, 12600), true);
    assert.equal(replays.addRace(7, { clientId: 22 }, { prog: 4, time: 1.0, done: false, failed: true }, 1700), true);
    assert.equal(replays.addRace(7, { clientId: 999 }, { prog: 1, time: 0.1 }, 1700), false);
    const entry = replays.finish(7, {
      results: [
        { user_id: 1, name: 'Аня', place: 1, fin: 12.5, time: 12.5, prog: 10, done: true, failed: false },
        { user_id: 2, name: 'Боря', place: 2, fin: null, time: 0, prog: 4, done: false, failed: true },
      ],
    });
    assert.ok(entry);
    assert.equal(entry.id, sid);
    assert.equal(entry.durationMs, 12500);
    assert.equal(entry.pilots.length, 2);
    assert.equal(entry.pilots[0].sampleCount, 3);
    assert.equal(entry.pilots[1].sampleCount, 1, 'выборка после переподключения попала в тот же трек');
    assert.equal(entry.results.length, 2);
    assert.ok(entry.sizeBytes > 0);
    assert.equal(Object.prototype.hasOwnProperty.call(entry, 'samples'), false);

    const list = replays.list();
    assert.equal(list.length, 1);
    assert.equal(list[0].id, sid);
    const full = replays.get(sid);
    assert.ok(full);
    assert.equal(full.pilots[0].samples.length, 3);
    assert.deepEqual(full.pilots[0].samples[0].slice(0, 4), [200, 1, 2, 3]);
    assert.equal(full.pilots[0].samples[0][7], 1, 'кватернион нормализован');
    assert.equal(full.pilots[0].samples[2].length, 16, 'хвост v/ct + стики добавлен к сэмплу');
    assert.deepEqual(full.pilots[0].samples[2].slice(8, 12), [1.5, -2, 3, 0.12]);
    assert.deepEqual(full.pilots[0].samples[2].slice(12), [0.13, -1, 0.5, 1], 'стики −1…1 до 0.01');
    assert.equal(full.pilots[0].samples[0].length, 8, 'старая 8-элементная выборка не растёт');
    assert.deepEqual(full.events[0], [100, 'start', 3, ''], 'канал событий эфира сохранён (BD-13)');
    assert.equal(full.results[0].pilotId, 1);
    assert.equal(full.results[1].pilotId, 2);
    /* v2: таймлайн race-состояния и времена ворот сохранены в файле повтора. */
    assert.equal(full.v, 2);
    assert.deepEqual(full.pilots[0].timeline.map((r) => r[1]), [2, 3, 10]);
    assert.equal(full.pilots[0].timeline.length, 3, 'дубль race-пакета не раздувает таймлайн');
    assert.equal(full.pilots[0].timeline[0][0], 500);
    assert.deepEqual(full.pilots[0].timeline[2].slice(1), [10, 12500, 1, 12500]);
    assert.deepEqual(full.pilots[0].gt, [100, 350, 900], 'невалидный gt не затирает прошлый');
    assert.ok(full.pilots[1].timeline.length >= 1);
    assert.equal(full.pilots[1].timeline[0][3], 2, 'флаг failed');
    assert.equal(Object.prototype.hasOwnProperty.call(entry.pilots[0], 'timeline'), false,
      'index.json не раздувается таймлайном');

    /* Пустая сессия не создаёт запись. */
    replays.begin({ roomId: 8, kind: 'room', startedAt: 2000, pilots: [{ key: 'u:9', userId: 9, name: 'Пусто' }] });
    assert.equal(replays.finish(8, {}), null);
    assert.equal(replays.list().length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('модуль записи: heartbeat таймлайна и gt без смены прогресса', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fly-replays-heartbeat-'));
  try {
    assert.equal(replays.initReplays({ dataDir: dir }), true);
    replays.begin({
      roomId: 9, kind: 'room', startedAt: 1000,
      pilots: [{ key: 'u:1', userId: 1, clientId: 1, name: 'Пилот' }],
    });
    assert.equal(replays.addSample(9, { clientId: 1 }, [0, 1, 0], [0, 0, 0, 1], 1100), true);
    /* t = 500: первая запись таймлайна. */
    assert.equal(replays.addRace(9, { clientId: 1 }, { prog: 2, time: 0.4, gt: [100, 350] }, 1500), true);
    /* t = 650: gt уточнился без изменения prog/time — pilot.gt обновляется. */
    assert.equal(replays.addRace(9, { clientId: 1 }, { prog: 2, time: 0.4, gt: [100, 360] }, 1650), true);
    /* t = 2500: то же состояние, но прошло ≥2 с — heartbeat-запись. */
    assert.equal(replays.addRace(9, { clientId: 1 }, { prog: 2, time: 0.4, gt: [100, 360] }, 3500), true);
    /* t = 2650 (<2 с после heartbeat): дубль без изменений не пишется. */
    assert.equal(replays.addRace(9, { clientId: 1 }, { prog: 2, time: 0.4, gt: [100, 360] }, 3650), true);
    const entry = replays.finish(9, {
      results: [{ user_id: 1, name: 'Пилот', place: 1, fin: null, time: 0, prog: 2, done: false, failed: false }],
    });
    assert.ok(entry);
    const full = replays.get(entry.id);
    assert.deepEqual(full.pilots[0].timeline, [
      [500, 2, 400, 0],
      [2500, 2, 400, 0],
    ], 'heartbeat пишется раз в 2 с, дубли внутри окна не раздувают timeline');
    assert.deepEqual(full.pilots[0].gt, [100, 360], 'gt обновляется независимо от записей timeline');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('модуль записи: ротация по числу записей и защита id', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fly-replays-prune-'));
  try {
    replays.initReplays({ dataDir: dir, maxRecordings: 2, maxBytesMb: 100 });
    const made = [];
    for (const [roomId, startedAt] of [[1, 1000], [2, 2000], [3, 3000]]) {
      replays.begin({
        roomId, kind: 'room', startedAt,
        pilots: [{ key: 'u:1', userId: 1, clientId: 1, name: 'Пилот' }],
      });
      assert.equal(replays.addSample(roomId, { clientId: 1, name: 'Пилот' }, [0, 1, 0], [0, 0, 0, 1], startedAt + 100), true);
      const e = replays.finish(roomId, { results: [] });
      made.push(e);
    }
    const list = replays.list();
    assert.equal(list.length, 2);
    assert.deepEqual(list.map((r) => r.id), [made[2].id, made[1].id]);
    assert.equal(replays.get(made[0].id), null, 'старая запись удалена');
    assert.equal(fs.existsSync(path.join(dir, 'replays', made[0].id + '.json.gz')), false);
    assert.equal(replays.get('../secret'), null);
    assert.equal(replays.get('unknown-id'), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('модуль записи: обрыв связи без токена — по имени, с чужим токеном — отказ', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fly-replays-token-'));
  try {
    replays.initReplays({ dataDir: dir });
    replays.begin({
      roomId: 31, kind: 'room', startedAt: 1000,
      pilots: [
        { key: 'u:1', userId: 1, clientId: 1, name: 'Аня', resume: 'tok-a' },
        { key: 'u:2', userId: 2, clientId: 2, name: 'Аня', resume: 'tok-b' },
      ],
    });
    replays.clientLeft(31, 2);
    /* Верный resume-token после F5: выборка в слот именно этого пилота. */
    assert.equal(replays.addSample(31, { clientId: 13, name: 'Аня', resumeToken: 'tok-b' }, [1, 2, 3], [0, 0, 0, 1], 1200), true);
    /* Чужой токен: по имени не подхватываем (защита от одноимённого клиента). */
    assert.equal(replays.addSample(31, { clientId: 14, name: 'Аня', resumeToken: 'tok-x' }, [1, 2, 3], [0, 0, 0, 1], 1250), false);
    /* Клиент без токена (старая версия) — прежний фолбэк по имени. */
    replays.clientLeft(31, 1);
    assert.equal(replays.addSample(31, { clientId: 15, name: 'Аня' }, [4, 5, 6], [0, 0, 0, 1], 1300), true);
    const entry = replays.finish(31, { results: [] });
    assert.ok(entry);
    assert.equal(entry.pilots[0].sampleCount, 1);
    assert.equal(entry.pilots[1].sampleCount, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('F-06: старый клиент с ct без v не получает выдуманные нули', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fly-replays-ct-'));
  try {
    replays.initReplays({ dataDir: dir });
    replays.begin({
      roomId: 51, kind: 'room', startedAt: 1000,
      pilots: [{ key: 'u:1', userId: 1, clientId: 1, name: 'Старый' }],
    });
    /* Первый сэмпл без v: хвост не пишем вовсе (8-элементный). */
    assert.equal(replays.addSample(51, { clientId: 1, name: 'Старый' }, [0, 0, 0], [0, 0, 0, 1], 1100, { ct: 0.2 }), true);
    /* Второй: скорость выводится из Δp/Δt, а не нулями. */
    assert.equal(replays.addSample(51, { clientId: 1, name: 'Старый' }, [10, 0, 0], [0, 0, 0, 1], 1200, { ct: 0.2, s: [0.5, 0, 0, 0] }), true);
    const entry = replays.finish(51, { results: [] });
    const full = replays.get(entry.id);
    assert.equal(full.pilots[0].samples[0].length, 8, 'без v и без предыдущей точки хвост не пишется');
    assert.equal(full.pilots[0].samples[1].length, 16, 'v выведен + ct + стики');
    assert.equal(full.pilots[0].samples[1][8], 80, 'vx ≈ Δx/Δt = 100 м/с, клампится до 80');
    assert.ok(!full.pilots[0].samples.some((row) => row.length === 12 && row[8] === 0 && row[9] === 0 && row[10] === 0),
      'нет строк [0,0,0,ct]');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('модуль записи: ошибка записи на диск — повтор и уведомление (NEW-05)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fly-replays-retry-'));
  try {
    const errors = [];
    replays.initReplays({
      dataDir: dir, maxRecordings: 5, maxBytesMb: 10,
      onError: (err) => errors.push(err),
    });
    replays.begin({
      roomId: 41, kind: 'room', startedAt: 5000,
      pilots: [{ key: 'u:1', userId: 1, clientId: 1, name: 'Пилот', resume: '' }],
    });
    assert.equal(replays.addSample(41, { clientId: 1, name: 'Пилот' }, [0, 1, 0], [0, 0, 0, 1], 5100), true);
    /* Ломаем каталог повторов: на его месте файл → запись невозможна. */
    const repDir = path.join(dir, 'replays');
    fs.rmSync(repDir, { recursive: true, force: true });
    fs.writeFileSync(repDir, 'not a dir');
    const entry = replays.finish(41, { results: [] });
    assert.ok(entry, 'finish возвращает запись (для replayId на доске) даже при отложенной записи');
    assert.equal(replays.list().length, 0, 'пока файл не записан, в списке записи нет');
    assert.equal(replays._state.pendingWrites.length, 1);
    assert.ok(errors.length >= 1 && errors[0].code === 'replay_write_failed');
    assert.equal(replays.finish(41, {}), null, 'повторный finish уже завершённой сессии — null');
    /* Чиним каталог — отложенная запись сохраняется по попытке flush. */
    fs.unlinkSync(repDir);
    fs.mkdirSync(repDir, { recursive: true });
    assert.equal(replays.flushActive('test'), true);
    assert.equal(replays.list().length, 1);
    assert.equal(replays._state.pendingWrites.length, 0);
    const full = replays.get(entry.id);
    assert.ok(full && full.pilots[0].samples.length === 1, 'файл записан после восстановления диска');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('модуль записи: пустая активная сессия не валит flushActive (RLY-14)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fly-replays-empty-'));
  try {
    replays.initReplays({ dataDir: dir });
    replays.begin({ roomId: 51, kind: 'room', startedAt: 1000, pilots: [{ key: 'u:1', userId: 1, name: 'Пусто' }] });
    assert.equal(replays.flushActive('test'), true, 'пустая сессия (без сэмплов) — не ошибка');
    assert.equal(replays.list().length, 0);
    assert.equal(replays._state.active.size, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function startMockSite(initial) {
  const site = Object.assign({
    limitBytes: 5000,
    usedBytes: 0,
    token: 'sync-secret',
    uploads: [],
    statusCalls: 0,
    reject400: new Set(),
    failNext: 0,
  }, initial || {});
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://mock.local');
    const token = String(req.headers['x-fly-sync-token'] || '').replace(/^Bearer\s+/i, '');
    const json = (code, data) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
    };
    if (token !== site.token) { json(403, { error: 'Forbidden' }); return; }
    if (url.pathname === '/api/results/replays_status.php' && req.method === 'GET') {
      site.statusCalls += 1;
      const free = Math.max(0, site.limitBytes - site.usedBytes);
      json(200, {
        ok: true,
        limitBytes: site.limitBytes,
        usedBytes: site.usedBytes,
        freeBytes: free,
        warnBytes: Math.floor(site.limitBytes * 0.9),
        near: site.usedBytes >= site.limitBytes * 0.9,
        full: free <= 0,
      });
      return;
    }
    if (url.pathname === '/api/results/replays_upload.php' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (site.failNext > 0) {
          site.failNext -= 1;
          json(503, { error: 'temporary' });
          return;
        }
        const buf = Buffer.concat(chunks);
        let data;
        try { data = JSON.parse(require('node:zlib').gunzipSync(buf).toString('utf8')); } catch (_) {
          json(400, { error: 'bad replay' });
          return;
        }
        if (site.reject400.has(data.id)) {
          json(400, { error: 'invalid replay' });
          return;
        }
        if (site.usedBytes + buf.length > site.limitBytes) {
          const free = Math.max(0, site.limitBytes - site.usedBytes);
          json(507, {
            ok: false, error: 'quota_exceeded',
            limitBytes: site.limitBytes, usedBytes: site.usedBytes, freeBytes: free,
            warnBytes: Math.floor(site.limitBytes * 0.9), near: true, full: true,
          });
          return;
        }
        if (!site.uploads.some((u) => u.id === data.id)) {
          site.uploads.push({ id: data.id, size: buf.length });
          site.usedBytes += buf.length;
        }
        const free = Math.max(0, site.limitBytes - site.usedBytes);
        json(200, {
          ok: true, status: 'accepted', id: data.id,
          sizeBytes: buf.length,
          limitBytes: site.limitBytes, usedBytes: site.usedBytes, freeBytes: free,
          warnBytes: Math.floor(site.limitBytes * 0.9),
          near: site.usedBytes >= site.limitBytes * 0.9, full: free <= 0,
        });
      });
      return;
    }
    json(404, { error: 'Not found' });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      site.url = 'http://127.0.0.1:' + server.address().port;
      site.close = () => new Promise((r) => {
        server.close(r);
        if (server.closeAllConnections) server.closeAllConnections();
      });
      resolve(site);
    });
  });
}

async function waitFor(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(50);
  }
  throw new Error('waitFor timeout');
}

function addRecord(roomId, startedAt, name = 'Пилот') {
  replays.begin({
    roomId, kind: 'room', title: 'Запись ' + roomId, track: 'utt1', startedAt,
    pilots: [{ key: 'u:1', userId: 1, clientId: 1, name }],
  });
  replays.addSample(roomId, { clientId: 1, name }, [roomId, 1, 0], [0, 0, 0, 1], startedAt + 100);
  return replays.finish(roomId, { results: [] });
}

test('синхронизация на сайт: загрузка, quota_full без удаления, досылка после освобождения', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fly-replays-sync-'));
  const site = await startMockSite({ limitBytes: 10000 });
  try {
    assert.equal(replays.initReplays({
      dataDir: dir,
      syncUrl: site.url,
      syncToken: site.token,
    }), true);
    const a = addRecord(1, 5000, 'Аня');
    assert.ok(a);
    site.limitBytes = a.sizeBytes + 1000;
    await replays.syncNow();
    const list1 = replays.list();
    assert.equal(list1[0].siteState, 'uploaded');
    assert.equal(site.uploads.length, 1);
    assert.equal(site.uploads[0].id, a.id);
    assert.equal(fs.existsSync(path.join(dir, 'replays', a.id + '.json.gz')), true,
      'после синхронизации локальная запись не удаляется');
    const st1 = replays.siteStatusPublic();
    assert.equal(st1.online, true);
    assert.equal(st1.usedBytes, site.usedBytes);

    /* Сайт заполнен: вторая запись остаётся локально (quota_full), первая не удалена. */
    const b = addRecord(2, 6000, 'Боря');
    site.usedBytes = site.limitBytes;
    await replays.syncNow();
    const list2 = replays.list();
    const recB = list2.find((r) => r.id === b.id);
    assert.equal(recB.siteState, 'quota_full');
    assert.equal(fs.existsSync(path.join(dir, 'replays', b.id + '.json.gz')), true);
    assert.equal(fs.existsSync(path.join(dir, 'replays', a.id + '.json.gz')), true);
    assert.equal(replays.siteStatusPublic().full, true);
    assert.equal(replays.siteStatusPublic().near, true);
    assert.equal(replays.list().length, 2, 'автоудаления локальных записей нет');

    /* Освободили место на сайте вручную — запись досылается. */
    site.usedBytes = a.sizeBytes;
    site.limitBytes = a.sizeBytes + b.sizeBytes + 100;
    await replays.syncNow();
    const recB2 = replays.list().find((r) => r.id === b.id);
    assert.equal(recB2.siteState, 'uploaded');
    assert.equal(site.uploads.length, 2);
    assert.equal(replays.siteStatusPublic().full, false);
    assert.equal(replays.list().length, 2);
  } finally {
    await site.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('синхронизация: временный сбой 503 повторяется, а 400 помечает запись error', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fly-replays-sync-err-'));
  const site = await startMockSite({ limitBytes: 100000 });
  try {
    replays.initReplays({ dataDir: dir, syncUrl: site.url, syncToken: site.token });
    site.failNext = 1;
    const a = addRecord(10, 7000, 'Аня');
    await replays.syncNow();
    assert.equal(replays.list()[0].siteState, 'pending');
    await replays.syncNow();
    assert.equal(replays.list()[0].siteState, 'uploaded');
    assert.equal(replays.list()[0].id, a.id);

    site.reject400.add('reject-me');
    const b = addRecord(11, 8000, 'Боря');
    /* Подменяем id записи в моке невозможно — проверяем 400 на реальный id. */
    site.reject400.add(b.id);
    await replays.syncNow();
    assert.equal(replays.list().find((r) => r.id === b.id).siteState, 'error');
    assert.ok(replays.list().find((r) => r.id === b.id).siteError.includes('invalid replay'));
  } finally {
    await site.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('живой релей: при заполненном сайте запись идёт локально и приходит предупреждение', async (t) => {
  const site = await startMockSite({ limitBytes: 1000, usedBytes: 1000, token: 'sync-secret' });
  const port = nextPort();
  const relay = await startRelay(port, {
    FLY_SYNC_URL: site.url,
    FLY_SYNC_TOKEN: site.token,
  });
  t.after(async () => {
    await stopRelay(relay);
    await site.close();
  });
  const host = client(port);
  const guest = client(port);
  t.after(() => { host.close(); guest.close(); });
  await Promise.all([host.open, guest.open]);
  host.send({ t: 'hello', name: 'Хост' });
  guest.send({ t: 'hello', name: 'Гость' });
  await host.wait((m) => m.t === 'hello');
  const guestHello = await guest.wait((m) => m.t === 'hello');
  host.send({ t: 'create', title: 'Полный сайт', max: 4 });
  const welcome = await host.wait((m) => m.t === 'welcome');
  assert.equal(welcome.room.replaySite.configured, true);
  guest.send({ t: 'join', roomId: welcome.room.id });
  await guest.wait((m) => m.t === 'welcome');

  /* Статус подтягивается фоново (каждые ~1.5 с первый опрос). */
  await waitFor(async () => {
    const r = await fetchJson('http://127.0.0.1:' + port + '/api/replays');
    return r.data && r.data.site && r.data.site.full ? r.data : null;
  }, 6000);

  host.send({ t: 'control', started: true });
  await host.wait((m) => m.t === 'room' && m.room && m.room.started);
  host.send({ t: 'control', raceStartedAt: Date.now(), race: 'utt1' });
  const warning = await guest.wait((m) => m.t === 'replay_warning');
  assert.equal(warning.code, 'replay_site_full');
  assert.match(warning.message, /только на локальном релее/);
  host.send({ t: 'st', p: [1, 1, 0], q: [0, 0, 0, 1] });
  guest.send({ t: 'st', p: [2, 1, 0], q: [0, 0, 0, 1] });
  await sleep(60);
  host.send({
    t: 'race_result', race_key: 'r-full-test', track: 'utt1',
    rows: [
      { user_id: welcome.self.id, name: 'Хост', place: 1, fin: null, time: 1, prog: 0, done: false, failed: true },
      { user_id: guestHello.self.id, name: 'Гость', place: 2, fin: null, time: 1, prog: 0, done: false, failed: true },
    ],
  });
  const recordings = await waitReplays(port, 1);
  assert.equal(recordings.length, 1);
  await waitFor(async () => {
    const r = await fetchJson('http://127.0.0.1:' + port + '/api/replays');
    return r.data.recordings[0].siteState === 'quota_full' ? true : null;
  }, 4000);
  const after = (await fetchJson('http://127.0.0.1:' + port + '/api/replays')).data;
  assert.equal(after.recordings[0].siteState, 'quota_full');
  assert.equal(after.site.full, true);
  /* Локальная запись на месте, несмотря на полный сайт. */
  const detail = await fetchJson('http://127.0.0.1:' + port + '/api/replays/' + after.recordings[0].id);
  assert.equal(detail.status, 200);
  assert.ok(detail.data.pilots.every((p) => p.samples.length >= 1));
});

test('живой релей: обычная комната и парная гонка пишутся автоматически', async (t) => {
  const port = nextPort();
  const relay = await startRelay(port, { ADMIN_KEY: 'replay-key' });
  t.after(() => stopRelay(relay));

  const host = client(port);
  const guest = client(port);
  const admin = client(port);
  const r1 = client(port);
  const r2 = client(port);
  t.after(() => { for (const c of [host, guest, admin, r1, r2]) c.close(); });
  await Promise.all([host.open, guest.open, admin.open, r1.open, r2.open]);

  host.send({ t: 'hello', name: 'Хост' });
  guest.send({ t: 'hello', name: 'Гость' });
  const hostHello = await host.wait((m) => m.t === 'hello');
  const guestHello = await guest.wait((m) => m.t === 'hello');
  host.send({ t: 'create', title: 'Свободная гонка', max: 4 });
  const welcome = await host.wait((m) => m.t === 'welcome');
  const roomId = welcome.room.id;
  guest.send({ t: 'join', roomId });
  await guest.wait((m) => m.t === 'welcome');

  /* Трасса выбирается до старта (после старта смена игнорируется — NET-11). */
  host.send({ t: 'control', race: 'utt1' });
  await guest.wait((m) => m.t === 'room' && m.room && m.room.params && m.room.params.race === 'utt1');
  host.send({ t: 'control', started: true });
  await host.wait((m) => m.t === 'room' && m.room && m.room.started);
  host.send({ t: 'control', raceStartedAt: Date.now() });
  await guest.wait((m) => m.t === 'room' && Number(m.room && m.room.raceStartedAt) > 0);
  host.send({ t: 'st', p: [0, 1, 0], q: [0, 0, 0, 1] });
  guest.send({ t: 'st', p: [2, 1, 0], q: [0, 0, 0, 1] });
  await sleep(60);
  host.send({ t: 'st', p: [0, 1, 2], q: [0, 0, 0, 1] });
  await sleep(40);
  host.send({
    t: 'race_result',
    race_key: 'r-test-1',
    track: 'utt1',
    rows: [
      { user_id: welcome.self.id, name: 'Хост', place: 1, fin: null, time: 1, prog: 2, done: false, failed: true, track: 'utt1', mode: 'angle' },
      { user_id: guestHello.self.id, name: 'Гость', place: 2, fin: null, time: 1, prog: 1, done: false, failed: true, track: 'utt1', mode: 'angle' },
    ],
  });
  const list1 = await waitReplays(port, 1);
  const rec1 = list1[0];
  assert.equal(rec1.kind, 'room');
  assert.equal(rec1.track, 'utt1');
  assert.equal(rec1.title, 'Свободная гонка');
  const detail1 = await fetchJson('http://127.0.0.1:' + port + '/api/replays/' + rec1.id);
  assert.equal(detail1.status, 200);
  assert.equal(detail1.data.pilots.length, 2);
  assert.ok(detail1.data.pilots.every((p) => p.samples.length >= 1));
  assert.equal(detail1.data.results.length, 2);
  assert.equal(detail1.data.results[0].name, 'Хост');
  assert.equal(detail1.data.results[1].name, 'Гость');

  /* Вторая попытка: рестарт и сброс дают прерванную запись, не смешиваясь с первой. */
  host.send({ t: 'control', started: true, startedAt: Date.now() });
  host.send({ t: 'control', raceStartedAt: Date.now() });
  await guest.wait((m) => m.t === 'room' && Number(m.room && m.room.raceStartedAt) > 0);
  host.send({ t: 'st', p: [1, 1, 1], q: [0, 0, 0, 1] });
  await sleep(50);
  host.send({ t: 'reset', epoch: 'reset-1' });
  const list2 = await waitReplays(port, 2);
  const interrupted = list2.find((r) => r.id !== rec1.id);
  assert.ok(interrupted);
  assert.equal(interrupted.interrupted, true);
  assert.equal(interrupted.reason, 'reset');

  /* Парная гонка: админ-наблюдатель (хост) не летит и не пишется как пилот. */
  admin.send({ t: 'hello', name: 'Admin', admin: 'replay-key' });
  await admin.wait((m) => m.t === 'hello');
  admin.send({ t: 'create', title: 'Парная', pair: true });
  const pairWelcome = await admin.wait((m) => m.t === 'welcome');
  const pairId = pairWelcome.room.id;
  r1.send({ t: 'hello', name: 'Racer1' });
  r2.send({ t: 'hello', name: 'Racer2' });
  await r1.wait((m) => m.t === 'hello');
  await r2.wait((m) => m.t === 'hello');
  r1.send({ t: 'join', roomId: pairId });
  const r1w = await r1.wait((m) => m.t === 'welcome');
  r2.send({ t: 'join', roomId: pairId });
  const r2w = await r2.wait((m) => m.t === 'welcome');
  admin.send({ t: 'control', started: true });
  await admin.wait((m) => m.t === 'room' && m.room && m.room.started);
  admin.send({ t: 'control', raceStartedAt: Date.now(), race: 'utt1' });
  await sleep(20);
  r1.send({ t: 'st', p: [3, 1, 0], q: [0, 0, 0, 1] });
  r2.send({ t: 'st', p: [4, 1, 0], q: [0, 0, 0, 1] });
  await sleep(60);
  admin.send({
    t: 'race_result',
    race_key: 'r-pair-1',
    track: 'utt1',
    rows: [
      { user_id: r1w.self.id, name: 'Racer1', place: 1, fin: null, time: 1, prog: 1, done: false, failed: true },
      { user_id: r2w.self.id, name: 'Racer2', place: 2, fin: null, time: 1, prog: 0, done: false, failed: true },
    ],
  });
  const list3 = await waitReplays(port, 3);
  const pairRec = list3.find((r) => r.kind === 'pair');
  assert.ok(pairRec, 'парная гонка записана');
  const pairDetail = (await fetchJson('http://127.0.0.1:' + port + '/api/replays/' + pairRec.id)).data;
  assert.deepEqual(pairDetail.pilots.map((p) => p.name).sort(), ['Racer1', 'Racer2']);

  /* HTTP API: 405 на POST, 404 на неизвестную запись. */
  assert.equal((await fetchJson('http://127.0.0.1:' + port + '/api/replays', { method: 'POST' })).status, 405);
  assert.equal((await fetchJson('http://127.0.0.1:' + port + '/api/replays/nope-nope')).status, 404);
  /* Фильтр списка по типу. */
  const onlyPair = await fetchJson('http://127.0.0.1:' + port + '/api/replays?kind=pair');
  assert.ok(onlyPair.data.recordings.length >= 1);
  assert.ok(onlyPair.data.recordings.every((r) => r.kind === 'pair'));
});

test('живой релей: обрыв связи в заезде сохраняет прогресс схода (RLY-13)', { timeout: 45000 }, async (t) => {
  const port = nextPort();
  const relay = await startRelay(port, { ADMIN_KEY: 'rlly13-key' });
  t.after(() => stopRelay(relay));
  const admin = client(port);
  const st1 = client(port);
  const st2 = client(port);
  t.after(() => { for (const c of [admin, st1, st2]) c.close(); });
  await Promise.all([admin.open, st1.open, st2.open]);
  admin.send({ t: 'hello', name: 'Admin', admin: 'rlly13-key', compadmin: 1 });
  await admin.wait((m) => m.t === 'hello');
  admin.send({
    t: 'comp_create',
    title: 'Сход',
    className: '7 А',
    track: 'utt1',
    format: 'heats',
    students: [{ id: 201, name: 'Первый' }, { id: 202, name: 'Второй' }],
    stations: ['R109-01', 'R109-02'],
    roster: [{ id: 201, name: 'Первый' }, { id: 202, name: 'Второй' }],
  });
  await admin.wait((m) => m.t === 'comp' && m.comp);
  for (const [c, station] of [[st1, 'R109-01'], [st2, 'R109-02']]) {
    c.send({ t: 'hello', name: station, station });
    await c.wait((m) => m.t === 'hello');
  }
  await admin.wait((m) => m.t === 'comp' && m.comp
    && (m.comp.activeHeat || m.comp.currentHeat)
    && (m.comp.activeHeat || m.comp.currentHeat).assignmentsReady);
  admin.send({ t: 'comp_start' });
  await admin.wait((m) => m.t === 'comp' && m.comp && m.comp.phase === 'running', 25000);
  st1.send({ t: 'st', p: [1, 2, 3], q: [0, 0, 0, 1] });
  st1.send({ t: 'race', prog: 20, time: 5.5, done: false, failed: false });
  await sleep(80);
  st1.close();
  await sleep(250);
  admin.send({ t: 'comp_finish' });
  const snap = await admin.wait((m) => m.t === 'comp' && m.comp && m.comp.lastHeat && m.comp.lastHeat.status === 'done');
  const row = (snap.comp.lastHeat.results || []).find((r) => Number(r.sid) === 201);
  assert.ok(row, 'строка ученика в итогах');
  assert.equal(row.failed, true, 'обрыв — сход');
  assert.equal(row.prog, 20, 'прогресс схода сохранён (RLY-13)');
});

test('живой релей: заезд соревнования пишется и получает результаты', { timeout: 30000 }, async (t) => {
  const port = nextPort();
  const relay = await startRelay(port, { ADMIN_KEY: 'comp-replay-key' });
  t.after(() => stopRelay(relay));

  const admin = client(port);
  const st1 = client(port);
  const st2 = client(port);
  t.after(() => { for (const c of [admin, st1, st2]) c.close(); });
  await Promise.all([admin.open, st1.open, st2.open]);

  admin.send({ t: 'hello', name: 'Admin', admin: 'comp-replay-key', compadmin: 1 });
  await admin.wait((m) => m.t === 'hello');
  admin.send({
    t: 'comp_create',
    title: 'Турнир повторов',
    className: '7 А',
    track: 'utt1',
    model: 'racing',
    motor: '2807',
    prop: '5',
    battery: '6s',
    format: 'heats',
    students: [{ id: 101, name: 'Первый' }, { id: 102, name: 'Второй' }],
    stations: ['R109-01', 'R109-02'],
    roster: [{ id: 101, name: 'Первый' }, { id: 102, name: 'Второй' }],
  });
  const created = await admin.wait((m) => m.t === 'comp' && m.comp);
  assert.equal(created.comp.phase, 'prep');
  for (const [c, station] of [[st1, 'R109-01'], [st2, 'R109-02']]) {
    c.send({ t: 'hello', name: station, station });
    await c.wait((m) => m.t === 'hello');
  }
  await admin.wait((m) => m.t === 'comp' && m.comp
    && (m.comp.activeHeat || m.comp.currentHeat)
    && (m.comp.activeHeat || m.comp.currentHeat).assignmentsReady);

  admin.send({ t: 'comp_start' });
  await admin.wait((m) => m.t === 'comp' && m.comp && m.comp.phase === 'countdown');
  await admin.wait((m) => m.t === 'comp' && m.comp && m.comp.phase === 'running', 20000);
  st1.send({ t: 'st', p: [1, 2, 3], q: [0, 0, 0, 1], ct: 0.5, v: [1.5, -2, 3], s: [0.25, -0.5, 0.75, -1], lq: { loss: 0.1, jit: 12, rtt: 38 }, bat: 0.82 });
  const adminSt = await admin.wait((m) => m.t === 'st' && Array.isArray(m.v));
  assert.deepEqual(adminSt.v, [1.5, -2, 3], 'вектор скорости st.v форвардится');
  assert.deepEqual(adminSt.s, [0.25, -0.5, 0.75, -1], 'стики st.s форвардятся наблюдателю/админу');
  assert.equal(adminSt.lq.loss, 0.1, 'опциональный lq форвардится');
  assert.equal(adminSt.bat, 0.82, 'опциональная батарея bat форвардится');
  const racerSt = await st2.wait((m) => m.t === 'st' && Array.isArray(m.p) && m.p[0] === 1);
  assert.equal(racerSt.s, undefined, 'гоночным станциям стики не форвардятся');
  st1.send({ t: 'st', p: [9, 9, 9], q: [0, 0, 0, 1], s: [3, -2, 0.555, 0] });
  const clampSt = await admin.wait((m) => m.t === 'st' && Array.isArray(m.p) && m.p[0] === 9);
  assert.deepEqual(clampSt.s, [1, -1, 0.56, 0], 'стики клампятся в −1…1 и округляются до 0.01');
  st1.send({ t: 'st', p: [8, 8, 8], q: [0, 0, 0, 1], s: [0.5, 'bad', 0, 0] });
  const badSt = await admin.wait((m) => m.t === 'st' && Array.isArray(m.p) && m.p[0] === 8);
  assert.equal(badSt.s, undefined, 'невалидный массив стиков отбрасывается целиком');
  st2.send({ t: 'st', p: [4, 5, 6], q: [0, 0, 0, 1] });
  await sleep(40);
  /* REP-01: comp-race несёт sid ученика; st — наклон камеры ct (DIR-01).
     Времена ворот gt валидируются релеем и форвардятся наблюдателю. */
  st1.send({ t: 'race', prog: 5, time: 1.1, done: false, failed: false, gt: [500, 1000] });
  const adminRace = await admin.wait((m) => m.t === 'race' && m.sid);
  assert.equal(Number(adminRace.sid), 101);
  assert.deepEqual(adminRace.gt, [500, 1000]);
  st2.send({ t: 'race', prog: 3, time: 1.1, done: false, failed: false, gt: [1200, 600, 1500] });
  const badGt = await admin.wait((m) => m.t === 'race' && Number(m.sid) === 102);
  assert.deepEqual(badGt.gt, [1200, 1200, 1500],
    'немонотонный gt: значение прижато к prev, индекс ворот и валидный хвост сохранены');
  admin.send({ t: 'comp_finish' });

  const list = await waitReplays(port, 1);
  const rec = list[0];
  assert.equal(rec.kind, 'comp');
  assert.equal(rec.heatId > 0, true);
  assert.equal(rec.title, 'Турнир повторов');
  assert.equal(rec.track, 'utt1');
  assert.equal(rec.model, 'racing');
  assert.equal(rec.prop, '5');
  assert.equal(rec.battery, '6s');
  assert.equal(rec.pilots.length, 2);
  assert.equal(rec.results.length, 2);
  /* heat.replayId в снимке соревнования — ссылка «▶ Повтор заезда» на доске. */
  const doneSnap = await admin.wait((m) => m.t === 'comp' && m.comp && m.comp.lastHeat
    && m.comp.lastHeat.status === 'done');
  assert.equal(doneSnap.comp.lastHeat.replayId, rec.id);
  assert.equal(doneSnap.comp.lastHeat.official, true, 'завершённый заезд помечен официальным (BD-12/13)');
  assert.ok(Number(doneSnap.comp.lastHeat.gateCount) > 0, 'gateCount отдаётся в снимке заезда');
  assert.ok(Number(doneSnap.comp.lastHeat.finishedAt) > 0, 'finishedAt отдаётся в снимке заезда');
  const detail = (await fetchJson('http://127.0.0.1:' + port + '/api/replays/' + rec.id)).data;
  assert.equal(detail.pilots.length, 2);
  assert.ok(detail.pilots.every((p) => p.samples.length >= 1));
  assert.deepEqual(detail.pilots.map((p) => p.name).sort(), ['Второй', 'Первый']);
  assert.ok(detail.pilots.every((p) => p.station === 'R109-01' || p.station === 'R109-02'));
  assert.equal(detail.v, 2);
  const pFirst = detail.pilots.find((p) => p.name === 'Первый');
  const pSecond = detail.pilots.find((p) => p.name === 'Второй');
  assert.ok(Array.isArray(pFirst.timeline) && pFirst.timeline.length >= 1, 'таймлайн первого борта записан');
  assert.equal(pFirst.timeline[0][1], 5, 'prog из race-пакета в таймлайне');
  assert.deepEqual(pFirst.gt, [500, 1000], 'gt в таймлайне');
  assert.ok(Array.isArray(pSecond.timeline) && pSecond.timeline.length >= 1, 'таймлайн второго борта записан');
  assert.deepEqual(pSecond.gt, [1200, 1200, 1500], 'починенный gt с сохранённым хвостом попал в запись');
  assert.ok(pFirst.samples.some((s) => s.length === 16), 'st.v/ct/стики пишутся хвостом сэмпла (BD-13)');
  assert.ok(pFirst.samples.every((s) => s.length === 16 || s.length === 12 || s.length === 8),
    'невалидные стики/нет v — сэмпл остаётся валидным без выдуманных нулей');
  assert.deepEqual(pFirst.samples[0].slice(12), [0.25, -0.5, 0.75, -1], 'стики пилота в сэмпле повтора');
  assert.ok(pSecond.samples.every((s) => s.length === 8 || s.length === 12),
    'старый клиент без v: хвост не фабрикуется нулями');
});
