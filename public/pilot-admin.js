'use strict';

import {
  ACHIEVEMENTS, ACH_CATEGORIES, PILOT_RANKS, PILOT_TRACKS, PILOT_LOCATIONS,
  pilotAchievementProgress, pilotSummary, pilotDayKey, pilotWindowDays, pilotWindowXp,
} from './achievements.js';
import { escapeHtml, fmtDate, fmtTime } from './ui-format.js';

(function(){
  const AUTH_BASE = 'https://auth.nayanovaacademy.ru';
  const API = '/api/results/pilot_admin.php';

  const elListForm = document.getElementById('paListForm');
  const elClass = document.getElementById('paClass');
  const elQ = document.getElementById('paQ');
  const elSort = document.getElementById('paSort');
  const elPer = document.getElementById('paPer');
  const elRefresh = document.getElementById('paRefresh');
  const elReset = document.getElementById('paReset');
  const elAuth = document.getElementById('paAuth');
  const elLogin = document.getElementById('paLogin');
  const elError = document.getElementById('paError');
  const elStatus = document.getElementById('paStatus');
  const elSummary = document.getElementById('paSummary');
  const elList = document.getElementById('paList');
  const elPager = document.getElementById('paPager');

  const elDetail = document.getElementById('paDetail');
  const elDetailName = document.getElementById('paDetailName');
  const elDetailMeta = document.getElementById('paDetailMeta');
  const elDetailNote = document.getElementById('paDetailNote');
  const elBack = document.getElementById('paBack');
  const elHero = document.getElementById('paHero');
  const elChart = document.getElementById('paChart');
  const elChartMeta = document.getElementById('paChartMeta');
  const elStats = document.getElementById('paStats');
  const elStatsMeta = document.getElementById('paStatsMeta');
  const elAchFilters = document.getElementById('paAchFilters');
  const elAch = document.getElementById('paAch');

  let page = 1;
  let pages = 1;
  let loadSeq = 0;
  let viewSeq = 0;
  let pendingClass = '';
  let pendingUser = 0;
  let detailUserId = 0;
  let detail = null;
  let lastParticipants = null;
  let achFilter = 'all';

  function showAuth(){
    elAuth.hidden = false;
    elLogin.href = AUTH_BASE + '/index.php?page=login&redirect=' + encodeURIComponent(location.href);
    elList.innerHTML = '<div class="adm-empty">Войдите как администратор, чтобы открыть лётные книжки.</div>';
    elSummary.textContent = '';
    elPager.innerHTML = '';
    closeDetail(false);
  }
  function showError(text){
    elError.hidden = false;
    elError.textContent = text;
  }
  function clearNotes(){
    elError.hidden = true;
    elError.textContent = '';
    elAuth.hidden = true;
  }
  function setNote(el, text){
    if(!el) return;
    if(!text){ el.hidden = true; el.textContent = ''; return; }
    el.hidden = false;
    el.textContent = text;
  }

  function fillClassSelect(values){
    const cur = elClass.value || pendingClass;
    elClass.innerHTML = '<option value="">Все классы</option>' +
      values.map((v) => '<option value="' + escapeHtml(v) + '">' + escapeHtml(v) + '</option>').join('') +
      '<option value="__none__">Без класса</option>';
    if(cur && cur !== '__none__' && values.indexOf(cur) < 0){
      const opt = document.createElement('option');
      opt.value = cur;
      opt.textContent = cur;
      elClass.appendChild(opt);
    }
    if(cur) elClass.value = cur;
    pendingClass = '';
  }
  function setSelect(el, value){
    if(!value) return;
    const ok = Array.from(el.options).some((o) => o.value === value);
    if(ok) el.value = value;
  }

  function buildQuery(){
    const p = new URLSearchParams();
    if(elClass.value) p.set('class', elClass.value);
    if(elQ.value.trim()) p.set('q', elQ.value.trim());
    if(elSort.value && elSort.value !== 'class') p.set('sort', elSort.value);
    p.set('per', elPer.value || '25');
    p.set('page', String(page));
    return p;
  }
  function readUrl(){
    const p = new URLSearchParams(location.search);
    setSelect(elSort, p.get('sort') || 'class');
    setSelect(elPer, p.get('per') || '25');
    elQ.value = p.get('q') || '';
    pendingClass = p.get('class') || '';
    const pg = Number(p.get('page'));
    if(Number.isFinite(pg) && pg > 0) page = Math.trunc(pg);
    const uid = Number(p.get('user'));
    pendingUser = Number.isFinite(uid) && uid > 0 ? Math.trunc(uid) : 0;
  }
  function syncUrl(){
    const p = buildQuery();
    if(!p.get('class') && pendingClass) p.set('class', pendingClass);
    if(detailUserId) p.set('user', String(detailUserId));
    const qs = p.toString();
    const next = location.pathname + (qs ? '?' + qs : '') + (location.hash || '');
    const cur = location.pathname + location.search + (location.hash || '');
    if(next !== cur){
      try{ history.replaceState(null, '', next); }catch(_){}
    }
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
      const pos = key.indexOf('|');
      if(pos <= 0) continue;
      const tr = key.slice(0, pos);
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
  function emptyStats(){
    return {
      flights: 0, gates: 0, flightSec: 0, distanceKm: 0, restarts: 0,
      levels: {}, tracks: {},
      style: { softLanding: false, lowBattery: false, motorFail: false, cleanRun: false, cleanRuns: 0, acroTrack: false },
      maps: {},
      online: { races: 0, wins: 0, podiums: 0, tournaments: 0, tournamentWins: 0, pair: 0, fullGrid: 0, compHeats: 0, ratedRaces: 0 },
      streak: { days: 0, best: 0, lastDay: '' },
      freeSec: 0,
    };
  }
  function detailStats(){
    const base = emptyStats();
    const s = (detail && detail.stats) || {};
    const out = Object.assign(base, s);
    out.levels = Object.assign({}, s.levels || {});
    out.tracks = Object.assign({}, s.tracks || {});
    out.style = Object.assign(base.style, s.style || {});
    out.online = Object.assign(base.online, s.online || {});
    out.maps = Object.assign({}, s.maps || {});
    out.streak = Object.assign(base.streak, s.streak || {});
    return out;
  }
  function detailViewState(){
    const st = (detail && detail.state) || {};
    return {
      dailyXp: st.dailyXp || {},
      rank: st.rank || null,
      achievements: st.achievements || {},
      stats: detailStats(),
    };
  }
  function detailNowMs(){
    const n = Number(detail && detail.state && detail.state.serverNow);
    return Number.isFinite(n) && n > 0 ? n : Date.now();
  }

  /* ─── Список участников ─────────────────────────────────────────────── */

  function renderList(participants){
    if(!Array.isArray(participants) || !participants.length){
      elList.innerHTML = '<div class="adm-empty">Участников не найдено.</div>';
      return;
    }
    elList.innerHTML =
      '<div class="res-table-wrap" tabindex="0" role="region" aria-label="Список участников">' +
      '<table class="res-table pa-table">' +
        '<thead><tr>' +
          '<th>Участник</th><th>Класс</th><th>Ранг</th>' +
          '<th class="num">XP за 30 дней</th><th class="num">Всего XP</th>' +
          '<th class="num">Достижения</th><th class="num">Полёты</th>' +
          '<th class="num hide-sm">В воздухе</th><th></th>' +
        '</tr></thead><tbody>' +
        participants.map((p) => {
          const r = p.rank || {};
          const uid = Number(p.user_id) || 0;
          return '<tr' + (uid === detailUserId ? ' class="me"' : '') + '>' +
            '<td class="name">' + escapeHtml(p.name || ('Участник ' + uid)) + '</td>' +
            '<td>' + escapeHtml(p.class_name || '—') + '</td>' +
            '<td>' + escapeHtml(r.title || '—') + '</td>' +
            '<td class="num">' + Number(r.windowXp || 0) + '</td>' +
            '<td class="num">' + Number(p.xpTotal || 0) + '</td>' +
            '<td class="num">' + Number(p.achievements || 0) + ' / ' + ACHIEVEMENTS.length + '</td>' +
            '<td class="num">' + (p.hasStats ? Number(p.flights || 0) : '—') + '</td>' +
            '<td class="num hide-sm">' + (p.hasStats ? escapeHtml(fmtDuration(p.flightSec)) : '—') + '</td>' +
            '<td><button type="button" class="res-btn pa-open" data-user="' + uid + '">Открыть</button></td>' +
          '</tr>';
        }).join('') +
      '</tbody></table></div>';
    elList.querySelectorAll('button[data-user]').forEach((btn) => {
      btn.addEventListener('click', () => openDetail(Number(btn.dataset.user), true));
    });
  }

  function renderPager(){
    if(pages <= 1){
      elPager.innerHTML = '';
      return;
    }
    const buttons = [];
    const add = (p, label, cls, disabled) => {
      buttons.push('<button type="button" class="res-btn ' + (cls || '') + '" data-page="' + p + '"' +
        (disabled ? ' disabled' : '') + '>' + label + '</button>');
    };
    add(Math.max(1, page - 1), '←', '', page <= 1);
    const start = Math.max(1, page - 3);
    const end = Math.min(pages, page + 3);
    if(start > 1) add(1, '1');
    if(start > 2) buttons.push('<span class="res-muted">…</span>');
    for(let p = start; p <= end; p++) add(p, String(p), p === page ? 'cur' : '');
    if(end < pages - 1) buttons.push('<span class="res-muted">…</span>');
    if(end < pages) add(pages, String(pages));
    add(Math.min(pages, page + 1), '→', '', page >= pages);
    elPager.innerHTML = buttons.join('');
    elPager.querySelectorAll('button[data-page]').forEach((b) => {
      b.addEventListener('click', () => {
        page = Math.max(1, Math.min(pages, Number(b.dataset.page) || 1));
        loadList(false);
      });
    });
  }

  async function loadList(resetPage){
    const my = ++loadSeq;
    clearNotes();
    if(resetPage) page = 1;
    elRefresh.disabled = true;
    try{
      const res = await fetch(API + '?' + buildQuery().toString(), {
        credentials: 'include',
        headers: { 'Accept': 'application/json' },
      });
      let data = null;
      try{ data = await res.json(); }catch(_){}
      if(my !== loadSeq) return;
      if(res.status === 401){ showAuth(); return; }
      if(res.status === 403){
        showError('Лётные книжки доступны только администратору auth-web. Войдите под администраторской учётной записью.');
        elList.innerHTML = '';
        elSummary.textContent = '';
        elPager.innerHTML = '';
        closeDetail(false);
        return;
      }
      if(!res.ok){
        throw new Error((data && data.error) || ('HTTP ' + res.status));
      }
      const facets = data.facets || {};
      fillClassSelect(Array.isArray(facets.classes) ? facets.classes : []);
      pages = Math.max(1, Number(data.pages) || 1);
      page = Math.max(1, Math.min(pages, Number(data.page) || 1));
      elSummary.textContent = 'Участников: ' + (Number(data.total) || 0) +
        ' · страница ' + page + ' из ' + pages +
        (data.updatedAt ? ' · ' + fmtTime(data.updatedAt) : '') +
        (data.authOk === false ? ' · портал auth-web недоступен: показаны только участники из архива' : '');
      lastParticipants = Array.isArray(data.participants) ? data.participants : [];
      renderList(lastParticipants);
      renderPager();
      syncUrl();
    }catch(err){
      if(my !== loadSeq) return;
      showError('Не удалось загрузить список участников: ' + (err && err.message ? err.message : 'ошибка сети'));
    }finally{
      if(my === loadSeq) elRefresh.disabled = false;
    }
  }

  /* ─── Лётная книжка участника ───────────────────────────────────────── */

  function renderHero(){
    const st = detailViewState();
    const now = detailNowMs();
    const sum = pilotSummary(st, now);
    const fc = sum.forecast;
    const idx = sum.rankIndex;
    const next = sum.next;
    const delta = fc.windowXp - sum.windowXp;
    const deltaCls = delta > 0 ? 'up' : (delta < 0 ? 'down' : '');
    const deltaTxt = delta > 0 ? '+' + delta : String(delta);
    const nextText = next
      ? `до «${escapeHtml(next.title)}» ещё ${sum.toNext} XP`
      : 'максимальный ранг';
    /* dailyXp с сервера — только окно 30 дней; общий опыт берём из xpTotal. */
    const xpTotal = Number(detail.state && detail.state.xpTotal) || 0;
    elHero.innerHTML =
      '<div class="pil-rank-row">' +
        '<div class="pil-rank-badge" aria-hidden="true">🎖️</div>' +
        '<div class="pil-rank-main">' +
          '<div class="pil-rank-title">' + escapeHtml(sum.rank.title) + '</div>' +
          '<div class="pil-rank-sub">Ранг ' + (idx + 1) + ' из ' + PILOT_RANKS.length +
            ' · всего опыта: ' + xpTotal + ' XP · достижений: ' + sum.unlocked + ' / ' + sum.totalAchievements + '</div>' +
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
    if(!c || !c.getContext || !detail) return;
    const st = detailViewState();
    const dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
    const cssW = Math.max(300, c.clientWidth || 900);
    const cssH = Math.max(160, c.clientHeight || 220);
    c.width = Math.round(cssW * dpr);
    c.height = Math.round(cssH * dpr);
    const ctx = c.getContext('2d');
    if(!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    const today = (detail.state && detail.state.day) || pilotDayKey(detailNowMs());
    const days = pilotWindowDays(today, 30);
    const vals = days.map((d) => Math.max(0, Math.round(Number(st.dailyXp[d]) || 0)));
    const max = Math.max(10, ...vals);
    const padL = 34, padR = 10, padT = 14, padB = 26;
    const plotW = cssW - padL - padR;
    const plotH = cssH - padT - padB;
    ctx.font = '10px Segoe UI, system-ui, Arial, sans-serif';
    ctx.textBaseline = 'middle';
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
    ctx.fillStyle = '#8fa6bd';
    ctx.textAlign = 'left';
    ctx.fillText(days[0].slice(8) + '.' + days[0].slice(5, 7), padL, cssH - 10);
    ctx.textAlign = 'center';
    ctx.fillText(days[14].slice(8) + '.' + days[14].slice(5, 7), padL + plotW / 2, cssH - 10);
    ctx.textAlign = 'right';
    ctx.fillStyle = '#ffe066';
    ctx.fillText('сегодня', cssW - padR, cssH - 10);
    elChartMeta.textContent = 'Сумма за окно: ' + pilotWindowXp(st.dailyXp, today) +
      ' XP · максимум за день: ' + max + ' XP · жёлтый столбец — сегодня';
  }

  function renderStats(){
    const s = detailStats();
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

  function renderAchFilters(){
    const items = [{ id: 'all', title: 'Все' }].concat(ACH_CATEGORIES);
    elAchFilters.innerHTML = items.map((c) =>
      '<button type="button" class="pil-filter' + (achFilter === c.id ? ' active' : '') +
      '" aria-pressed="' + (achFilter === c.id ? 'true' : 'false') +
      '" data-cat="' + escapeHtml(c.id) + '">' + escapeHtml(c.title) + '</button>').join('');
    elAchFilters.querySelectorAll('button[data-cat]').forEach((btn) => {
      btn.addEventListener('click', () => {
        achFilter = btn.dataset.cat || 'all';
        renderAchFilters();
        renderAchievements();
      });
    });
  }

  function renderAchievements(){
    const st = detailViewState();
    const list = ACHIEVEMENTS.filter((a) => achFilter === 'all' || a.cat === achFilter);
    if(!list.length){
      elAch.innerHTML = '<div class="pil-empty">В этой категории пока нет достижений.</div>';
      return;
    }
    const order = { 'learn': 0, 'tracks': 1, 'skill': 2, 'explore': 3, 'online': 4, 'series': 5, 'secret': 6 };
    const sorted = list.slice().sort((a, b) => {
      const ua = st.achievements[a.id] ? 0 : 1;
      const ub = st.achievements[b.id] ? 0 : 1;
      if(achFilter === 'all' && order[a.cat] !== order[b.cat]) return order[a.cat] - order[b.cat];
      if(ua !== ub) return ua - ub;
      return 0;
    });
    elAch.innerHTML = sorted.map((a) => {
      const unlocked = st.achievements[a.id] || null;
      const hiddenNow = a.hidden && !unlocked;
      const prog = pilotAchievementProgress(a, st.stats);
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

  function renderDetail(){
    if(!detail) return;
    const p = detail.participant || {};
    const st = detail.state || {};
    detailUserId = Number(p.user_id) || detailUserId;
    elDetailName.textContent = p.name || ('Участник ' + detailUserId);
    const meta = [];
    if(p.class_name) meta.push('Класс: ' + p.class_name);
    if(detail.statsUpdatedAt) meta.push('статистика с устройства обновлена ' + fmtTime(detail.statsUpdatedAt));
    elDetailMeta.textContent = meta.join(' · ');

    if(detail.hasStats){
      setNote(elDetailNote, '');
    }else{
      setNote(elDetailNote, 'Статистика полётов (уроки, трассы, карты, серии) ещё не синхронизирована с устройства участника: ' +
        'ранг, опыт по дням и достижения уже известны серверу, а счётчики статистики появятся после ближайшей синхронизации профиля.');
    }
    elStatsMeta.textContent = detail.hasStats
      ? (detail.statsUpdatedAt ? 'обновлено ' + fmtTime(detail.statsUpdatedAt) : '')
      : 'нет данных с устройства';

    renderHero();
    drawChart();
    renderStats();
    renderAchFilters();
    renderAchievements();
    syncUrl();
  }

  function closeDetail(sync){
    viewSeq++;
    detailUserId = 0;
    detail = null;
    elDetail.hidden = true;
    elDetailNote.hidden = true;
    if(sync) syncUrl();
    if(sync && lastParticipants){
      /* Подсветка выбранной строки снимается без потери списка. */
      renderList(lastParticipants);
    }
  }

  async function openDetail(id, scroll){
    const uid = Number(id) || 0;
    if(!uid) return;
    viewSeq++;
    const my = viewSeq;
    detailUserId = uid;
    clearNotes();
    elDetail.hidden = false;
    if(lastParticipants) renderList(lastParticipants);
    try{
      const res = await fetch(API + '?id=' + encodeURIComponent(String(uid)), {
        credentials: 'include',
        headers: { 'Accept': 'application/json' },
      });
      let data = null;
      try{ data = await res.json(); }catch(_){}
      if(my !== viewSeq) return;
      if(res.status === 401){ showAuth(); return; }
      if(res.status === 403){
        showError('Лётные книжки доступны только администратору auth-web.');
        closeDetail(false);
        return;
      }
      if(res.status === 404){
        showError('Участник не найден (возможно, справочник обновился).');
        closeDetail(true);
        return;
      }
      if(!res.ok || !data || !data.state){
        throw new Error((data && data.error) || ('HTTP ' + res.status));
      }
      detail = data;
      achFilter = 'all';
      renderDetail();
      if(scroll && elDetail.scrollIntoView){
        try{ elDetail.scrollIntoView({ behavior: 'smooth', block: 'start' }); }catch(_){}
      }
    }catch(err){
      if(my !== viewSeq) return;
      showError('Не удалось загрузить лётную книжку: ' + (err && err.message ? err.message : 'ошибка сети'));
    }
  }

  elListForm.addEventListener('submit', (e) => {
    e.preventDefault();
    loadList(true);
  });
  elReset.addEventListener('click', () => {
    elClass.value = '';
    pendingClass = '';
    elQ.value = '';
    elSort.value = 'class';
    elPer.value = '25';
    loadList(true);
  });
  elRefresh.addEventListener('click', () => {
    loadList(false);
    if(detailUserId) openDetail(detailUserId, false);
  });
  elPer.addEventListener('change', () => loadList(true));
  elClass.addEventListener('change', () => { pendingClass = ''; });
  elBack.addEventListener('click', () => closeDetail(true));
  window.addEventListener('resize', () => { if(detail) drawChart(); });

  readUrl();
  loadList(false);
  if(pendingUser) openDetail(pendingUser, false);
})();
