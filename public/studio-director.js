/**
 * Режим студии для наблюдателя/администратора соревнования: чистый автомат
 * выбора «самого интересного» вида и событий заезда. Без DOM и three.js —
 * проверяется в node (tools/test-client-logic.mjs).
 *
 * Вход (snapshot):
 *   {
 *     running, phase: 'waiting'|'countdown'|'running'|'done',
 *     totalGates, clockMs,
 *     pilots: [{
 *       id, name, place, prog, done, failed, fin, time,
 *       x, y, z, speed, alt,
 *     }],
 *   }
 *
 * Выход studioStep():
 *   {
 *     shot: { key, kind, ids, pilotId, label, reason, score },
 *     manual, overrideLeftMs, events,
 *   }
 * kind: 'overview' | 'leaders' | 'battle' | 'fpv' | 'finish'
 */

export const STUDIO_MIN_HOLD_MS = 4000;
export const STUDIO_MAX_HOLD_MS = 12000;
export const STUDIO_OVERRIDE_MS = 15000;
export const STUDIO_EVENT_TTL_MS = 7000;
export const STUDIO_FINISH_FOCUS_MS = 4500;
export const STUDIO_EVENT_MAX = 8;
export const STUDIO_PHOTO_FINISH_S = 0.5;
export const STUDIO_PHOTO_WINDOW_MS = 4000;
export const STUDIO_GATE_LOCK_DIST = 14;
export const STUDIO_GATE_LOCK_MAX_MS = 1200;
export const STUDIO_GATE_LOCK_MIN_SPEED = 5;
export const STUDIO_BATTLE_GATES = 4;
export const STUDIO_BATTLE_DIST = 55;
export const STUDIO_BATTLE_KEEP_GATES = 6;
export const STUDIO_BATTLE_KEEP_DIST = 70;
export const STUDIO_LEADER_RADIUS = 28;
export const STUDIO_LEADER_KEEP = 36;
export const STUDIO_LEADER_SWAP = 6;
export const STUDIO_LEADER_MAX = 4;
export const STUDIO_START_OVERVIEW_MS = 2500;
export const STUDIO_PLACE_MOVE_TTL_MS = 3000;
export const STUDIO_EVENT_COOLDOWN_MS = 1100;
const STUDIO_SWITCH_MARGIN = 0.18;
/* Приоритет события эфира (шкала из прототипа broadcast-lab): чем выше,
   тем крупнее событие для фильтра ленты, звука и будущих перехватов. */
export const EVENT_PRIORITY = {
  record: 10, finish: 9, photo: 8, fail: 7, lead: 6, overtake: 6,
  dropout: 5, rejoin: 4, duel: 4, sector: 3, gate: 2, start: 3,
};
export const EVENT_MAJOR_MIN = 4;
/* Сближение в дуэли: «борьба вот-вот начнётся», если B догоняет A за ≤ ETA с. */
export const STUDIO_CATCH_ETA = 10;

export function createStudioState() {
  return {
    enabled: false,
    cfg: { aggression: 0.5, minHoldMs: STUDIO_MIN_HOLD_MS, margin: STUDIO_SWITCH_MARGIN },
    current: null,
    currentSince: null,
    prev: new Map(),
    prevLeader: '',
    events: [],
    nextEventId: 1,
    overrideUntil: 0,
    overrideView: '',
    overrideLocked: false,
    wasRunning: false,
    battleKey: '',
    leadIds: [],
    placeMoves: new Map(),
    eventCooldown: new Map(),
    pendingMoves: new Map(),
    recentFinishes: [],
    lastDataRev: null,
    gateLockSince: 0,
    nearGateAt: 0,
  };
}

export function studioReset(state) {
  if (!state) return;
  state.current = null;
  state.currentSince = null;
  state.prev = new Map();
  state.prevLeader = '';
  state.events = [];
  state.nextEventId = 1;
  state.overrideUntil = 0;
  state.overrideView = '';
  state.overrideLocked = false;
  state.wasRunning = false;
  state.battleKey = '';
  state.leadIds = [];
  state.placeMoves = new Map();
  state.eventCooldown = new Map();
  state.pendingMoves = new Map();
  state.recentFinishes = [];
  state.lastDataRev = null;
  state.gateLockSince = 0;
  state.nearGateAt = 0;
}

export function studioSetEnabled(state, enabled, now) {
  if (!state) return;
  state.enabled = !!enabled;
  state.overrideUntil = 0;
  state.overrideView = '';
  state.overrideLocked = false;
  state.current = null;
  state.currentSince = null;
  state.wasRunning = false;
  if (state.enabled) {
    /* События после долгого ручного режима не должны всплыть пачкой. */
    state.prev = new Map();
    state.prevLeader = '';
    state.events = [];
    state.battleKey = '';
    state.leadIds = [];
    state.placeMoves = new Map();
    state.eventCooldown = new Map();
    state.pendingMoves = new Map();
    state.recentFinishes = [];
    state.lastDataRev = null;
    state.gateLockSince = 0;
    state.nearGateAt = 0;
  }
}

export function studioManualView(state, view, now, lock) {
  if (!state) return;
  state.overrideView = String(view == null ? '' : view);
  state.overrideLocked = !!lock;
  state.overrideUntil = state.overrideLocked
    ? 0 : (Number(now) || 0) + STUDIO_OVERRIDE_MS;
}

export function studioClearOverride(state) {
  if (!state) return;
  state.overrideUntil = 0;
  state.overrideView = '';
  state.overrideLocked = false;
}

/**
 * Настройки режиссёра (применяются вживую, сохраняются вызывающей стороной):
 *   aggression 0..1 — напор: выше → легче жёсткая склейка (finish/battle/leader);
 *   minHoldMs 1500..10000 — минимальное удержание плана;
 *   margin 0.05..0.6 — запас смены плана по score.
 * Значения по умолчанию совпадают с прежними константами.
 */
export function studioSetCfg(state, patch) {
  if (!state) return null;
  const p = patch || {};
  const cur = state.cfg || (state.cfg = { aggression: 0.5, minHoldMs: STUDIO_MIN_HOLD_MS, margin: STUDIO_SWITCH_MARGIN });
  if ('aggression' in p) cur.aggression = Math.max(0, Math.min(1, num(p.aggression, 0.5)));
  if ('minHoldMs' in p) cur.minHoldMs = Math.max(1500, Math.min(10000, num(p.minHoldMs, STUDIO_MIN_HOLD_MS)));
  if ('margin' in p) cur.margin = Math.max(0.05, Math.min(0.6, num(p.margin, STUDIO_SWITCH_MARGIN)));
  return cur;
}

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function pid(p) {
  return String(p && p.id != null ? p.id : '');
}

function makeShot(kind, ids, pilotId, label, reason, score) {
  const list = (ids || []).map(String).filter(Boolean);
  const hasPilot = pilotId != null && pilotId !== '';
  const keyId = hasPilot ? String(pilotId) : list.join(',');
  return {
    key: kind + ':' + keyId,
    kind,
    ids: list,
    pilotId: hasPilot ? String(pilotId) : '',
    label: String(label || ''),
    reason: String(reason || kind),
    score: num(score, 0),
  };
}

function pilotDistance(a, b) {
  if (!a || !b) return null;
  const coords = ['x', 'y', 'z'];
  let sum = 0;
  for (const k of coords) {
    if (a[k] == null || b[k] == null) return null;
    const av = Number(a[k]);
    const bv = Number(b[k]);
    if (!Number.isFinite(av) || !Number.isFinite(bv)) return null;
    const d = av - bv;
    sum += d * d;
  }
  return Math.sqrt(sum);
}

/* Единая гистерезисная группа вокруг лидера: используется и ручным видом
   «Лидеры», и авто-планом студии, и повтором (DIR-02) — одна копия логики и
   константы по умолчанию STUDIO_LEADER_* (при желании переопределяются opts). */
export function leaderGroupIds(active, state, opts) {
  const o = opts || {};
  const radius = num(o.radius, STUDIO_LEADER_RADIUS);
  const keep = num(o.keep, STUDIO_LEADER_KEEP);
  const swap = num(o.swap, STUDIO_LEADER_SWAP);
  const max = Math.max(1, Math.round(num(o.max, STUDIO_LEADER_MAX)));
  if (!active.length) {
    if (state) state.leadIds = [];
    return [];
  }
  const leader = active[0];
  const leadId = pid(leader);
  const held = [];
  const heldIds = new Set([leadId]);
  const byId = new Map(active.map((p) => [pid(p), p]));
  for (const rawId of (state && state.leadIds) || []) {
    const id = String(rawId);
    if (id === leadId || held.length >= max - 1) continue;
    const p = byId.get(id);
    if (!p) continue;
    const d = pilotDistance(p, leader);
    if (d == null || d > keep) continue;
    held.push({ p, d });
    heldIds.add(id);
  }
  const near = [];
  for (const p of active) {
    const id = pid(p);
    if (id === leadId || heldIds.has(id)) continue;
    const d = pilotDistance(p, leader);
    if (d != null && d <= radius) near.push({ p, d });
  }
  near.sort((a, b) => a.d - b.d);
  for (const cand of near) {
    if (held.length < max - 1) {
      held.push(cand);
      heldIds.add(pid(cand.p));
      continue;
    }
    let wi = -1;
    let wd = -1;
    for (let i = 0; i < held.length; i++) {
      if (held[i].d > wd) {
        wd = held[i].d;
        wi = i;
      }
    }
    if (wi >= 0 && cand.d < wd - swap) {
      heldIds.delete(pid(held[wi].p));
      held[wi] = cand;
      heldIds.add(pid(cand.p));
    }
  }
  const ids = [leadId].concat(held.map((x) => pid(x.p)));
  if (state) state.leadIds = ids.slice();
  return ids;
}

function pairMetrics(a, b) {
  const gapGates = Math.abs(num(a.prog, 0) - num(b.prog, 0));
  const dist = pilotDistance(a, b);
  return { gapGates, dist };
}

function battleScore(a, b, gapGates, dist, aheadPlace) {
  const placeWeight = aheadPlace === 1 ? 1.55
    : (aheadPlace === 2 ? 1.10 : (aheadPlace === 3 ? 0.78 : 0.45));
  const gateClose = 1 - Math.min(gapGates, STUDIO_BATTLE_GATES) / (STUDIO_BATTLE_GATES + 1);
  const distClose = dist == null ? 0.35 : 1 - Math.min(dist, STUDIO_BATTLE_DIST) / STUDIO_BATTLE_DIST;
  return 1.0 + placeWeight + 0.55 * gateClose + 0.55 * distClose;
}

function battlePairs(active, heldKey) {
  const out = [];
  const hasCoords = (p) => p
    && p.x != null && p.y != null && p.z != null
    && Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y))
    && Number.isFinite(Number(p.z));
  for (let i = 0; i + 1 < active.length; i++) {
    const a = active[i];
    const b = active[i + 1];
    /* Борт без координат (обрыв связи, только строка таблицы) в дуэли
       не участвует: иначе расстояние «неизвестно» считалось бы близким. */
    if (!hasCoords(a) || !hasCoords(b)) continue;
    const key = 'pair:' + pid(a) + ',' + pid(b);
    const m = pairMetrics(a, b);
    const strict = m.gapGates <= STUDIO_BATTLE_GATES
      && (m.dist == null || m.dist <= STUDIO_BATTLE_DIST);
    const relaxed = m.gapGates <= STUDIO_BATTLE_KEEP_GATES
      && (m.dist == null || m.dist <= STUDIO_BATTLE_KEEP_DIST);
    /* Сближение по вектору относительной скорости вдоль линии визирования:
       closing > 0, когда преследователь B догоняет лидера A. */
    let closing = 0;
    if (m.dist != null && m.dist > 0.01) {
      const dx = (Number(a.x) - Number(b.x)) / m.dist;
      const dy = (Number(a.y) - Number(b.y)) / m.dist;
      const dz = (Number(a.z) - Number(b.z)) / m.dist;
      const dvx = num(b.vx, 0) - num(a.vx, 0);
      const dvy = num(b.vy, 0) - num(a.vy, 0);
      const dvz = num(b.vz, 0) - num(a.vz, 0);
      closing = dvx * dx + dvy * dy + dvz * dz;
    }
    const catchEta = closing > 0.35 && m.dist != null ? m.dist / closing : Infinity;
    /* Намерение: преследователь догонит за ≤ STUDIO_CATCH_ETA с (борьба
       «вот-вот начнётся») — допускаем пару чуть дальше обычного радиуса. */
    const intent = catchEta <= STUDIO_CATCH_ETA
      && m.gapGates <= STUDIO_BATTLE_KEEP_GATES
      && m.dist != null && m.dist <= STUDIO_BATTLE_KEEP_DIST * 2;
    if (!strict && !intent && !(relaxed && key === heldKey)) continue;
    const aheadPlace = Math.max(1, num(a.place, i + 1));
    let score = battleScore(a, b, m.gapGates, m.dist, aheadPlace);
    if (key === heldKey) score += 0.28;
    if (intent) score += 0.85 * (1 - Math.min(1, catchEta / STUDIO_CATCH_ETA));
    out.push({
      a, b, key, aheadPlace, gapGates: m.gapGates, dist: m.dist, gapM: m.dist,
      closing, catchEta, score,
    });
  }
  out.sort((x, y) => y.score - x.score);
  return out;
}

function eventBonus(events, now, idA, idB) {
  let bonus = 0;
  for (const ev of events) {
    if (!(ev.expiresAt > now)) continue;
    const age = Math.max(0, now - ev.at);
    const k = 1 - 0.45 * Math.min(1, age / STUDIO_EVENT_TTL_MS);
    const ids = ev.ids || [];
    const hitA = idA != null && ids.indexOf(String(idA)) >= 0;
    const hitB = idB != null && ids.indexOf(String(idB)) >= 0;
    if (ev.kind === 'finish') {
      if (hitA) bonus = Math.max(bonus, 2.4 * k);
    } else if (ev.kind === 'lead') {
      if (hitA) bonus = Math.max(bonus, 1.15 * k);
      if (hitB && hitA) bonus = Math.max(bonus, 0.85 * k);
    } else if (ev.kind === 'overtake') {
      if (hitA && hitB) bonus = Math.max(bonus, 0.8 * k);
      else if (hitA) bonus = Math.max(bonus, 0.55 * k);
    } else if (ev.kind === 'gate') {
      if (hitA) bonus = Math.max(bonus, 0.32 * k);
    }
  }
  return bonus;
}

function addEvent(state, now, clockMs, kind, text, ids) {
  const list = (ids || []).map(String).filter(Boolean);
  const cooldownKey = String(kind) + ':' + list.slice().sort().join(':');
  const cooldown = state.eventCooldown || new Map();
  if ((cooldown.get(cooldownKey) || 0) > now) return null;
  if (cooldown.size > 64) {
    for (const [k, until] of cooldown) if (until <= now) cooldown.delete(k);
  }
  cooldown.set(cooldownKey, now + STUDIO_EVENT_COOLDOWN_MS);
  state.eventCooldown = cooldown;
  const ev = {
    id: state.nextEventId++,
    kind,
    text: String(text || ''),
    ids: list,
    at: now,
    clockMs: Math.max(0, num(clockMs, 0)),
    priority: EVENT_PRIORITY[kind] || 1,
    expiresAt: now + STUDIO_EVENT_TTL_MS,
  };
  state.events.push(ev);
  /* При переполнении вытесняем самое слабое по приоритету (при равенстве —
     самое старое), а не слепой FIFO: бурст финишей/ворот не должен съедать
     смену лидера или обгон. */
  while (state.events.length > STUDIO_EVENT_MAX) {
    let drop = 0;
    for (let i = 1; i < state.events.length; i++) {
      const a = state.events[i];
      const b = state.events[drop];
      if ((a.priority || 0) < (b.priority || 0)
          || ((a.priority || 0) === (b.priority || 0) && (a.at || 0) < (b.at || 0))) {
        drop = i;
      }
    }
    state.events.splice(drop, 1);
  }
  return ev;
}

function detectEvents(state, snap, now) {
  const pilots = Array.isArray(snap.pilots) ? snap.pilots : [];
  const prev = state.prev;
  if (!state.placeMoves) state.placeMoves = new Map();
  if (!state.pendingMoves) state.pendingMoves = new Map();
  if (!Array.isArray(state.recentFinishes)) state.recentFinishes = [];
  for (const [id, move] of state.placeMoves) {
    if (!move || !(move.until > now)) state.placeMoves.delete(id);
  }
  state.recentFinishes = state.recentFinishes
    .filter((x) => x && now - x.at <= STUDIO_PHOTO_WINDOW_MS);
  const total = Math.max(1, num(snap.totalGates, 1));
  const milestones = [Math.max(1, total - 1), Math.ceil(total / 2)];
  const next = new Map();
  const hasRev = snap.dataRev != null && Number.isFinite(Number(snap.dataRev));
  const dataRev = hasRev ? Number(snap.dataRev) : null;

  if (snap.running) {
    /* Подтверждение смены места: новое место должно продержаться минимум
       250 мс И прийти в следующем обновлении race (dataRev), иначе дребезг
       строк/переподключений не порождает фантомных обгонов. Без dataRev
       (старые вызовы/юнит-тесты) достаточно выдержки по времени. */
    for (const [id, pend] of Array.from(state.pendingMoves.entries())) {
      const p = pilots.find((x) => x && pid(x) === id);
      if (!p || p.done || p.failed || num(p.place, 0) !== pend.toPlace) {
        state.pendingMoves.delete(id);
        continue;
      }
      const age = now - pend.since;
      const revOk = hasRev ? (pend.rev != null && dataRev !== pend.rev) : true;
      if (age < 250 || !revOk) continue;
      state.pendingMoves.delete(id);
      const delta = pend.fromPlace - pend.toPlace;
      if (delta <= 0) continue;
      state.placeMoves.set(id, { delta, until: now + STUDIO_PLACE_MOVE_TTL_MS });
      if (pend.toPlace === 1) {
        addEvent(state, now, snap.clockMs, 'lead',
          'Новый лидер: ' + (p.name || 'Гонщик')
            + (pend.otherName ? ' (обошёл ' + pend.otherName + ')' : ''),
          [id, pend.otherId].filter(Boolean));
      } else {
        addEvent(state, now, snap.clockMs, 'overtake',
          (p.name || 'Гонщик') + ' обошёл ' + (pend.otherName || 'соперника'),
          [id, pend.otherId].filter(Boolean));
      }
    }

    /* Сходы и финиши. */
    for (const p of pilots) {
      if (!p) continue;
      const id = pid(p);
      const old = prev.get(id);
      const nowFailed = !!p.failed;
      const nowDone = !!p.done;
      if (old) {
        const newPlace = num(p.place, 0) || 0;
        if (old.place > 0 && newPlace > 0 && old.place !== newPlace) {
          if (newPlace < old.place && !old.done && !old.failed && !nowDone && !nowFailed) {
            const pend = state.pendingMoves.get(id);
            if (!pend || pend.toPlace !== newPlace) {
              /* Кого именно обошли: тот, кто занимал новое место в прошлом
                 снимке (для прыжка на 1-е место это прежний лидер). */
              let otherId = '';
              let otherName = '';
              for (const [oid, ov] of prev) {
                if (oid !== id && ov && ov.place === newPlace) {
                  otherId = oid;
                  otherName = ov.name || 'соперника';
                  break;
                }
              }
              if (!otherId && newPlace === 1 && state.prevLeader && state.prevLeader !== id) {
                const ov = prev.get(state.prevLeader);
                otherId = state.prevLeader;
                otherName = (ov && ov.name) || 'Лидер';
              }
              state.pendingMoves.set(id, {
                fromPlace: old.place,
                toPlace: newPlace,
                otherId,
                otherName: otherName || 'соперника',
                since: now,
                rev: hasRev ? dataRev : null,
              });
            }
          } else if (newPlace > old.place) {
            state.pendingMoves.delete(id);
            state.placeMoves.set(id, {
              delta: old.place - newPlace,
              until: now + STUDIO_PLACE_MOVE_TTL_MS,
            });
          }
        }
        if (!old.failed && nowFailed && !old.done) {
          addEvent(state, now, snap.clockMs, 'fail', 'Сход: ' + (p.name || 'Гонщик'), [id]);
        }
        /* Обрыв и возврат связи станции (REP-01): строка ученика остаётся
           в таблице, а лента трансляции сообщает зрителю, что случилось. */
        const nowDisc = !!p.disconnected;
        const oldDisc = !!old.disconnected;
        if (!oldDisc && nowDisc && !nowDone && !nowFailed) {
          addEvent(state, now, snap.clockMs, 'dropout', 'Нет связи: ' + (p.name || 'Гонщик'), [id]);
        } else if (oldDisc && !nowDisc) {
          addEvent(state, now, snap.clockMs, 'rejoin', 'Вернулся: ' + (p.name || 'Гонщик'), [id]);
        }
        if (!old.done && nowDone && !nowFailed) {
          const t = num(p.fin, num(p.time, 0));
          addEvent(state, now, snap.clockMs, 'finish',
            'Финиш: ' + (p.name || 'Гонщик') + (t > 0 ? ' · ' + t.toFixed(1) + ' с' : ''),
            [id]);
          const finVal = p.fin != null && Number.isFinite(Number(p.fin)) ? Number(p.fin) : null;
          if (finVal != null) {
            const prevFin = state.recentFinishes.find((x) => x && x.id !== id
              && x.fin != null && Math.abs(x.fin - finVal) <= STUDIO_PHOTO_FINISH_S);
            if (prevFin) {
              const diff = Math.abs(prevFin.fin - finVal);
              addEvent(state, now, snap.clockMs, 'photo',
                'Фотофиниш: ' + (p.name || 'Гонщик') + ' и ' + prevFin.name
                  + ' · Δ' + diff.toFixed(2) + ' с',
                [id, prevFin.id]);
              state.recentFinishes = state.recentFinishes.filter((x) => x !== prevFin);
            }
            state.recentFinishes.push({
              id, name: p.name || 'Гонщик', fin: finVal, at: now,
            });
          }
        }
        if (!old.done && !nowDone && !old.failed && !nowFailed) {
          const oldProg = num(old.prog, 0);
          const newProg = num(p.prog, 0);
          if (newProg > oldProg) {
            for (const ms of milestones) {
              if (ms > 0 && oldProg < ms && newProg >= ms) {
                addEvent(state, now, snap.clockMs, 'gate',
                  (p.name || 'Гонщик') + ' · ворота ' + newProg + '/' + total,
                  [id]);
                break;
              }
            }
          }
        }
      }
      next.set(id, {
        name: p.name || 'Гонщик',
        place: num(p.place, 0) || 0,
        prog: num(p.prog, 0),
        done: nowDone,
        failed: nowFailed,
        disconnected: !!p.disconnected,
      });
    }
  } else {
    for (const p of pilots) {
      if (!p) continue;
      const id = pid(p);
      next.set(id, {
        name: p.name || 'Гонщик',
        place: num(p.place, 0) || 0,
        prog: num(p.prog, 0),
        done: !!p.done,
        failed: !!p.failed,
        disconnected: !!p.disconnected,
      });
    }
    state.pendingMoves.clear();
  }

  state.events = state.events.filter((ev) => ev.expiresAt > now);
  state.prev = next;
  if (snap.running) {
    const activeNow = pilots
      .filter((p) => p && !p.done && !p.failed && num(p.place, 0) > 0)
      .slice()
      .sort((a, b) => num(a.place, 999) - num(b.place, 999));
    state.prevLeader = activeNow[0] ? pid(activeNow[0]) : '';
  } else {
    state.prevLeader = '';
  }
}

function manualShot(state, pilots, now) {
  const view = String(state.overrideView || '');
  const activeSorted = pilots
    .filter((p) => p && !p.done && !p.failed && num(p.place, 0) > 0)
    .slice()
    .sort((a, b) => num(a.place, 999) - num(b.place, 999));
  if (/^gate:\d+$/.test(view)) {
    const idx = Math.max(0, Number(view.slice(5)) || 0);
    const leader = activeSorted[0] || pilots.find((p) => p) || null;
    const lid = leader ? pid(leader) : '';
    const shot = makeShot('gate', lid ? [lid] : [], lid, 'Ворота ' + (idx + 1), 'manual', 0);
    shot.gateIndex = idx;
    return shot;
  }
  if (!view || view === 'overview') {
    return makeShot('overview', [], '', 'Обзор', 'manual', 0);
  }
  if (view === 'leaders') {
    const active = activeSorted;
    return makeShot('leaders', leaderGroupIds(active, null), '', 'Лидеры', 'manual', 0);
  }
  const p = pilots.find((x) => x && pid(x) === view);
  if (p) {
    return makeShot('fpv', [pid(p)], pid(p), p.name || 'Гонщик', 'manual', 0);
  }
  return makeShot('overview', [], '', 'Обзор', 'manual', 0);
}

function buildCandidates(state, snap, now) {
  const pilots = Array.isArray(snap.pilots) ? snap.pilots : [];
  const total = Math.max(1, num(snap.totalGates, 1));
  const fresh = (p) => !!p && !p.disconnected
    && (p.staleMs == null || num(p.staleMs, 0) < 2500);
  const active = pilots
    .filter((p) => p && !p.done && !p.failed && num(p.place, 0) > 0 && fresh(p))
    .slice()
    .sort((a, b) => num(a.place, 999) - num(b.place, 999) || num(b.prog, 0) - num(a.prog, 0));
  const list = [];

  if (!snap.running) {
    const phase = String(snap.phase || '');
    let label = phase === 'done' ? 'Заезд завершён'
      : (phase === 'prep' ? 'Ожидание заезда'
        : (phase === 'countdown' || phase === 'waiting' ? 'Старт' : 'Ожидание'));
    let reason = phase === 'done' ? 'done'
      : (phase === 'prep' ? 'idle'
        : (phase === 'countdown' || phase === 'waiting' ? 'start' : 'idle'));
    /* В фазе завершённого заезда (heat_done/finished) показываем победителя:
       места приходят с сервера (heat.results), а не из локальной сортировки. */
    if (phase === 'done') {
      const winner = pilots.find((p) => p && p.done && num(p.place, 0) === 1)
        || pilots.find((p) => p && p.done);
      if (winner) {
        label = 'Победитель · ' + (winner.name || 'Гонщик');
        reason = 'podium';
      }
    }
    list.push(makeShot('overview', pilots.map(pid), '', label, reason, 5));
    return { list, active, pilots };
  }

  if (!pilots.length) {
    list.push(makeShot('overview', [], '', 'Ожидание гонщиков', 'idle', 1));
    return { list, active, pilots };
  }

  /* Только что финишировавший — короткий план крупным планом. */
  for (const ev of state.events) {
    if (ev.kind !== 'finish' || !(ev.expiresAt >= now)) continue;
    if (now - ev.at > STUDIO_FINISH_FOCUS_MS) continue;
    const p = pilots.find((x) => x && pid(x) === (ev.ids[0] || ''));
    if (p) {
      list.push(makeShot('finish', [pid(p)], pid(p), 'Финиш · ' + (p.name || 'Гонщик'), 'finish',
        4.2 + eventBonus(state.events, now, pid(p), null)));
    }
  }

  const clockMs = Math.max(0, num(snap.clockMs, 0));
  let overviewLabel = active.length <= 1 ? 'Обзор трассы' : 'Общий обзор';
  let overviewReason = 'overview';
  let overviewScore = active.length <= 1 ? 1.45 : 0.28;
  if (!active.length) {
    const winner = pilots.find((p) => p && p.done && num(p.place, 0) === 1)
      || pilots.find((p) => p && p.done);
    if (winner) {
      overviewLabel = 'Победитель · ' + (winner.name || 'Гонщик');
      overviewReason = 'podium';
      overviewScore = 5.5;
    } else if (pilots.some((p) => p && !p.done && !p.failed)) {
      /* Все активные борта временно без свежих данных: это не «заезд
         завершён», а ожидание связи — не показываем ложный финиш. */
      overviewLabel = 'Ожидание связи';
      overviewReason = 'idle';
      overviewScore = 1.4;
    } else {
      overviewLabel = 'Заезд завершён';
      overviewReason = 'done';
      overviewScore = 5;
    }
    state.battleKey = '';
    state.leadIds = [];
  } else if (active.length > 1 && clockMs < STUDIO_START_OVERVIEW_MS) {
    overviewLabel = 'Старт заезда';
    overviewReason = 'start';
    overviewScore = 6;
  }
  list.push(makeShot('overview', pilots.map(pid), '', overviewLabel, overviewReason, overviewScore));

  if (active.length) {
    const leader = active[0];
    const leaderId = pid(leader);
    const leaderProg = num(leader.prog, 0);
    const gatesLeft = Math.max(0, total - leaderProg);
    const finishRun = gatesLeft <= 2 && total > 2;
    const leaderLabel = finishRun ? 'Финишный рывок · ' + (leader.name || 'Лидер')
      : 'Лидер · ' + (leader.name || 'Гонщик');
    if (finishRun) {
      const gateIdx = Math.min(total - 1, Math.max(0, Math.round(leaderProg)));
      const gateShot = makeShot('gate', [leaderId], leaderId,
        'Ворота ' + (gateIdx + 1) + ' · ' + (leader.name || 'Лидер'), 'gate',
        2.45 + eventBonus(state.events, now, leaderId, null) * 0.8);
      gateShot.gateIndex = gateIdx;
      list.push(gateShot);
      if (active.length > 1) {
        /* Фотофиниш: оба претендента на последнем вороте и рядом друг с
           другом — отдельный план «решающие ворота» с PiP. */
        const second = active[1];
        const secondProg = num(second.prog, 0);
        const secondLeft = Math.max(0, total - secondProg);
        const gapM = pilotDistance(leader, second);
        /* Защита от битого/искусственного prog > totalGates: фотофиниш
           имеет смысл только когда оба реально на последнем вороте. */
        if(leaderProg <= total && secondProg <= total
          && secondLeft <= 1 && gapM != null && gapM <= 12){
          const pf = makeShot('gate', [leaderId, pid(second)], leaderId,
            'Фотофиниш · ворота ' + (gateIdx + 1), 'photo-finish',
            4.7 + eventBonus(state.events, now, leaderId, pid(second)) * 0.7);
          pf.gateIndex = gateIdx;
          list.push(pf);
        }
      }
    } else if (active.length > 1) {
      /* Решающие ворота дуэли за 1-е место: преследователь вплотную подошёл
         к финишу, но впереди ещё 3–4 ворот — борт у ворот крупным планом. */
      const second = active[1];
      const secondProg = num(second.prog, 0);
      const gap = Math.max(0, leaderProg - secondProg);
      const leftSecond = Math.max(0, total - secondProg);
      if (gap <= 3 && leftSecond <= 4 && total > 4) {
        const gateIdx = Math.min(total - 1, Math.max(0, Math.round(leaderProg)));
        const gateShot = makeShot('gate', [leaderId], leaderId,
          'Решающие ворота ' + (gateIdx + 1) + ' · ' + (leader.name || 'Лидер'), 'gate',
          3.9 + eventBonus(state.events, now, leaderId, null) * 0.7);
        gateShot.gateIndex = gateIdx;
        list.push(gateShot);
      }
    }

    const groupIds = leaderGroupIds(active, state);
    const groupScore = 0.82 + (groupIds.length > 1 ? 0.14 * (groupIds.length - 1) : 0)
      + (finishRun ? 0.35 : 0) + eventBonus(state.events, now, leaderId, null) * 0.35;
    list.push(makeShot('leaders', groupIds, '', groupIds.length > 1 ? 'Группа лидеров' : 'Лидер',
      finishRun ? 'finish-run' : 'leaders', groupScore));

    const battles = battlePairs(active, state.battleKey || '');
    const bestBattle = battles[0] || null;
    state.battleKey = bestBattle ? bestBattle.key : '';
    const battleByPilot = new Map();
    for (const b of battles) {
      const aId = pid(b.a);
      const bId = pid(b.b);
      const evBonus = eventBonus(state.events, now, aId, bId);
      const pairScore = b.score + evBonus + 0.12;
      const label = 'Дуэль за ' + b.aheadPlace + '-е место';
      const battleShot = makeShot('battle', [aId, bId], '', label, 'battle', pairScore);
      battleShot.gapM = b.gapM != null ? b.gapM : null;
      battleShot.gapGates = b.gapGates;
      if (Number.isFinite(b.catchEta)) battleShot.catchEta = b.catchEta;
      if (Number.isFinite(b.closing)) battleShot.closing = b.closing;
      list.push(battleShot);
      battleByPilot.set(aId, Math.max(battleByPilot.get(aId) || 0, b.score + evBonus));
      battleByPilot.set(bId, Math.max(battleByPilot.get(bId) || 0, b.score + evBonus));
    }

    for (const p of active) {
      const id = pid(p);
      const place = num(p.place, 99);
      let score = 0.42;
      let reason = 'pilot';
      let label = p.name || 'Гонщик';
      if (id === leaderId) {
        score = 1.28 + (finishRun ? 0.85 : 0);
        reason = finishRun ? 'finish-run' : 'leader';
        label = leaderLabel;
      }
      const battleScore = battleByPilot.get(id);
      if (battleScore != null) {
        score = Math.max(score, battleScore - (id === leaderId ? 0.05 : 0.12));
        if (score > 1.0) reason = 'battle';
      } else if (place === 2) {
        score = Math.max(score, 0.72);
      } else if (place === 3) {
        score = Math.max(score, 0.58);
      }
      score += eventBonus(state.events, now, id, null);
      const fpvShot = makeShot('fpv', [id], id, label, reason, score);
      if (p.nearGate) fpvShot.gateLock = true;
      list.push(fpvShot);
      if (id === leaderId || battleScore != null) {
        const chaseScore = battleScore != null ? score : score - 0.04;
        const chaseShot = makeShot('chase', [id], id, 'Погоня · ' + (p.name || 'Гонщик'), 'chase', chaseScore);
        if (p.nearGate) chaseShot.gateLock = true;
        list.push(chaseShot);
      }
    }

    /* Если борьба идёт за список — предпочитаем парный обзор, но при
       длительном удержании ротация сама переключит на FPV участника. */
    if (bestBattle) {
      const pairKey = 'battle:' + pid(bestBattle.a) + ',' + pid(bestBattle.b);
      const pair = list.find((x) => x.key === pairKey);
      if (pair) {
        const fpvA = list.find((x) => x.kind === 'fpv' && x.pilotId === pid(bestBattle.a));
        const fpvB = list.find((x) => x.kind === 'fpv' && x.pilotId === pid(bestBattle.b));
        const bestFpv = Math.max(fpvA ? fpvA.score : 0, fpvB ? fpvB.score : 0);
        if (bestFpv > pair.score + 0.05) pair.score = bestFpv + 0.02;
      }
    }
  }

  /* Уникальность ключей: если FPV и финиш дали один ключ, оставляем максимум. */
  const dedup = new Map();
  for (const c of list) {
    const prevC = dedup.get(c.key);
    if (!prevC || c.score > prevC.score) dedup.set(c.key, c);
  }
  return { list: Array.from(dedup.values()), active, pilots };
}

function pickShot(state, candidates, now) {
  const list = candidates.list || [];
  if (!list.length) {
    return makeShot('overview', [], '', 'Ожидание', 'idle', 0);
  }
  let top = list[0];
  for (const c of list) if (c.score > top.score) top = c;

  const cur = state.current;
  const curCand = cur ? list.find((c) => c.key === cur.key) : null;
  const age = state.currentSince == null ? 0 : now - state.currentSince;

  if (!cur || !curCand || state.currentSince == null) {
    state.current = top;
    state.currentSince = now;
    state.gateLockSince = 0;
    return top;
  }

  const cfg = state.cfg || {};
  const aggression = num(cfg.aggression, 0.5);
  const minHold = num(cfg.minHoldMs, STUDIO_MIN_HOLD_MS);
  const margin = num(cfg.margin, STUDIO_SWITCH_MARGIN);
  const hardNeed = 1.15 + (0.5 - aggression) * 0.6;
  const hardCut = top.key !== cur.key && (top.score - curCand.score) >= hardNeed
    && (top.reason === 'finish' || top.reason === 'battle' || top.reason === 'leader'
      || top.kind === 'battle' || top.kind === 'finish');

  /* Gate-lock: не режем план, пока фокус-борт подлетает к следующим воротам
     (иначе пролёт — главный момент трассы — остаётся за кадром). Ограничено
     1.2 с, чтобы не залипнуть на плане при затяжном проходе; чужой финиш
     всё же пробивает замок. */
  if (curCand.gateLock && !(hardCut && top.reason === 'finish')) {
    if (!state.gateLockSince) state.gateLockSince = now;
    if (now - state.gateLockSince < STUDIO_GATE_LOCK_MAX_MS) {
      state.current = curCand;
      return curCand;
    }
    state.gateLockSince = 0;
  } else if (state.gateLockSince) {
    state.gateLockSince = 0;
  }

  /* Крупное событие (финиш, смена лидера, обгон) пробивает минимальное
     удержание, если даёт заметный прирост приоритета. Порог зависит от
     «напора» режиссёра (cfg.aggression; 0.5 → прежние 1.15). */
  if (age < minHold && !hardCut) {
    state.current = curCand;
    return curCand;
  }

  if (top.key !== cur.key && top.score > curCand.score + margin) {
    state.current = top;
    state.currentSince = now;
    state.gateLockSince = 0;
    return top;
  }

  if (age >= STUDIO_MAX_HOLD_MS) {
    let alt = null;
    for (const c of list) {
      if (c.key === cur.key) continue;
      if (c.score < curCand.score - 0.35) continue;
      if (!alt || c.score > alt.score) alt = c;
    }
    if (alt) {
      state.current = alt;
      state.currentSince = now;
      state.gateLockSince = 0;
      return alt;
    }
    state.currentSince = now;
  }

  state.current = curCand;
  return curCand;
}

/**
 * Один тик автомата. Возвращает активный план с учётом ручного override:
 * ручной клик на T секунд перекрывает авто, но авторежиссёр продолжает
 * считать события и свой текущий план.
 */
/**
 * Сопоставить серверные результаты завершённого заезда (heat.results: sid,
 * place, fin, time, prog, done, failed, dns) с бортами наблюдателя (STU-07).
 * Сначала по sid (из race-сообщений: sidByPilotId — Map/объект pilotId→sid),
 * затем по имени (nameBySid — Map/объект sid→имя). Возвращает новые объекты
 * пилотов с серверными местами/статусами и прежними координатами/скоростью.
 */
export function applyServerResults(pilots, srvRows, sidByPilotId, nameBySid) {
  const list = Array.isArray(pilots) ? pilots : [];
  const getMap = (src, key) => {
    if (!src) return undefined;
    if (src instanceof Map) return src.get(key);
    return src[key];
  };
  const used = new Set();
  const rows = (Array.isArray(srvRows) ? srvRows : []).slice()
    .sort((a, b) => num(a && a.place, 99) - num(b && b.place, 99));
  const out = [];
  for (const r of rows) {
    if (!r) continue;
    const sid = Number(r.sid) || 0;
    const name = String(getMap(nameBySid, sid) || ('Ученик ' + sid));
    let peer = null;
    if (sid && sidByPilotId) {
      peer = list.find((p) => p && !used.has(p.id)
        && Number(getMap(sidByPilotId, p.id)) === sid) || null;
    }
    if (!peer) peer = list.find((p) => p && !used.has(p.id) && p.name === name) || null;
    if (peer) used.add(peer.id);
    const base = peer || { id: 'sid:' + sid, name, x: null, y: null, z: null, speed: 0, alt: 0 };
    out.push(Object.assign({}, base, {
      name,
      place: Number(r.place) || 0,
      prog: Number(r.prog) || 0,
      done: !!r.done,
      failed: !!r.failed,
      disconnected: false,
      fin: r.fin != null ? Number(r.fin) : null,
      time: Number(r.time) || 0,
    }));
  }
  return out;
}

export function studioStep(state, snap, now) {
  const t = num(now, 0);
  const safeSnap = {
    running: !!snap.running,
    phase: String(snap.phase || ''),
    totalGates: Math.max(1, num(snap.totalGates, 1)),
    clockMs: Math.max(0, num(snap.clockMs, 0)),
    dataRev: snap.dataRev != null && Number.isFinite(Number(snap.dataRev)) ? Number(snap.dataRev) : null,
    pilots: Array.isArray(snap.pilots) ? snap.pilots : [],
  };
  if (!state.enabled) {
    return {
      shot: manualShot(state, safeSnap.pilots, t),
      auto: null,
      manual: false,
      locked: false,
      overrideLeftMs: 0,
      events: state.events.slice(),
      placeMoves: {},
    };
  }
  if (safeSnap.running !== !!state.wasRunning) {
    state.wasRunning = !!safeSnap.running;
    state.current = null;
    state.currentSince = null;
  }
  detectEvents(state, safeSnap, t);
  const candidates = buildCandidates(state, safeSnap, t);
  const auto = pickShot(state, candidates, t);
  state.events = state.events.filter((ev) => ev.expiresAt > t);
  if (!state.overrideLocked && state.overrideUntil && state.overrideUntil <= t) {
    state.overrideUntil = 0;
    state.overrideView = '';
  }
  const manual = !!state.overrideView
    && (state.overrideLocked || (state.overrideUntil || 0) > t);
  const locked = !!(manual && state.overrideLocked);
  const left = manual && !locked
    ? Math.max(0, (state.overrideUntil || 0) - t) : 0;
  const shot = manual ? manualShot(state, safeSnap.pilots, t) : auto;
  const placeMoves = {};
  for (const [id, move] of state.placeMoves || []) {
    if (move && move.until > t) placeMoves[id] = move.delta;
  }
  return {
    shot,
    auto,
    manual,
    locked,
    overrideLeftMs: left,
    events: state.events.slice(),
    placeMoves,
  };
}

/** Человекочитаемая подпись причины плана для бейджа студии. */
export function studioReasonLabel(shot) {
  if (!shot) return '';
  switch (shot.reason) {
    case 'start': return 'СТАРТ';
    case 'podium': return 'ПОДИУМ';
    case 'done': return 'ЗАЕЗД ЗАВЕРШЁН';
    case 'finish': return 'ФИНИШ';
    case 'photo-finish': return 'ФОТОФИНИШ';
    case 'finish-run': return 'ФИНИШНЫЙ РЫВОК';
    case 'leader': return 'ЛИДЕР';
    case 'chase': return 'ПОГОНЯ';
    case 'battle': return 'БОРЬБА';
    case 'leaders': return 'ЛИДЕРЫ';
    case 'gate': return 'ВОРОТА';
    case 'manual': return 'РУЧНОЙ ВЫБОР';
    case 'overview': return 'ОБЗОР';
    case 'idle': return 'ОЖИДАНИЕ';
    default: return String(shot.label || '').toUpperCase();
  }
}

/** Стрелка/аббревиатура типа плана для мини-карты и таблицы. */
export function studioFocusIds(shot) {
  if (!shot) return [];
  if (shot.kind === 'overview') return [];
  if (shot.kind === 'leaders') return (shot.ids || []).slice();
  if (shot.pilotId) return [shot.pilotId];
  return (shot.ids || []).slice();
}
