'use strict';

import {
  PILOT_STORAGE_KEY, PILOT_API_URL, ACHIEVEMENTS, ACH_CATEGORIES, PILOT_RANKS,
  PILOT_TRACKS, PILOT_LOCATIONS, PILOT_FREE_MAPS, PILOT_NIGHT_TRACKS, PILOT_XP,
  createPilotState, normalizePilotState, pilotSummary,
  pilotAchievementProgress, pilotMergeServer, pilotMergeLocal, pilotEnsureRank, pilotDayKey,
  pilotStorageKey,
  pilotWindowDays, pilotWindowXp, pilotEventKey, pilotRankForXp,
} from './achievements.js';
import { trackName } from './tracks.js';
import { escapeHtml, fmtDate, fmtTime } from './ui-format.js';

(function(){
  const AUTH_BASE = 'https://auth.nayanovaacademy.ru';
  const AUTH_CHECK = AUTH_BASE + '/api/check.php';
  const elAuth = document.getElementById('pilAuth');
  const elError = document.getElementById('pilError');
  const elStatus = document.getElementById('pilStatus');
  const elHero = document.getElementById('pilHero');
  const elChart = document.getElementById('pilChart');
  const elChartMeta = document.getElementById('pilChartMeta');
  const elStats = document.getElementById('pilStats');
  const elFilters = document.getElementById('pilFilters');
  const elAch = document.getElementById('pilAch');
  const elRefresh = document.getElementById('pilRefresh');

  let state = null;
  let achFilter = 'all';
  let authUser = null;
  let localMode = location.protocol === 'http:' || new URLSearchParams(location.search).has('lan');
  let busy = false;
  let retryTimer = 0;

  function setNote(el, text){
    if(!el) return;
    if(!text){ el.hidden = true; el.textContent = ''; return; }
    el.hidden = false;
    el.textContent = text;
  }
  function setAuthHtml(html){
    if(!elAuth) return;
    if(!html){ elAuth.hidden = true; elAuth.innerHTML = ''; return; }
    elAuth.hidden = false;
    elAuth.innerHTML = html;
  }
  function save(){
    try{
      if(!state) return;
      /* Merge-before-write с вкладкой симулятора: пока шёл sync-запрос,
         там могли появиться новые pending-события/достижения. */
      const key = pilotStorageKey(state.accountId);
      const raw = localStorage.getItem(key);
      if(raw){
        let cur = null;
        try{ cur = normalizePilotState(JSON.parse(raw)); }catch(_){}
        if(cur) pilotMergeLocal(state, cur);
      }
      localStorage.setItem(key, JSON.stringify(state));
    }catch(_){}
  }
  function loadStored(uid){
    const key = pilotStorageKey(uid);
    let raw = null;
    try{ raw = localStorage.getItem(key) || (!uid ? localStorage.getItem(PILOT_STORAGE_KEY) : null); }catch(_){}
    if(!raw) return null;
    let parsed = null;
    try{ parsed = JSON.parse(raw); }catch(_){}
    const st = normalizePilotState(parsed);
    if(uid) st.accountId = uid;
    return st;
  }
  function loadLocal(uid){
    const useUid = uid != null ? Number(uid) || 0 : (state ? Number(state.accountId) || 0 : 0);
    const stored = loadStored(useUid);
    state = stored || createPilotState();
    if(useUid) state.accountId = useUid;
    pilotEnsureRank(state, Date.now());
    return state;
  }

  function fmtDuration(sec){
    const s = Math.max(0, Math.round(Number(sec) || 0));
    if(s < 60) return s + ' с';
    const m = Math.floor(s / 60);
    if(m < 60) return m + ' мин';
    return Math.floor(m / 60) + ' ч ' + (m % 60) + ' мин';
  }
  function fmtLeft(ms){
    const left = Math.max(0, Number(ms) || 0);
    const h = Math.floor(left / 3600000);
    const m = Math.max(1, Math.floor((left % 3600000) / 60000));
    return h > 0 ? (h + ' ч ' + m + ' мин') : (m + ' мин');
  }
  function distinctTracks(stats, only){
    const set = new Set();
    for(const [key, t] of Object.entries(stats.tracks || {})){
      if(!t || !t.done) continue;
      const tr = key.slice(0, key.indexOf('|'));
      if(!only || only.includes(tr)) set.add(tr);
    }
    return set.size;
  }
  function countThree(stats, mode){
    let n = 0;
    for(const [key, t] of Object.entries(stats.tracks || {})){
      if(!t || !t.done || t.stars < 3) continue;
      if(mode && !key.endsWith('|' + mode)) continue;
      n++;
    }
    return n;
  }

  function renderHero(){
    const now = Date.now();
    const sum = pilotSummary(state, now);
    const fc = sum.forecast;
    const idx = sum.rankIndex;
    const next = sum.next;
    const delta = fc.windowXp - sum.windowXp;
    const deltaCls = delta > 0 ? 'up' : (delta < 0 ? 'down' : '');
    const deltaTxt = delta > 0 ? '+' + delta : String(delta);
    const nextText = next
      ? `до «${escapeHtml(next.title)}» ещё ${sum.toNext} XP`
      : 'максимальный ранг';
    elHero.innerHTML =
      '<div class="pil-rank-row">' +
        '<div class="pil-rank-badge" aria-hidden="true">🎖️</div>' +
        '<div class="pil-rank-main">' +
          '<div class="pil-rank-title">' + escapeHtml(sum.rank.title) + '</div>' +
          '<div class="pil-rank-sub">Ранг ' + (idx + 1) + ' из ' + PILOT_RANKS.length +
            ' · всего опыта: ' + sum.xpTotal + ' XP · достижений: ' + sum.unlocked + ' / ' + sum.totalAchievements + '</div>' +
        '</div>' +
        '<div class="pil-window"><b>' + sum.windowXp + '</b><span>XP за 30 дней (ранг на сегодня; в зачёт идут дни до вчерашнего)</span></div>' +
      '</div>' +
      '<progress class="pil-prog" max="100" value="' + Math.round(sum.progress * 100) + '" ' +
        'aria-label="Прогресс до следующего ранга"></progress>' +
      '<div class="pil-prog-next"><span>' + nextText + '</span>' +
        '<span>Следующее обновление ранга: ' + escapeHtml(fmtTime(sum.nextUpdateAt)) +
        ' (через ' + fmtLeft(sum.nextUpdateAt - now) + ')</span></div>' +
      '<div class="pil-forecast">' +
        (sum.todayXp > 0
          ? 'Сегодня заработано <b>+' + sum.todayXp + ' XP</b> — войдёт в ранг после обновления. '
          : 'Сегодня опыт ещё не начислялся. ') +
        'Прогноз на завтра: <b>' + fc.windowXp + ' XP</b> → ' + escapeHtml(fc.title) +
        ' (<span class="' + deltaCls + '">' + (delta > 0 ? '+' : '') + deltaTxt + '</span>' +
        (fc.expiring > 0 ? ', из окна выпадет ' + fc.expiring + ' XP' : '') + '). ' +
        'В зачёт идут 30 календарных дней включая сегодняшний; день считается по Самаре (UTC+4).' +
      '</div>';
  }

  function drawChart(){
    const c = elChart;
    if(!c || !c.getContext) return;
    const dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
    const cssW = Math.max(300, c.clientWidth || 900);
    const cssH = Math.max(160, c.clientHeight || 220);
    c.width = Math.round(cssW * dpr);
    c.height = Math.round(cssH * dpr);
    const ctx = c.getContext('2d');
    if(!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    const today = pilotDayKey(Date.now());
    const days = pilotWindowDays(today, 30);
    const vals = days.map(d => Math.max(0, Math.round(Number(state.dailyXp[d]) || 0)));
    const max = Math.max(10, ...vals);
    const padL = 34, padR = 10, padT = 14, padB = 26;
    const plotW = cssW - padL - padR;
    const plotH = cssH - padT - padB;
    ctx.font = '10px Segoe UI, system-ui, Arial, sans-serif';
    ctx.textBaseline = 'middle';
    /* Горизонтальная сетка и подписи. */
    ctx.strokeStyle = 'rgba(159,208,255,.12)';
    ctx.fillStyle = '#8fa6bd';
    ctx.lineWidth = 1;
    for(let i = 0; i <= 2; i++){
      const y = padT + plotH * i / 2;
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(cssW - padR, y); ctx.stroke();
      ctx.textAlign = 'right';
      ctx.fillText(String(Math.round(max * (1 - i / 2))), padL - 6, y);
    }
    const n = days.length;
    const step = plotW / n;
    const barW = Math.max(3, step - 3);
    for(let i = 0; i < n; i++){
      const v = vals[i];
      if(v <= 0) continue;
      const h = Math.max(2, plotH * v / max);
      const x = padL + i * step + (step - barW) / 2;
      const y = padT + plotH - h;
      ctx.fillStyle = days[i] === today ? '#ffe066' : '#6fb7ef';
      ctx.fillRect(x, y, barW, h);
    }
    /* Подписи дат: начало окна, середина, сегодня. */
    ctx.fillStyle = '#8fa6bd';
    ctx.textAlign = 'left';
    ctx.fillText(days[0].slice(8) + '.' + days[0].slice(5, 7), padL, cssH - 10);
    ctx.textAlign = 'center';
    ctx.fillText(days[14].slice(8) + '.' + days[14].slice(5, 7), padL + plotW / 2, cssH - 10);
    ctx.textAlign = 'right';
    ctx.fillStyle = '#ffe066';
    ctx.fillText('сегодня', cssW - padR, cssH - 10);
    elChartMeta.textContent = 'Сумма за окно: ' + pilotWindowXp(state.dailyXp, today) +
      ' XP · максимум за день: ' + max + ' XP · жёлтый столбец — сегодня';
  }

  function renderStats(){
    const s = state.stats;
    const cards = [
      ['Полёты', s.flights],
      ['В воздухе', fmtDuration(s.flightSec)],
      ['Ворота и цели', s.gates],
      ['Трасс пройдено', distinctTracks(s) + ' / ' + PILOT_TRACKS.length],
      ['Трасс на 3★', countThree(s)],
      ['Локаций открыто', Object.keys(s.maps || {}).length + ' / ' + PILOT_LOCATIONS.length],
      ['Уроков пройдено', Object.keys(s.levels || {}).length + ' / 15'],
      ['Чистых кругов', (s.style && s.style.cleanRuns) || 0],
      ['Сетевых заездов', s.online.races],
      ['Побед', s.online.wins],
      ['Серия дней', (s.streak.best || 0) + ' (сейчас ' + (s.streak.days || 0) + ')'],
      ['Рестартов', s.restarts],
    ];
    elStats.innerHTML = cards.map(([name, val]) =>
      '<div class="pil-stat"><b>' + escapeHtml(String(val)) + '</b><span>' + escapeHtml(name) + '</span></div>').join('');
  }

  function renderFilters(){
    const items = [{ id: 'all', title: 'Все' }].concat(ACH_CATEGORIES);
    elFilters.innerHTML = items.map(c =>
      '<button type="button" class="pil-filter' + (achFilter === c.id ? ' active' : '') +
      '" aria-pressed="' + (achFilter === c.id ? 'true' : 'false') +
      '" data-cat="' + escapeHtml(c.id) + '">' + escapeHtml(c.title) + '</button>').join('');
    elFilters.querySelectorAll('button[data-cat]').forEach(btn => {
      btn.addEventListener('click', () => {
        achFilter = btn.dataset.cat || 'all';
        renderFilters();
        renderAchievements();
      });
    });
  }

  function renderAchievements(){
    const list = ACHIEVEMENTS.filter(a => achFilter === 'all' || a.cat === achFilter);
    if(!list.length){
      elAch.innerHTML = '<div class="pil-empty">В этой категории пока нет достижений.</div>';
      return;
    }
    const order = { 'learn': 0, 'tracks': 1, 'skill': 2, 'explore': 3, 'online': 4, 'series': 5, 'secret': 6 };
    /* Сортируем по категориям каталога; внутри категории — сначала открытые. */
    const sorted = list.slice().sort((a, b) => {
      const ua = state.achievements[a.id] ? 0 : 1;
      const ub = state.achievements[b.id] ? 0 : 1;
      if(achFilter === 'all' && order[a.cat] !== order[b.cat]) return order[a.cat] - order[b.cat];
      if(ua !== ub) return ua - ub;
      return 0;
    });
    elAch.innerHTML = sorted.map(a => {
      const unlocked = state.achievements[a.id] || null;
      const hiddenNow = a.hidden && !unlocked;
      const prog = pilotAchievementProgress(a, state.stats);
      const title = hiddenNow ? 'Скрытое достижение' : a.title;
      const desc = hiddenNow ? 'Откроется по мере игры — условие пока не раскрыто.' : a.desc;
      const icon = hiddenNow ? '❓' : a.icon;
      let under = '';
      if(unlocked){
        under = '<div class="pil-ach-date">Получено' +
          (unlocked.at ? ' ' + escapeHtml(fmtDate(unlocked.at)) : '') + '</div>';
      }else if(!hiddenNow){
        under = '<div class="pil-ach-prog"><progress max="' + prog.target + '" value="' + prog.cur + '" aria-label="Прогресс достижения"></progress>' +
          '<span>' + prog.cur + ' / ' + prog.target + '</span></div>';
      }
      return '<div class="pil-ach' + (unlocked ? ' unlocked' : '') + (hiddenNow ? ' hidden-ach' : '') + '">' +
        '<div class="pil-ach-icon" aria-hidden="true">' + escapeHtml(icon) + '</div>' +
        '<div class="pil-ach-body">' +
          '<div class="pil-ach-title"><span>' + escapeHtml(title) + '</span>' +
            '<span class="pil-ach-xp">+' + a.xp + ' XP</span></div>' +
          '<div class="pil-ach-desc">' + escapeHtml(desc) + '</div>' +
          under +
        '</div>' +
      '</div>';
    }).join('');
  }

  function renderAuthNote(){
    if(authUser){
      setAuthHtml('👤 <b>' + escapeHtml(authUser.display_name || authUser.login || 'Пилот') + '</b> — профиль синхронизирован с сайтом. ' +
        '<a href="' + escapeHtml(AUTH_BASE + '/api/logout.php?redirect=' + encodeURIComponent(location.href)) + '" rel="noopener">Выйти</a>');
      return;
    }
    if(localMode){
      setAuthHtml('');
      return;
    }
    const loginUrl = AUTH_BASE + '/index.php?page=login&redirect=' + encodeURIComponent(location.href);
    setAuthHtml('👤 Вы не вошли: показан локальный профиль этого браузера. ' +
      '<a href="' + escapeHtml(loginUrl) + '" rel="noopener">Войдите через портал</a>, ' +
      'чтобы сохранять ранг и достижения на аккаунте и синхронизировать их между устройствами.');
  }

  function render(){
    if(!state) loadLocal();
    renderAuthNote();
    renderHero();
    drawChart();
    renderStats();
    renderFilters();
    renderAchievements();
  }

  function pendingEvents(){
    return (state.pending || []).slice(0, 200).map(e => {
      const out = { kind: e.kind, ref: e.ref, day: e.day };
      if(e.mode) out.mode = e.mode;
      if(e.level) out.level = e.level;
      return out;
    });
  }
  function unsyncedAchievements(){
    const out = {};
    for(const [id, a] of Object.entries(state.achievements || {})){
      if(a && !a.synced) out[id] = { at: Number(a.at) || Date.now() };
    }
    return out;
  }

  async function checkAuth(){
    try{
      const res = await fetch(AUTH_CHECK, { credentials: 'include', headers: { 'Accept': 'application/json' } });
      if(!res.ok) return null;
      const data = await res.json();
      if(data && data.authenticated && data.user) return data.user;
      return null;
    }catch(_){
      return null;
    }
  }

  async function syncNow(){
    if(localMode || busy) return;
    busy = true;
    setNote(elError, '');
    try{
      if(!authUser) authUser = await checkAuth();
      if(!authUser){
        setNote(elStatus, '');
        render();
        return;
      }
      const uid = Number(authUser.id) || 0;
      if(uid && Number(state.accountId || 0) !== uid){
        const prevUid = Number(state.accountId || 0);
        if(prevUid) save();               /* чужой профиль остаётся под своим ключом */
        const own = loadStored(uid);
        if(own){
          state = own;
          state.accountId = uid;
        }else if(!prevUid){
          /* Первый вход: клонируем гостя, гостевой ключ сохраняем отдельно. */
          state = normalizePilotState(JSON.parse(JSON.stringify(state)));
          state.accountId = uid;
        }else{
          state = createPilotState();
          state.accountId = uid;
        }
        pilotEnsureRank(state, Date.now());
        save();
      }
      const sentPending = pendingEvents();
      const sentKeys = new Set((state.pending || []).slice(0, 200).map(e => e.key || pilotEventKey(e)));
      const sentAch = unsyncedAchievements();
      const sentIds = Object.keys(sentAch);
      const res = await fetch(PILOT_API_URL, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({ action: 'sync', events: sentPending, achievements: sentAch, stats: state.stats || null }),
      });
      if(res.status === 401){
        authUser = null;
        setNote(elStatus, '');
        render();
        return;
      }
      let data = null;
      try{ data = await res.json(); }catch(_){}
      if(!res.ok || !data || !data.state){
        throw new Error((data && data.error) || ('HTTP ' + res.status));
      }
      const sync = data.sync || data.state.sync || null;
      if(sync && Array.isArray(sync.acceptedEvents)){
        const accepted = new Set(sync.acceptedEvents);
        state.pending = (state.pending || []).filter(e => !accepted.has(e.key || pilotEventKey(e)));
      }else{
        state.pending = (state.pending || []).filter(e => !sentKeys.has(e.key));
      }
      const srvAch = data.state.achievements && typeof data.state.achievements === 'object' ? data.state.achievements : {};
      const acceptedAch = sync && Array.isArray(sync.acceptedAchievements) ? new Set(sync.acceptedAchievements) : null;
      for(const id of sentIds){
        const local = state.achievements[id];
        if(!local) continue;
        if(srvAch[id]) local.synced = true;
        else if(acceptedAch) local.synced = acceptedAch.has(id);
        else {
          const meta = ACHIEVEMENTS.find(a => a.id === id);
          if(!(meta && meta.verified)) local.synced = true;
        }
        if(!local.synced) local.rejected = true;
        else delete local.rejected;
      }
      for(const id of Object.keys(srvAch)){
        if(state.achievements[id]){
          state.achievements[id].synced = true;
          delete state.achievements[id].rejected;
        }
      }
      pilotMergeServer(state, data.state, Date.now());
      save();
      const pendingLeft = (state.pending || []).length;
      const unconfirmedAch = Object.values(state.achievements || {}).filter(a => a && !a.synced).length;
      const tail = (pendingLeft || unconfirmedAch)
        ? ' · не подтверждено сервером: ' + pendingLeft + ' событий, ' + unconfirmedAch + ' достижений'
        : '';
      setNote(elStatus, 'Профиль синхронизирован с сайтом · ранг обновлён ' +
        (state.rank && state.rank.day ? state.rank.day : 'сегодня') + tail);
      render();
    }catch(err){
      setNote(elError, 'Не удалось синхронизировать профиль с сайтом: ' +
        (err && err.message ? err.message : 'сеть недоступна') + '. Показан локальный профиль.');
      render();
    }finally{
      busy = false;
      const unsyncedLeft = state && (
        (state.pending && state.pending.length) ||
        Object.values(state.achievements || {}).some(a => a && !a.synced));
      if(unsyncedLeft && !localMode && authUser && !retryTimer){
        retryTimer = setTimeout(()=>{ retryTimer = 0; syncNow(); }, 20000);
      }
    }
  }

  elRefresh.addEventListener('click', () => {
    loadLocal(state ? state.accountId : 0);
    render();
    if(!localMode) syncNow();
  });
  window.addEventListener('storage', (e) => {
    if(String(e.key || '').startsWith(PILOT_STORAGE_KEY)){
      loadLocal(state ? state.accountId : 0);
      render();
    }
  });
  window.addEventListener('resize', () => { drawChart(); });
  setInterval(() => { if(!document.hidden) render(); }, 60000);

  loadLocal();
  render();
  if(!localMode) syncNow();
})();
