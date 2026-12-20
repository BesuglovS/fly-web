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
export const STUDIO_EVENT_MAX = 4;
export const STUDIO_BATTLE_GATES = 4;
export const STUDIO_BATTLE_DIST = 55;
export const STUDIO_LEADER_RADIUS = 28;
export const STUDIO_LEADER_MAX = 4;
const STUDIO_SWITCH_MARGIN = 0.18;

export function createStudioState() {
  return {
    enabled: false,
    current: null,
    currentSince: null,
    prev: new Map(),
    prevLeader: '',
    events: [],
    nextEventId: 1,
    overrideUntil: 0,
    overrideView: '',
    wasRunning: false,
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
  state.wasRunning = false;
}

export function studioSetEnabled(state, enabled, now) {
  if (!state) return;
  state.enabled = !!enabled;
  state.overrideUntil = 0;
  state.overrideView = '';
  state.current = null;
  state.currentSince = null;
  state.wasRunning = false;
  if (state.enabled) {
    /* События после долгого ручного режима не должны всплыть пачкой. */
    state.prev = new Map();
    state.prevLeader = '';
    state.events = [];
  }
}

export function studioManualView(state, view, now) {
  if (!state) return;
  state.overrideUntil = (Number(now) || 0) + STUDIO_OVERRIDE_MS;
  state.overrideView = String(view == null ? '' : view);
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
    const av = Number(a[k]);
    const bv = Number(b[k]);
    if (!Number.isFinite(av) || !Number.isFinite(bv)) return null;
    const d = av - bv;
    sum += d * d;
  }
  return Math.sqrt(sum);
}

function leaderGroupIds(active) {
  if (!active.length) return [];
  const leader = active[0];
  const lp = leader;
  const near = [];
  for (let i = 1; i < active.length; i++) {
    const p = active[i];
    const d = pilotDistance(p, lp);
    if (d != null && d <= STUDIO_LEADER_RADIUS) near.push({ p, d });
  }
  near.sort((a, b) => a.d - b.d);
  return [pid(leader)].concat(near.slice(0, STUDIO_LEADER_MAX - 1).map((x) => pid(x.p)));
}

function battlePairs(active) {
  const out = [];
  for (let i = 0; i + 1 < active.length; i++) {
    const a = active[i];
    const b = active[i + 1];
    const gapGates = Math.abs(num(a.prog, 0) - num(b.prog, 0));
    if (gapGates > STUDIO_BATTLE_GATES) continue;
    const dist = pilotDistance(a, b);
    if (dist != null && dist > STUDIO_BATTLE_DIST) continue;
    const aheadPlace = Math.max(1, num(a.place, i + 1));
    const placeWeight = aheadPlace === 1 ? 1.55
      : (aheadPlace === 2 ? 1.10 : (aheadPlace === 3 ? 0.78 : 0.45));
    const gateClose = 1 - Math.min(gapGates, STUDIO_BATTLE_GATES) / (STUDIO_BATTLE_GATES + 1);
    const distClose = dist == null ? 0.35 : 1 - Math.min(dist, STUDIO_BATTLE_DIST) / STUDIO_BATTLE_DIST;
    const score = 1.0 + placeWeight + 0.55 * gateClose + 0.55 * distClose;
    out.push({ a, b, aheadPlace, gapGates, dist, score });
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
  const ev = {
    id: state.nextEventId++,
    kind,
    text: String(text || ''),
    ids: (ids || []).map(String).filter(Boolean),
    at: now,
    clockMs: Math.max(0, num(clockMs, 0)),
    expiresAt: now + STUDIO_EVENT_TTL_MS,
  };
  state.events.push(ev);
  if (state.events.length > STUDIO_EVENT_MAX) state.events.splice(0, state.events.length - STUDIO_EVENT_MAX);
  return ev;
}

function detectEvents(state, snap, now) {
  const pilots = Array.isArray(snap.pilots) ? snap.pilots : [];
  const prev = state.prev;
  const total = Math.max(1, num(snap.totalGates, 1));
  const milestones = [Math.max(1, total - 1), Math.ceil(total / 2)];
  const next = new Map();

  if (snap.running) {
    const orderNow = pilots
      .filter((p) => p && (p.place || p.prog != null))
      .slice()
      .sort((a, b) => num(a.place, 999) - num(b.place, 999) || num(b.prog, 0) - num(a.prog, 0));
    const orderPrev = Array.from(prev.values())
      .filter((x) => x && x.place > 0)
      .sort((a, b) => a.place - b.place);

    /* Сходы и финиши. */
    for (const p of pilots) {
      if (!p) continue;
      const id = pid(p);
      const old = prev.get(id);
      const nowFailed = !!p.failed;
      const nowDone = !!p.done;
      if (old) {
        if (!old.failed && nowFailed && !old.done) {
          addEvent(state, now, snap.clockMs, 'fail', 'Сход: ' + (p.name || 'Гонщик'), [id]);
        }
        if (!old.done && nowDone && !nowFailed) {
          const t = num(p.fin, num(p.time, 0));
          addEvent(state, now, snap.clockMs, 'finish',
            'Финиш: ' + (p.name || 'Гонщик') + (t > 0 ? ' · ' + t.toFixed(1) + ' с' : ''),
            [id]);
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
      });
    }

    /* Лидер среди активных (не финишировавших/сходов). */
    const activeNow = orderNow.filter((p) => !p.done && !p.failed && p.place > 0);
    const leaderNow = activeNow[0] || null;
    const leaderIdNow = leaderNow ? pid(leaderNow) : '';
    const oldLeaderNow = state.prevLeader
      ? pilots.find((x) => x && pid(x) === state.prevLeader)
      : null;
    const prevLeaderActive = !!(state.prevLeader && oldLeaderNow
      && !oldLeaderNow.done && !oldLeaderNow.failed);
    if (leaderIdNow && prevLeaderActive && leaderIdNow !== state.prevLeader
        && prev.has(leaderIdNow)) {
      const oldName = (prev.get(state.prevLeader) || {}).name || 'Лидер';
      addEvent(state, now, snap.clockMs, 'lead',
        'Новый лидер: ' + (leaderNow.name || 'Гонщик') + ' (обошёл ' + oldName + ')',
        [leaderIdNow, state.prevLeader]);
    }

    /* Обгоны: место улучшилось; для 1-го места уже есть событие лидера. */
    if (orderPrev.length && prev.size) {
      for (const p of activeNow) {
        const id = pid(p);
        const old = prev.get(id);
        if (!old || !old.place || old.done || old.failed) continue;
        const place = num(p.place, 0);
        if (!place || place >= old.place || place === 1) continue;
        const aheadPrev = orderPrev.find((x) => x.place === place);
        if (!aheadPrev) continue;
        const aheadId = Array.from(prev.entries()).find(([, v]) => v === aheadPrev);
        const otherId = aheadId ? aheadId[0] : '';
        if (!otherId || otherId === id) continue;
        addEvent(state, now, snap.clockMs, 'overtake',
          (p.name || 'Гонщик') + ' обошёл ' + (aheadPrev.name || 'соперника'),
          [id, otherId]);
      }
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
      });
    }
  }

  /* Дедупликация одинаковых событий в одном тике (несколько источников). */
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
  if (!view || view === 'overview') {
    return makeShot('overview', [], '', 'Обзор', 'manual', 0);
  }
  if (view === 'leaders') {
    const active = pilots
      .filter((p) => p && !p.done && !p.failed && num(p.place, 0) > 0)
      .slice()
      .sort((a, b) => num(a.place, 999) - num(b.place, 999));
    return makeShot('leaders', leaderGroupIds(active), '', 'Лидеры', 'manual', 0);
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
  const active = pilots
    .filter((p) => p && !p.done && !p.failed && num(p.place, 0) > 0)
    .slice()
    .sort((a, b) => num(a.place, 999) - num(b.place, 999) || num(b.prog, 0) - num(a.prog, 0));
  const list = [];

  if (!snap.running) {
    const phase = String(snap.phase || '');
    const label = phase === 'done' ? 'Заезд завершён' : (phase === 'countdown' || phase === 'waiting' ? 'Старт' : 'Ожидание');
    const reason = phase === 'done' ? 'done' : (phase === 'countdown' || phase === 'waiting' ? 'start' : 'idle');
    list.push(makeShot('overview', pilots.map(pid), '', label, reason, 5));
    return { list, active, pilots };
  }

  if (!pilots.length) {
    list.push(makeShot('overview', [], '', 'Ожидание гонщиков', 'idle', 1));
    return { list, active, pilots };
  }

  /* Только что финишировавший — короткий план крупным планом. */
  let finishFocus = null;
  for (const ev of state.events) {
    if (ev.kind !== 'finish' || !(ev.expiresAt >= now)) continue;
    if (now - ev.at > STUDIO_FINISH_FOCUS_MS) continue;
    const p = pilots.find((x) => x && pid(x) === (ev.ids[0] || ''));
    if (p) {
      finishFocus = p;
      list.push(makeShot('finish', [pid(p)], pid(p), 'Финиш · ' + (p.name || 'Гонщик'), 'finish',
        4.2 + eventBonus(state.events, now, pid(p), null)));
    }
  }

  const overviewScore = active.length <= 1 ? 1.45 : 0.28;
  list.push(makeShot('overview', pilots.map(pid), '', active.length <= 1 ? 'Обзор трассы' : 'Общий обзор',
    'overview', overviewScore));

  if (active.length) {
    const leader = active[0];
    const leaderId = pid(leader);
    const leaderProg = num(leader.prog, 0);
    const gatesLeft = Math.max(0, total - leaderProg);
    const finishRun = gatesLeft <= 2 && total > 2;
    const leaderLabel = finishRun ? 'Финишный рывок · ' + (leader.name || 'Лидер')
      : 'Лидер · ' + (leader.name || 'Гонщик');

    const groupIds = leaderGroupIds(active);
    const groupScore = 0.82 + (groupIds.length > 1 ? 0.14 * (groupIds.length - 1) : 0)
      + (finishRun ? 0.35 : 0) + eventBonus(state.events, now, leaderId, null) * 0.35;
    list.push(makeShot('leaders', groupIds, '', groupIds.length > 1 ? 'Группа лидеров' : 'Лидер',
      finishRun ? 'finish-run' : 'leaders', groupScore));

    const battles = battlePairs(active);
    const bestBattle = battles[0] || null;
    const battleByPilot = new Map();
    for (const b of battles) {
      const aId = pid(b.a);
      const bId = pid(b.b);
      const evBonus = eventBonus(state.events, now, aId, bId);
      const pairScore = b.score + evBonus + 0.12;
      const label = 'Дуэль за ' + b.aheadPlace + '-е место';
      list.push(makeShot('battle', [aId, bId], '', label, 'battle', pairScore));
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
      list.push(makeShot('fpv', [id], id, label, reason, score));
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
  } else {
    /* Все финишировали/сошли: держим обзор, пока не начнётся новый заезд. */
    const failedOnly = pilots.every((p) => p && p.failed);
    if (failedOnly) {
      list.push(makeShot('overview', pilots.map(pid), '', 'Заезд завершён', 'done', 5));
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
    return top;
  }

  /* Крупное событие (финиш, смена лидера, обгон) пробивает минимальное
     удержание, если даёт заметный прирост приоритета. */
  const hardCut = top.key !== cur.key && (top.score - curCand.score) >= 1.15
    && (top.reason === 'finish' || top.reason === 'battle' || top.reason === 'leader'
      || top.kind === 'battle' || top.kind === 'finish');
  if (age < STUDIO_MIN_HOLD_MS && !hardCut) {
    state.current = curCand;
    return curCand;
  }

  if (top.key !== cur.key && top.score > curCand.score + STUDIO_SWITCH_MARGIN) {
    state.current = top;
    state.currentSince = now;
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
export function studioStep(state, snap, now) {
  const t = num(now, 0);
  const safeSnap = {
    running: !!snap.running,
    phase: String(snap.phase || ''),
    totalGates: Math.max(1, num(snap.totalGates, 1)),
    clockMs: Math.max(0, num(snap.clockMs, 0)),
    pilots: Array.isArray(snap.pilots) ? snap.pilots : [],
  };
  if (!state.enabled) {
    return {
      shot: manualShot(state, safeSnap.pilots, t),
      auto: null,
      manual: false,
      overrideLeftMs: 0,
      events: state.events.slice(),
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
  if (state.overrideUntil && state.overrideUntil <= t) {
    state.overrideUntil = 0;
    state.overrideView = '';
  }
  const left = Math.max(0, (state.overrideUntil || 0) - t);
  const manual = left > 0 && !!state.overrideView;
  const shot = manual ? manualShot(state, safeSnap.pilots, t) : auto;
  return {
    shot,
    auto,
    manual,
    overrideLeftMs: manual ? left : 0,
    events: state.events.slice(),
  };
}

/** Человекочитаемая подпись причины плана для бейджа студии. */
export function studioReasonLabel(shot) {
  if (!shot) return '';
  switch (shot.reason) {
    case 'start': return 'СТАРТ';
    case 'done': return 'ЗАЕЗД ЗАВЕРШЁН';
    case 'finish': return 'ФИНИШ';
    case 'finish-run': return 'ФИНИШНЫЙ РЫВОК';
    case 'leader': return 'ЛИДЕР';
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
