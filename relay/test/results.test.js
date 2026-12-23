'use strict';

/**
 * Тесты архива результатов релея (node --test): проверяют то, что ломало
 * сезон на практике — очередь синхронизации и приём одиночных рекордов.
 *
 *   cd relay && npm test
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const results = require('../results');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fly-results-'));
}

function makeEvent(key) {
  return {
    key,
    source: 'comp',
    compId: 'c1',
    title: 'Турнир',
    track: 'utt1',
    mode: 'angle',
    format: 'heats',
    rated: false,
    heatId: 1,
    round: 1,
    label: 'Заезд 1',
    finishedAt: 1700000000000,
    reason: 'finish',
    rows: [
      { user_id: 1, name: 'A', class_name: '', place: 1, fin: 30, time: 30, prog: 100, done: 1, failed: 0, points: 0 },
      { user_id: 2, name: 'B', class_name: '', place: 2, fin: 40, time: 40, prog: 100, done: 1, failed: 0, points: 0 },
    ],
  };
}

function initWith(events) {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'results.json'), JSON.stringify({
    version: 1,
    updatedAt: Date.now(),
    events,
  }));
  fs.writeFileSync(path.join(dir, 'sync-token'), 'test-token');
  return dir;
}

test('отклонённое событие не блокирует очередь синхронизации навсегда', async (t) => {
  const events = [makeEvent('comp:1'), makeEvent('comp:2'), makeEvent('old:3')];
  const dir = initWith(events);
  results.initResults({ dataDir: dir, syncUrl: 'http://sync.test', syncToken: 'test-token' });
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} });

  assert.equal(results.syncStatus().pending, 3, 'все события должны ждать отправки');

  let calls = 0;
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => {
    calls += 1;
    const sent = JSON.parse(opts.body).events.map((e) => e.key);
    assert.ok(sent.length > 0, 'отправлять пустой батч нельзя');
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        ok: true,
        accepted: ['comp:1', 'comp:2'],
        duplicates: [],
        errors: [{ key: 'old:3', error: 'old physics' }],
      }),
    };
  };
  t.after(() => { global.fetch = realFetch; });

  await results.trySync();

  const st = results.syncStatus();
  assert.equal(st.pending, 0, 'после ответа очередь должна опустеть');
  assert.equal(st.rejected, 1, 'отклонённый ключ учитывается отдельно');
  assert.match(st.lastSyncError, /old physics/, 'ошибка не должна затираться');

  /* Повторный запуск не должен снова отправлять отклонённое событие. */
  calls = 0;
  await results.trySync();
  assert.equal(calls, 0, 'повторно отклонённые события не переотправляются');
});

test('одиночный рекорд: время и звёзды проверяются на сервере', (t) => {
  const dir = initWith([]);
  results.initResults({ dataDir: dir, syncUrl: 'http://sync.test', syncToken: 'test-token' });
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} });

  const mk = (time, stars) => results.archiveSoloResult({
    name: 'Пилот', track: 'ravenholm', mode: 'angle', time, stars,
  });

  assert.equal(mk(3, 3), false, 'время 3 с на «Равенхольме» — подделка');
  assert.equal(mk(0.5, 3), false, 'нулевое время отклоняется');
  assert.equal(mk(3600, 3), false, 'время больше лимита трассы отклоняется');
  assert.equal(mk(200, 3), true, 'реалистичное время принимается');

  const board = results.records(new URL('http://relay/api/results/records?kind=solo&track=ravenholm'));
  const row = (board.groups || []).flatMap((g) => g.rows).find((r) => r.name === 'Пилот');
  assert.ok(row, 'рекорд должен попасть на доску');
  assert.equal(Number(row.time), 200);
  assert.equal(Number(row.stars), 2, 'звёзды считаются по времени, а не по запросу клиента');
});

test('RAT-01: рейтинговый заезд без единого финиша не меняет Elo и races', (t) => {
  const dir = initWith([]);
  results.initResults({ dataDir: dir, syncUrl: 'http://sync.test', syncToken: 'test-token' });
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} });
  const comp = {
    id: 9, title: 'Турнир', classId: '', className: '7 А', track: 'utt1', mode: 'angle',
    format: 'heats', rated: true,
    students: [{ id: 101, name: 'A', className: '7 А' }, { id: 102, name: 'B', className: '7 А' }],
  };
  const mkHeat = (id, rows) => ({
    id, track: 'utt1', round: 1, label: 'Заезд ' + id, participants: [101, 102], results: rows,
  });
  /* Заезд 1: все DNS/DNF — не рейтинговый. */
  results.archiveCompHeat(comp, mkHeat(1, [
    { sid: 101, place: 1, fin: null, time: 12, prog: 3, done: false, failed: true, dns: false },
    { sid: 102, place: 2, fin: null, time: 10, prog: 5, done: false, failed: true, dns: false },
  ]), 'admin');
  assert.equal(results.ratingFor(101), null, 'заезд без финиша не создаёт рейтинг');
  /* Заезд 2: есть финиш — рейтинговый, Elo и races учитываются один раз. */
  results.archiveCompHeat(comp, mkHeat(2, [
    { sid: 101, place: 1, fin: 45, time: 45, prog: 10, done: true, failed: false, dns: false },
    { sid: 102, place: 2, fin: 50, time: 50, prog: 10, done: true, failed: false, dns: false },
  ]), 'admin');
  const a = results.ratingFor(101);
  assert.ok(a, 'рейтинговый заезд с финишем учитывается');
  assert.equal(a.races, 1, 'все-DNF заезд не увеличил races');
});

test('RES-01: улучшение solo-рекорда на релее — строгое сравнение', (t) => {
  const dir = initWith([]);
  results.initResults({ dataDir: dir, syncUrl: 'http://sync.test', syncToken: 'test-token' });
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} });
  assert.equal(results.archiveSoloResult({ name: 'P', track: 'utt1', mode: 'angle', time: 40.004 }), true);
  assert.equal(results.archiveSoloResult({ name: 'P', track: 'utt1', mode: 'angle', time: 39.999 }), true);
  const board = results.records(new URL('http://relay/api/results/records?kind=solo&track=utt1'));
  const row = (board.groups || []).flatMap((g) => g.rows).find((r) => r.name === 'P');
  assert.ok(row, 'рекорд на доске');
  assert.equal(Number(row.time), 39.999, '39.999 улучшает 40.004 (без допуска 0.005)');
  assert.equal(Number(row.stars), 3, 'новое время 39.999 даёт 3 звезды (star3=40)');
});

test('UX-04: даты доски рекордов — по школьному поясу (UTC+4)', (t) => {
  const mk = (key, finishedAt, name) => {
    const ev = makeEvent(key);
    ev.finishedAt = finishedAt;
    ev.rows = [
      { user_id: 1, name, class_name: '', place: 1, fin: 30, time: 30, prog: 10, done: 1, failed: 0, points: 0 },
      { user_id: 2, name: name + '-2', class_name: '', place: 2, fin: 40, time: 40, prog: 10, done: 1, failed: 0, points: 0 },
    ];
    return ev;
  };
  /* 09.01 23:00 Самары = 09.01 19:00 UTC; 10.01 01:00 Самары = 09.01 21:00 UTC. */
  const evJan9 = mk('comp:tz9', Date.UTC(2026, 0, 9, 19, 0, 0), 'Девятое');
  const evJan10 = mk('comp:tz10', Date.UTC(2026, 0, 9, 21, 0, 0), 'Десятое');
  const dir = initWith([evJan9, evJan10]);
  results.initResults({ dataDir: dir, syncUrl: 'http://sync.test', syncToken: 'test-token' });
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} });
  const day10 = results.records(new URL('http://relay/api/results/records?kind=comp&track=utt1&from=2026-01-10&to=2026-01-10'));
  const names10 = (day10.groups || []).flatMap((g) => g.rows).map((r) => r.name).sort();
  assert.deepEqual(names10, ['Десятое', 'Десятое-2'], '10 января по Самаре — только заезд 01:00');
  const day9 = results.records(new URL('http://relay/api/results/records?kind=comp&track=utt1&from=2026-01-09&to=2026-01-09'));
  const names9 = (day9.groups || []).flatMap((g) => g.rows).map((r) => r.name).sort();
  assert.deepEqual(names9, ['Девятое', 'Девятое-2'], '9 января по Самаре — только заезд 23:00');
});

test('число целей трассы известно серверу', () => {
  assert.equal(results.raceGateCount('utt1'), 10);
  assert.equal(results.raceGateCount('utt2'), 8);
  assert.equal(results.raceGateCount('city17'), 40);
  assert.equal(results.raceGateCount('unknown'), 0);
});

test('время финиша соревнования проверяется по нормативам трассы', () => {
  const v = results.validateFinishTime;
  assert.equal(v('utt1', 0.5, 0.5), null, '0.5 с — подделка');
  assert.equal(v('utt1', 45, 45), 45, '45 с на UTT-1 — реалистично');
  assert.equal(v('utt1', 100, 100), null, 'дольше лимита трассы (+5 с)');
  assert.equal(v('utt1', 10, 30), null, 'финиш не может быть позже времени заезда');
  assert.equal(v('utt1', 45, null), 45, 'без fin берём время заезда');
  assert.equal(v('ravenholm', 3, 3), null, '3 с на «Равенхольме» — подделка');
  assert.equal(v('ravenholm', 200, 200), 200, 'реалистичное время принимается');
});

test('архив не теряется при сбое rename и восстанавливается из .tmp', (t) => {
  const dir = initWith([]);
  results.initResults({ dataDir: dir, syncUrl: 'http://sync.test', syncToken: 'test-token' });
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} });

  /* Имитируем Windows/антивирус: renameSync падает, цель удалять нельзя. */
  const realRename = fs.renameSync;
  fs.renameSync = () => {
    const err = new Error('EPERM');
    err.code = 'EPERM';
    throw err;
  };
  let added = false;
  try {
    added = results.archiveNetEvent({
      roomId: 1,
      raceKey: 'r1',
      track: 'utt1',
      mode: 'angle',
      rows: [
        { user_id: 1, name: 'A', done: true, fin: 45, time: 45 },
        { user_id: 2, name: 'B', done: true, fin: 50, time: 50 },
      ],
    });
    /* Запись пакетная (300 мс) — сбрасываем вручную, пока rename сломан. */
    results.flushArchive();
  } finally {
    fs.renameSync = realRename;
  }

  assert.equal(added, true, 'событие должно записаться');
  const file = path.join(dir, 'results.json');
  assert.ok(fs.existsSync(file), 'results.json не должен исчезнуть');
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(parsed.events.length, 1, 'событие должно оказаться в файле');
  assert.ok(!fs.existsSync(file + '.tmp'), '.tmp убирается после копирования');
});

test('прерванная запись архива подхватывается из .tmp', (t) => {
  const dir = tmpDir();
  const archive = {
    version: 1,
    updatedAt: Date.now(),
    events: [{ key: 'k1', rows: [], finishedAt: Date.now() }],
  };
  fs.writeFileSync(path.join(dir, 'results.json.tmp'), JSON.stringify(archive));
  results.initResults({ dataDir: dir, syncUrl: 'http://sync.test', syncToken: 'test-token' });
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} });

  assert.equal(results.syncStatus().total, 1, 'архив должен читаться из .tmp');
});

test('пустой основной JSON не мешает восстановлению из .tmp', (t) => {
  const dir = tmpDir();
  const archive = {
    version: 1,
    updatedAt: Date.now(),
    events: [makeEvent('k-empty-main')],
  };
  fs.writeFileSync(path.join(dir, 'results.json'), '');
  fs.writeFileSync(path.join(dir, 'results.json.tmp'), JSON.stringify(archive));
  results.initResults({ dataDir: dir, syncUrl: 'http://sync.test', syncToken: '' });
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} });

  assert.equal(results.syncStatus().total, 1, 'валидный .tmp должен подхватиться');
});

test('сетевой итог сохраняет формат race и DNS-флаг', (t) => {
  const dir = tmpDir();
  results.initResults({ dataDir: dir, syncUrl: 'http://sync.test', syncToken: '' });
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} });

  assert.equal(results.archiveNetEvent({
    roomId: 7,
    raceKey: 'epoch-1',
    track: 'utt1',
    mode: 'angle',
    rows: [
      { user_id: 1, name: 'A', done: true, fin: 45, time: 45, prog: 40 },
      { user_id: 2, name: 'B', done: false, failed: true, dns: true, time: 0, prog: 0 },
    ],
  }), true);
  const ev = results.history(1)[0];
  assert.equal(ev.format, 'race');
  assert.equal(ev.rows[1].dns, true);
});

test('некорректный 2xx sync не считается успешным', async (t) => {
  const dir = initWith([makeEvent('comp:sync-bad')]);
  results.initResults({ dataDir: dir, syncUrl: 'http://sync.test', syncToken: 'test-token' });
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} });

  const realFetch = global.fetch;
  global.fetch = async () => ({ ok: true, status: 200, text: async () => '{}' });
  t.after(() => { global.fetch = realFetch; });
  await results.trySync();
  const st = results.syncStatus();
  assert.equal(st.pending, 1, 'событие не должно исчезнуть из очереди');
  assert.equal(st.lastSyncOk, false, 'malformed 2xx — ошибка');
  assert.match(st.lastSyncError, /Некорректный ответ|не подтвердил/);
});

test('модель БПЛА сохраняется в результатах, solo и фильтруется по ней', (t) => {
  const dir = tmpDir();
  results.initResults({ dataDir: dir, syncUrl: 'http://sync.test', syncToken: '' });
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} });

  assert.equal(results.archiveNetEvent({
    roomId: 8,
    raceKey: 'model-1',
    track: 'utt1',
    mode: 'angle',
    rows: [
      { user_id: 1, name: 'A', done: true, fin: 45, time: 45, prog: 40,
          model: 'racing', motor: '2807', prop: '5', battery: '6s' },
      { user_id: 2, name: 'B', done: true, fin: 50, time: 50, prog: 40,
          model: 'racing', motor: '2807', prop: '5', battery: '6s' },
    ],
  }), true);
  const ev = results.history(1)[0];
  assert.equal(ev.model, 'racing');
  assert.equal(ev.motor, '2807');
  assert.equal(ev.prop, '5');
  assert.equal(ev.battery, '6s');
  assert.equal(ev.rows[0].model, 'racing');
  assert.equal(ev.rows[0].motor, '2807');

  assert.equal(results.archiveSoloResult({
    name: 'Пилот', track: 'utt1', mode: 'angle', model: 'racing',
    motor: '2807', prop: '5', battery: '6s', time: 45,
  }), true);
  assert.equal(results.archiveSoloResult({
    name: 'Пилот', track: 'utt1', mode: 'angle', model: 'mini2',
    motor: '0802', prop: '2', battery: '2s', time: 50,
  }), true);

  const racing = results.records(new URL('http://relay/api/results/records?kind=solo&track=utt1&model=racing'));
  assert.equal(racing.total, 1);
  assert.equal(racing.groups[0].rows[0].model, 'racing');
  assert.equal(racing.groups[0].rows[0].motor, '2807');
  assert.equal(racing.groups[0].rows[0].prop, '5');
  assert.equal(racing.groups[0].rows[0].battery, '6s');
  assert.equal(racing.groups[0].rows[0].time, 45);
  const mini2 = results.records(new URL('http://relay/api/results/records?kind=solo&track=utt1&model=mini2'));
  assert.equal(mini2.total, 1);
  assert.equal(mini2.groups[0].rows[0].model, 'mini2');
  assert.equal(mini2.groups[0].rows[0].motor, '0802');
  assert.equal(mini2.groups[0].rows[0].time, 50);
  const none = results.records(new URL('http://relay/api/results/records?kind=solo&track=utt1&model=__none__'));
  assert.equal(none.total, 0);
  assert.ok(racing.facets.models.includes('racing'));
});

test('старые записи без параметров сборки заполняются значениями релея по умолчанию', (t) => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'results.json'), JSON.stringify({
    version: 1,
    updatedAt: 1700000000000,
    events: [{
      key: 'old:1',
      source: 'comp',
      title: 'Старый заезд',
      track: 'utt1',
      mode: 'angle',
      format: 'heats',
      rated: false,
      finishedAt: 1700000000000,
      rows: [
        { user_id: 1, name: 'A', place: 1, fin: 45, time: 45, prog: 40, done: true, failed: false },
        { user_id: 2, name: 'B', place: 2, fin: 50, time: 50, prog: 40, done: true, failed: false },
      ],
    }],
  }));
  fs.writeFileSync(path.join(dir, 'solo.json'), JSON.stringify({
    version: 1,
    updatedAt: 1700000000000,
    records: [{
      name: 'Пилот', class_name: '', track: 'utt1', mode: 'angle',
      time: 45, stars: 3, attempts: 2, best_at: 1700000000000, last_at: 1700000000000,
    }],
  }));
  results.initResults({ dataDir: dir, syncUrl: 'http://sync.test', syncToken: '' });
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} });

  const ev = results.history(1)[0];
  assert.equal(ev.model, 'mini2');
  assert.equal(ev.motor, '2306');
  assert.equal(ev.prop, '3');
  assert.equal(ev.battery, '4s');
  assert.equal(ev.rows[0].model, 'mini2');
  assert.equal(ev.rows[0].motor, '2306');
  assert.equal(ev.rows[1].prop, '3');
  assert.equal(ev.rows[1].battery, '4s');

  const board = results.records(new URL('http://relay/api/results/records?kind=solo&track=utt1'));
  const row = board.groups[0].rows[0];
  assert.equal(row.model, 'mini2');
  assert.equal(row.motor, '2306');
  assert.equal(row.prop, '3');
  assert.equal(row.battery, '4s');

  const savedEvents = JSON.parse(fs.readFileSync(path.join(dir, 'results.json'), 'utf8'));
  assert.equal(savedEvents.events[0].model, 'mini2');
  assert.equal(savedEvents.events[0].rows[0].battery, '4s');
  const savedSolo = JSON.parse(fs.readFileSync(path.join(dir, 'solo.json'), 'utf8'));
  assert.equal(savedSolo.records[0].model, 'mini2');
  assert.equal(savedSolo.records[0].motor, '2306');
  assert.equal(savedSolo.records[0].prop, '3');
  assert.equal(savedSolo.records[0].battery, '4s');
});

test('links to replay in history, records and leaderboard (relay)', (t) => {
  const dir = tmpDir();
  const ev = makeEvent('comp:c1:1');
  ev.rated = true;
  fs.writeFileSync(path.join(dir, 'results.json'), JSON.stringify({
    version: 1,
    updatedAt: Date.now(),
    events: [ev],
  }));
  const replays = require('../replays');
  replays.initReplays({ dataDir: dir });
  results.initResults({ dataDir: dir, syncUrl: '', syncToken: '' });
  t.after(() => {
    try {
      replays._state.recordings = [];
      replays._state.active.clear();
    } catch (_) {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  });

  replays.begin({
    roomId: 5, kind: 'comp', compId: 'c1', heatId: 1,
    startedAt: 1700000000000,
    pilots: [{ key: 'u:1', userId: 1, clientId: 1, name: 'A' }],
  });
  replays.addSample(5, { clientId: 1, name: 'A' }, [0, 1, 0], [0, 0, 0, 1], 1700000000100);
  const rep = replays.finish(5, { results: [] });
  assert.ok(rep);
  assert.equal(results.history(5)[0].replayId, rep.id);

  const board = results.records(new URL('http://relay/api/results/records?track=utt1&mode=angle'));
  const rowA = board.groups.flatMap((g) => g.rows).find((r) => r.name === 'A');
  assert.ok(rowA);
  assert.equal(rowA.replayId, rep.id);

  const lb = results.leaderboard(10);
  const la = lb.find((r) => r.user_id === 1);
  assert.ok(la);
  assert.equal(la.lastReplayId, rep.id);
  const lbB = lb.find((r) => r.user_id === 2);
  assert.equal(lbB.lastReplayId, rep.id, 'replay applies to all participants of the event');

  assert.equal(results.archiveNetEvent({
    roomId: 9, raceKey: 'r9:abc', track: 'utt1', mode: 'angle',
    rows: [
      { user_id: 1, name: 'A', done: true, fin: 45, time: 45, prog: 40 },
      { user_id: 2, name: 'B', done: true, fin: 50, time: 50, prog: 40 },
      { user_id: 3, name: 'C', done: true, fin: 20, time: 20, prog: 40 },
    ],
  }), true);
  replays.begin({
    roomId: 9, kind: 'room', track: 'utt1', mode: 'angle',
    startedAt: 1700000005000,
    pilots: [{ key: 'u:1', userId: 1, clientId: 1, name: 'A' }],
  });
  replays.addSample(9, { clientId: 1, name: 'A' }, [0, 1, 0], [0, 0, 0, 1], 1700000005100);
  const rep2 = replays.finish(9, { reason: 'finish', raceKey: 'r9:abc', results: [] });
  assert.ok(rep2);
  const lanHist = results.history(5).find((e) => e.key === 'lan:9:r9:abc');
  assert.ok(lanHist);
  assert.equal(lanHist.replayId, rep2.id);
  const lanBoard = results.records(new URL('http://relay/api/results/records?track=utt1&mode=angle'));
  const lanRow = lanBoard.groups[0].rows.find((r) => r.name === 'C');
  assert.ok(lanRow);
  assert.equal(lanRow.replayId, rep2.id, 'record row links to the replay of the event with its best result');

  assert.equal(results.archiveSoloResult({ name: 'A', track: 'utt1', mode: 'angle', time: 25 }), true);
  const soloBoard = results.records(new URL('http://relay/api/results/records?track=utt1&mode=angle'));
  const soloRow = soloBoard.groups.flatMap((g) => g.rows).find((r) => r.name === 'A');
  assert.ok(soloRow);
  assert.equal(soloRow.kind, 'solo');
  assert.equal(Number(soloRow.time), 25);
  assert.equal(soloRow.replayId, '', 'solo record must not borrow replay of a slower comp result');
});
