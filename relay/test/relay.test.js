'use strict';

/**
 * Интеграционные проверки релея на живом процессе (node --test):
 *   - «старт» и «сброс» принимаются только от хозяина комнаты;
 *   - битый URL не роняет процесс (проверяется отдельно, см. историю).
 */

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const WebSocket = require('ws');

const PORT = 18100 + Math.floor(Math.random() * 400);
const READY_TIMEOUT = 15000;

function startRelay(extraEnv) {
  /* Каждый живой сервер получает собственный каталог состояния: npm test не
     должен читать/писать рабочий relay/data и не должен включать sync. */
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fly-relay-test-'));
  const env = Object.assign({}, process.env, {
    PORT: String(PORT),
    FLY_DATA_DIR: dataDir,
    FLY_SYNC_TOKEN: '',
    FLY_SYNC_URL: '',
    FLY_EXPORT_TOKEN: '',
  }, extraEnv || {});
  const proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.testDataDir = dataDir;
  return new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => {
      proc.testStopped = true;
      try { proc.kill(); } catch (_) {}
      try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (_) {}
      reject(new Error('релей не запустился: ' + out));
    }, READY_TIMEOUT);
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
    const timer = setTimeout(resolve, 2000);
    relay.once('exit', () => { clearTimeout(timer); resolve(); });
  });
  try { fs.rmSync(relay.testDataDir, { recursive: true, force: true }); } catch (_) {}
}

function client(port) {
  const ws = new WebSocket('ws://127.0.0.1:' + (port || PORT) + '/ws');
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
    /** Ждём сообщение по предикату (или уже пришедшее). */
    wait(match, ms = 2500) {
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
  return api;
}

test('старт и сброс принимаются только от хозяина комнаты', async (t) => {
  const relay = await startRelay();
  t.after(() => stopRelay(relay));

  const host = client();
  const guest = client();
  t.after(() => { host.close(); guest.close(); });

  await host.open;
  await guest.open;
  host.send({ t: 'hello', name: 'Хост' });
  guest.send({ t: 'hello', name: 'Гость' });
  await host.wait((m) => m.t === 'hello');
  await guest.wait((m) => m.t === 'hello');

  host.send({ t: 'create', title: 'Тест', max: 4 });
  const welcome = await host.wait((m) => m.t === 'welcome');
  const roomId = welcome.room.id;
  host.drain();

  guest.send({ t: 'join', roomId });
  await guest.wait((m) => m.t === 'welcome');

  /* Гость не хозяин: его «старт» и «сброс» не должны расходиться по комнате. */
  host.drain();
  guest.send({ t: 'go', sec: 3 });
  guest.send({ t: 'reset' });
  await assert.rejects(
    host.wait((m) => m.t === 'go' || m.t === 'reset', 700),
    /не дождались/,
    'команды гостя не должны пересылаться',
  );

  /* Хозяин может запустить отсчёт, и лишние поля не пересылаются. */
  host.send({ t: 'go', sec: 3, evil: 'x' });
  const go = await guest.wait((m) => m.t === 'go');
  assert.equal(go.sec, 3);
  assert.equal(go.evil, undefined, 'поля вне allow-list не пересылаются');
  assert.equal(go.id, welcome.self.id);
});

test('в идущую парную гонку можно вернуться под тем же именем', async (t) => {
  const port = PORT + 500;
  const relay = await startRelay({ ADMIN_KEY: 'test-key', PORT: String(port) });
  t.after(() => stopRelay(relay));

  const admin = client(port);
  const r1 = client(port);
  const r2 = client(port);
  const r2b = client(port);
  const other = client(port);
  t.after(() => { for (const c of [admin, r1, r2, r2b, other]) c.close(); });

  await Promise.all([admin.open, r1.open, r2.open, r2b.open, other.open]);
  admin.send({ t: 'hello', name: 'Admin', admin: 'test-key' });
  await admin.wait((m) => m.t === 'hello');
  admin.send({ t: 'create', title: 'Пара', pair: true });
  const welcome = await admin.wait((m) => m.t === 'welcome');
  const roomId = welcome.room.id;

  for (const c of [r1, r2]) {
    c.send({
      t: 'hello',
      name: c === r1 ? 'Racer1' : 'Racer2',
      resume: c === r2 ? 'racer2-resume-token' : 'racer1-resume-token',
    });
    await c.wait((m) => m.t === 'hello');
    c.send({ t: 'join', roomId });
    await c.wait((m) => m.t === 'welcome');
  }

  admin.send({ t: 'control', started: true });
  await r1.wait((m) => m.t === 'room' && m.room && m.room.started);

  /* Один гонщик «перезагрузил страницу» — возвращается с тем же resume-token. */
  r2.close();
  await new Promise((resolve) => setTimeout(resolve, 150));
  r2b.send({ t: 'hello', name: 'Racer2', resume: 'racer2-resume-token' });
  await r2b.wait((m) => m.t === 'hello');
  r2b.send({ t: 'join', roomId });
  const back = await r2b.wait((m) => m.t === 'welcome');
  assert.equal(back.room.id, roomId);

  /* Чужой ученик в идущую пару не попадает. */
  other.send({ t: 'hello', name: 'Other', resume: 'other-resume-token' });
  await other.wait((m) => m.t === 'hello');
  other.send({ t: 'join', roomId });
  const err = await other.wait((m) => m.t === 'error');
  assert.equal(err.code, 'race_started');
});

test('RLY-12: GET /%00 не роняет релей, отдаёт 400', async (t) => {
  const port = PORT + 600;
  const relay = await startRelay({ PORT: String(port) });
  t.after(() => stopRelay(relay));
  const get = (p) => new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: p }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
  });
  assert.equal(await get('/%00'), 400, 'NUL в пути — 400, а не падение процесса');
  assert.equal(await get('/healthz'), 200, 'релей жив после %00');
  assert.equal(await get('/%01%02'), 400, 'управляющие символы в пути — 400');
  assert.equal(await get('/healthz'), 200);
});

test('NET-11: после старта смена трассы/режима/карты хостом игнорируется', async (t) => {
  const port = PORT + 700;
  const relay = await startRelay({ PORT: String(port) });
  t.after(() => stopRelay(relay));
  const host = client(port);
  const guest = client(port);
  t.after(() => { host.close(); guest.close(); });
  await Promise.all([host.open, guest.open]);
  host.send({ t: 'hello', name: 'Хост' });
  guest.send({ t: 'hello', name: 'Гость' });
  await host.wait((m) => m.t === 'hello');
  await guest.wait((m) => m.t === 'hello');
  host.send({ t: 'create', title: 'Лок', max: 4 });
  const welcome = await host.wait((m) => m.t === 'welcome');
  const roomId = welcome.room.id;
  guest.send({ t: 'join', roomId });
  await guest.wait((m) => m.t === 'welcome');
  /* До старта менять можно. */
  host.drain();
  host.send({ t: 'control', race: 'utt1' });
  await guest.wait((m) => m.t === 'room' && m.room && m.room.params && m.room.params.race === 'utt1');
  /* Старт. */
  host.send({ t: 'control', started: true });
  await guest.wait((m) => m.t === 'room' && m.room && m.room.started);
  host.drain();
  guest.drain();
  host.send({ t: 'control', race: 'utt2', mode: 'acro', map: 'city' });
  const snap = await guest.wait((m) => m.t === 'room' && m.room);
  assert.equal(snap.room.params.race, 'utt1', 'трасса не меняется после старта');
  assert.notEqual(snap.room.params.mode, 'acro', 'режим не меняется после старта');
  assert.notEqual(snap.room.map, 'city', 'карта не меняется после старта');
});

test('повторный quick/join не создаёт комнату-призрак', async (t) => {
  const relay = await startRelay();
  t.after(() => stopRelay(relay));
  const host = client();
  const guest = client();
  t.after(() => { host.close(); guest.close(); });

  await Promise.all([host.open, guest.open]);
  host.send({ t: 'hello', name: 'Хост', resume: 'host-token-1' });
  guest.send({ t: 'hello', name: 'Гость', resume: 'guest-token-1' });
  await host.wait((m) => m.t === 'hello');
  await guest.wait((m) => m.t === 'hello');
  host.send({ t: 'create', title: 'Без призраков', max: 4 });
  const welcome = await host.wait((m) => m.t === 'welcome');
  const roomId = welcome.room.id;

  host.drain();
  host.send({ t: 'quick' });
  const again = await host.wait((m) => m.t === 'welcome');
  assert.equal(again.room.id, roomId);

  guest.drain();
  guest.send({ t: 'lobby' });
  const lobby = await guest.wait((m) => m.t === 'lobby');
  const room = lobby.rooms.find((r) => r.id === roomId);
  assert.ok(room, 'комната должна остаться в реестре');
  assert.equal(room.count, 1, 'повторный вход не должен дублировать участника');
});

test('watch-ссылка использует отдельный токен, а не ADMIN_KEY', async (t) => {
  const port = PORT + 900;
  const relay = await startRelay({ ADMIN_KEY: 'admin-secret', PORT: String(port) });
  t.after(() => stopRelay(relay));
  const admin = client(port);
  const viewer = client(port);
  const intruder = client(port);
  t.after(() => { for (const c of [admin, viewer, intruder]) c.close(); });

  await Promise.all([admin.open, viewer.open, intruder.open]);
  admin.send({ t: 'hello', name: 'Admin', admin: 'admin-secret', compadmin: 1 });
  await admin.wait((m) => m.t === 'hello');
  admin.send({
    t: 'comp_create',
    title: 'Тест наблюдателя',
    className: '7 А',
    track: 'utt1',
    format: 'heats',
    students: [{ id: 1, name: 'A' }, { id: 2, name: 'B' }],
    stations: ['R109-01', 'R109-02'],
    roster: [{ id: 1, name: 'A' }, { id: 2, name: 'B' }],
  });
  const state = await admin.wait((m) => m.t === 'comp' && m.comp);
  assert.equal(state.comp.model, 'mini2', 'старый comp_create без модели получает модель по умолчанию');
  assert.equal(state.comp.motor, '2306');
  assert.equal(state.comp.prop, '3');
  assert.equal(state.comp.battery, '4s');
  const watch = state.comp.watchToken;
  assert.match(String(watch), /^[a-f0-9]{48}$/);
  assert.notEqual(watch, 'admin-secret');

  viewer.send({ t: 'hello', name: 'Viewer', compview: 1, watch });
  await viewer.wait((m) => m.t === 'hello');
  const seen = await viewer.wait((m) => m.t === 'comp' && m.comp);
  assert.equal(seen.self.observer, true);
  assert.equal(seen.self.canControl, false);
  assert.equal(seen.comp.watchToken, '', 'наблюдатель не получает секрет ссылки');

  intruder.send({ t: 'hello', name: 'Intruder', compview: 1, watch: 'bad' });
  const denied = await intruder.wait((m) => m.t === 'error');
  assert.equal(denied.code, 'comp_view_denied');
});

test('часы релея и общий дедлайн старта заезда', async (t) => {
  const port = PORT + 1200;
  const relay = await startRelay({ ADMIN_KEY: 'admin-clock', PORT: String(port) });
  t.after(() => stopRelay(relay));

  const admin = client(port);
  const st1 = client(port);
  const st2 = client(port);
  t.after(() => { for (const c of [admin, st1, st2]) c.close(); });
  await Promise.all([admin.open, st1.open, st2.open]);

  /* Синхронизация часов: ответ содержит Date.now() сервера, эхо номера. */
  admin.send({ t: 'clock', n: 7 });
  const clock = await admin.wait((m) => m.t === 'clock');
  assert.equal(clock.n, 7);
  assert.ok(Math.abs(Number(clock.at) - Date.now()) < 5000, 'время сервера в мс');

  admin.send({ t: 'hello', name: 'Admin', admin: 'admin-clock', compadmin: 1 });
  await admin.wait((m) => m.t === 'hello');
  admin.send({
    t: 'comp_create',
    title: 'Общий старт',
    className: '7 А',
    track: 'utt1',
    model: 'racing',
    motor: '2807',
    prop: '5',
    battery: '6s',
    format: 'heats',
    students: [{ id: 11, name: 'Первый' }, { id: 12, name: 'Второй' }],
    stations: ['R109-01', 'R109-02'],
    roster: [{ id: 11, name: 'Первый' }, { id: 12, name: 'Второй' }],
  });
  const created = await admin.wait((m) => m.t === 'comp' && m.comp);
  assert.equal(created.comp.phase, 'prep');
  assert.equal(created.comp.model, 'racing');
  assert.equal(created.comp.motor, '2807');
  assert.equal(created.comp.prop, '5');
  assert.equal(created.comp.battery, '6s');
  assert.equal(created.comp.startAtMs, 0, 'до старта дедлайна нет');

  for (const [c, station] of [[st1, 'R109-01'], [st2, 'R109-02']]) {
    c.send({ t: 'hello', name: station, station });
    const hello = await c.wait((m) => m.t === 'hello');
    assert.equal(hello.self.station, station, 'станция закрепилась за ПК');
  }

  /* Обе станции получили состав и попали на свои ПК. */
  const ready = await admin.wait((m) => m.t === 'comp' && m.comp
    && (m.comp.activeHeat || m.comp.currentHeat)
    && (m.comp.activeHeat || m.comp.currentHeat).assignmentsReady);
  assert.ok(ready, 'заезд готов к старту');

  admin.drain();
  admin.send({ t: 'comp_start' });
  const countdown = await admin.wait((m) => m.t === 'comp' && m.comp && m.comp.phase === 'countdown');
  const startAt = Number(countdown.comp.startAtMs);
  assert.ok(startAt > Date.now(), 'дедлайн в будущем: ' + startAt);
  assert.ok(startAt <= Date.now() + 16000, 'дедлайн не дальше окна подготовки');
  assert.equal(countdown.comp.raceStartedAtMs, 0, 'гонка ещё не началась');
  assert.ok(Number(countdown.comp.serverNow) > 0, 'сервер присылает своё время');
  /* Остаток считается от дедлайна, а не от момента доставки. */
  assert.ok(Math.abs(countdown.comp.startsInMs - (startAt - countdown.comp.serverNow)) < 50);
  assert.ok(Math.abs(Number(countdown.comp.startsInMs) - 15000) < 2000, 'старт через ~15 с');

  /* Станции тоже получают абсолютный дедлайн (общий старт). */
  const stationSnap = await st1.wait((m) => m.t === 'comp' && m.comp && m.comp.phase === 'countdown');
  assert.equal(Number(stationSnap.comp.startAtMs), startAt);
  assert.equal(stationSnap.comp.model, 'racing', 'модель БПЛА передаётся станции в снимке соревнования');
  assert.equal(stationSnap.comp.motor, '2807');
  assert.equal(stationSnap.comp.prop, '5');
  assert.equal(stationSnap.comp.battery, '6s');
});

test('absolute-form запрос через HTTP-прокси обслуживает статику и WebSocket', async (t) => {
  const port = PORT + 1500;
  const relay = await startRelay({ PORT: String(port) });
  t.after(() => stopRelay(relay));

  const staticResult = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'GET',
      path: `http://127.0.0.1:${port}/app.js`,
    }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'] }));
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(staticResult.status, 200, 'absolute-form статика должна отдаваться');
  assert.match(String(staticResult.type), /javascript/);

  const wsStatus = await new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(
        `GET http://127.0.0.1:${port}/ws HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${port}\r\n` +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
        'Sec-WebSocket-Version: 13\r\n\r\n',
      );
    });
    let buf = '';
    const timer = setTimeout(() => { sock.destroy(); reject(new Error('ws handshake timeout')); }, 3000);
    sock.on('data', (chunk) => {
      buf += chunk.toString('latin1');
      if (buf.includes('\r\n')) {
        clearTimeout(timer);
        sock.destroy();
        resolve(buf.split('\r\n')[0]);
      }
    });
    sock.on('error', (err) => { clearTimeout(timer); reject(err); });
  });
  assert.match(wsStatus, / 101 /, 'absolute-form WebSocket должен подниматься');
});
