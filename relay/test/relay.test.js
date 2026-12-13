'use strict';

/**
 * Интеграционные проверки релея на живом процессе (node --test):
 *   - «старт» и «сброс» принимаются только от хозяина комнаты;
 *   - битый URL не роняет процесс (проверяется отдельно, см. историю).
 */

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');
const WebSocket = require('ws');

const PORT = 18100 + Math.floor(Math.random() * 400);
const READY_TIMEOUT = 5000;

function startRelay() {
  const proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: Object.assign({}, process.env, { PORT: String(PORT) }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error('релей не запустился: ' + out)), READY_TIMEOUT);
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
      reject(new Error('релей завершился с кодом ' + code + ': ' + out));
    });
  });
}

function client() {
  const ws = new WebSocket('ws://127.0.0.1:' + PORT + '/ws');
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
  t.after(() => { try { relay.kill(); } catch (_) {} });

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
