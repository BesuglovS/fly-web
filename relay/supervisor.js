'use strict';

/**
 * Минимальный supervisor для школьного LAN-релея.
 *
 * server.js при неожиданном uncaughtException сохраняет состояние и выходит,
 * чтобы не продолжать с повреждённой памятью. Этот процесс поднимает его
 * снова; быстрые повторные падения ограничены, чтобы не крутить бесконечный
 * цикл (например, занятый PORT или битый competition.json).
 *
 *   npm start            # supervisor + server.js
 *   npm run start:server # только сервер (для отладки)
 */

const { fork } = require('node:child_process');
const path = require('node:path');

const childFile = path.join(__dirname, 'server.js');
const RESTART_DELAY_MS = 1200;
const RAPID_FAILURE_MS = 8000;
const MAX_RAPID_FAILURES = 6;

let child = null;
let stopping = false;
let rapidFailures = 0;
let lastStartAt = 0;
let restartTimer = null;

function start() {
  if (stopping) return;
  lastStartAt = Date.now();
  console.log('[supervisor] starting relay');
  child = fork(childFile, [], {
    env: process.env,
    stdio: 'inherit',
  });

  child.on('exit', (code, signal) => {
    child = null;
    if (stopping) process.exit(0);
    const lifetime = Date.now() - lastStartAt;
    if (lifetime < RAPID_FAILURE_MS) rapidFailures += 1;
    else rapidFailures = 0;
    if (rapidFailures >= MAX_RAPID_FAILURES) {
      console.error('[supervisor] relay repeatedly exits during startup; stopped');
      process.exit(1);
    }
    const wait = RAPID_FAILURE_MS ? RESTART_DELAY_MS : 0;
    console.error(`[supervisor] relay exited (${signal || code}); restart in ${wait} ms`);
    restartTimer = setTimeout(start, wait);
  });
}

function stop(signal) {
  if (stopping) return;
  stopping = true;
  if (restartTimer) clearTimeout(restartTimer);
  if (child) {
    try { child.kill(signal); } catch (_) {}
  } else {
    process.exit(0);
  }
  setTimeout(() => process.exit(0), 5000).unref();
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => stop(sig));
}

start();
