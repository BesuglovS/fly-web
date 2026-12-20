'use strict';

import { trackName, TRACK_IDS } from './tracks.js';
import { DRONE_IDS, droneBuildLabel, droneBuildParts } from './drones.js';
import { escapeHtml, fmtSec, fmtDate, fmtTime } from './ui-format.js';
import { replayApiMode } from './replay-api.js';

(function(){
  const AUTH_BASE = 'https://auth.nayanovaacademy.ru';
  const elForm = document.getElementById('recFilters');
  const elKind = document.getElementById('fKind');
  const elTrack = document.getElementById('fTrack');
  const elMode = document.getElementById('fMode');
  const elModel = document.getElementById('fModel');
  const elClass = document.getElementById('fClass');
  const elFrom = document.getElementById('fFrom');
  const elTo = document.getElementById('fTo');
  const elQ = document.getElementById('fQ');
  const elPer = document.getElementById('fPer');
  const elRefresh = document.getElementById('recRefresh');
  const elReset = document.getElementById('recReset');
  const elError = document.getElementById('recError');
  const elStatus = document.getElementById('recStatus');
  const elAuth = document.getElementById('recAuth');
  const elLogin = document.getElementById('recLogin');
  const elSummary = document.getElementById('recSummary');
  const elBoard = document.getElementById('recBoard');

  let meId = 0;
  let loadSeq = 0;        // защита от ответов не по порядку
  /* UX-02: на https-сайте локального API релея нет — идём сразу в PHP, без
     пробного 404 на каждую загрузку. Локальный архив — только на http:/?lan. */
  let localApi = replayApiMode() === 'local' ? null : false;
  let pendingClass = '';  // класс из URL до того, как пришли фасеты

  const KIND_NAMES = { solo: 'одиночный', training: 'тренировка', rated: 'рейтинг' };

  function modeName(m){
    return m === 'acro' ? 'Акро' : 'Angle';
  }
  function showError(text){
    elError.hidden = false;
    elError.textContent = text;
  }
  function clearNotes(){
    elError.hidden = true;
    elError.textContent = '';
    elStatus.hidden = true;
    elStatus.textContent = '';
    elAuth.hidden = true;
  }
  function setAuthPrompt(){
    elAuth.hidden = false;
    const loginUrl = AUTH_BASE + '/index.php?page=login&redirect=' + encodeURIComponent(location.href);
    elLogin.href = loginUrl;
    elSummary.textContent = '';
    elBoard.innerHTML = '<div class="rec-empty">Войдите через ' +
      '<a href="' + escapeHtml(loginUrl) + '" rel="noopener">портал</a>, ' +
      'чтобы увидеть доску рекордов. После входа вы вернётесь на эту страницу.</div>';
  }

  async function fetchJson(url){
    const res = await fetch(url, { credentials:'include', headers:{ 'Accept':'application/json' } });
    const ctype = String(res.headers.get('content-type') || '');
    let data = null;
    if(ctype.indexOf('json') >= 0){
      try{ data = await res.json(); }catch(_){}
    }else{
      try{ await res.text(); }catch(_){}
    }
    if(res.status === 401){
      const err = new Error('auth');
      err.auth = true;
      throw err;
    }
    if(!res.ok || data == null){
      const err = new Error((data && data.error) || ('HTTP ' + res.status));
      err.status = res.status || 404;
      throw err;
    }
    return data;
  }

  /* На LAN-рееле есть локальный архив (/api/results/records), на сайте —
     PHP-эндпоинт (/api/results/records.php). Пробуем оба. */
  async function loadPair(name, query){
    const q = query ? ('?' + query) : '';
    /* На сайте локального API нет — первый 404 запоминаем и больше не
       тратим на него round-trip при каждом фильтре. */
    if(localApi !== false){
      try{
        const local = await fetchJson('/api/results/' + name + q);
        localApi = true;
        return { data: local, local: true };
      }catch(err){
        if(err.auth) throw err;
        if(err.status === 404 || err.status === 405) localApi = false;
        else throw err;   // 500 и пр. не маскируем вторым запросом
      }
    }
    const data = await fetchJson('/api/results/' + name + '.php' + q);
    return { data, local: false };
  }

  function fillClassSelect(values){
    const cur = elClass.value || pendingClass;
    elClass.innerHTML = '<option value="">Все классы</option>' +
      values.map((v) => '<option value="' + escapeHtml(v) + '">' + escapeHtml(v) + '</option>').join('') +
      '<option value="__none__">Без класса</option>';
    /* Класса из URL может не быть в фасетах (по нему нет результатов) —
       добавляем option, чтобы фильтр не терялся. */
    if(cur && cur !== '__none__' && values.indexOf(cur) < 0){
      const opt = document.createElement('option');
      opt.value = cur;
      opt.textContent = cur;
      elClass.appendChild(opt);
    }
    if(cur) elClass.value = cur;
  }
  function fillTrackSelect(values){
    const cur = elTrack.value;
    elTrack.innerHTML = '<option value="">Все трассы</option>' +
      values.map((v) => '<option value="' + escapeHtml(v) + '">' + escapeHtml(trackName(v)) + '</option>').join('');
    if(values.indexOf(cur) >= 0) elTrack.value = cur;
  }
  function fillModelSelect(values){
    const cur = elModel.value;
    const list = Array.isArray(values) && values.length ? values : DRONE_IDS;
    elModel.innerHTML = '<option value="">Все БПЛА</option>' +
      list.map((v) => '<option value="' + escapeHtml(v) + '">' + escapeHtml(droneBuildLabel({ model: v })) + '</option>').join('') +
      '<option value="__none__">Не указана</option>';
    if(cur === '__none__' || list.indexOf(cur) >= 0) elModel.value = cur;
  }
  function applyFacets(facets){
    if(!facets) return;
    fillTrackSelect(facets.tracks || TRACK_IDS);
    fillModelSelect(facets.models || DRONE_IDS);
    fillClassSelect(facets.classes || []);
    pendingClass = '';
  }

  function buildQuery(){
    const p = new URLSearchParams();
    if(elKind.value) p.set('kind', elKind.value);
    if(elTrack.value) p.set('track', elTrack.value);
    if(elMode.value) p.set('mode', elMode.value);
    if(elModel.value) p.set('model', elModel.value);
    if(elClass.value) p.set('class', elClass.value);
    else if(pendingClass) p.set('class', pendingClass);
    if(elFrom.value) p.set('from', elFrom.value);
    if(elTo.value) p.set('to', elTo.value);
    if(elQ.value.trim()) p.set('q', elQ.value.trim());
    p.set('per', elPer.value || '10');
    return p.toString();
  }

  /* Фильтры в URL: ссылку можно передать коллеге, а после входа через
     портал (redirect=location.href) они не теряются. */
  function readUrl(){
    const p = new URLSearchParams(location.search);
    fillTrackSelect(TRACK_IDS);
    fillModelSelect(DRONE_IDS);
    const set = (el, name) => { if(p.has(name)) el.value = p.get(name); };
    set(elKind, 'kind');
    set(elMode, 'mode');
    set(elModel, 'model');
    set(elFrom, 'from');
    set(elTo, 'to');
    set(elQ, 'q');
    set(elPer, 'per');
    const track = p.get('track') || '';
    if(track) elTrack.value = track;
    pendingClass = p.get('class') || '';
  }
  function syncUrl(){
    const qs = buildQuery();
    const next = location.pathname + (qs ? '?' + qs : '') + (location.hash || '');
    const cur = location.pathname + location.search + (location.hash || '');
    if(next !== cur){
      try{ history.replaceState(null, '', next); }catch(_){}
    }
  }

  function kindBadge(kind){
    const k = KIND_NAMES[kind] ? kind : 'training';
    return '<span class="rec-kind ' + k + '">' + escapeHtml(KIND_NAMES[k]) + '</span>';
  }

  function renderSummary(data){
    const summary = data.summary || {};
    const ranged = !!(elFrom.value || elTo.value);
    const parts = [
      'Рекордов: ' + Number(data.total || 0),
      'попыток: ' + Number(summary.runs || 0) + (ranged ? ' (solo — за всё время)' : ''),
      'одиночных: ' + Number(summary.solo || 0),
      'тренировочных: ' + Number(summary.training || 0),
      'рейтинговых: ' + Number(summary.rated || 0),
    ];
    /* fmtTime различает секунды и миллисекунды: релей отдаёт Date.now(),
       PHP — time(); раньше на релее выходил «13.06.57626». */
    elSummary.textContent = parts.join(' · ') +
      (data.updatedAt ? ' · обновлено ' + fmtTime(data.updatedAt, true) : '');
  }

  function renderBoard(groups){
    if(!Array.isArray(groups) || !groups.length){
      elBoard.innerHTML = '<div class="rec-empty">По выбранным фильтрам рекордов пока нет. ' +
        'Пролетите трассу на время или измените фильтры.</div>';
      return;
    }
    elBoard.innerHTML = groups.map((g) => {
      const rows = Array.isArray(g.rows) ? g.rows : [];
      const rowsHtml = rows.map((r) => {
        const isMe = meId && Number(r.user_id) === meId;
        const record = Number(r.rank) === 1;
        const build = droneBuildParts(r);
        const stars = Number(r.stars) > 0
          ? '<span class="rec-stars">' + '★'.repeat(Math.min(3, Number(r.stars))) + '</span>'
          : '';
        const replay = r.replayId
          ? '<a class="res-replay-link" href="/?replay=' + encodeURIComponent(String(r.replayId)) +
            '" title="Открыть 3D-повтор заезда">▶ Повтор</a>'
          : '<span class="rec-no-replay">—</span>';
        return '<tr class="' + (isMe ? 'me ' : '') + (record ? 'record' : '') + '">' +
          '<td class="rank">' + Number(r.rank || 0) + '</td>' +
          '<td class="time">' + fmtSec(r.time) + stars + '</td>' +
          '<td class="name">' + escapeHtml(r.name || ('Участник ' + Number(r.user_id || 0))) +
            (record ? '<span class="rec-rec">рекорд</span>' : '') + '</td>' +
          '<td class="build"><div class="rec-build-model">' + escapeHtml(build.model) + '</div>' +
            (build.details ? '<div class="rec-build-params">' + escapeHtml(build.details) + '</div>' : '') + '</td>' +
          '<td class="cls hide-sm">' + escapeHtml(r.class_name || '—') + '</td>' +
          '<td>' + kindBadge(r.kind) + '</td>' +
          '<td class="date hide-sm">' + escapeHtml(fmtDate(r.ts)) + '</td>' +
          '<td class="replay">' + replay + '</td>' +
        '</tr>';
      }).join('');
      const shown = rows.length < Number(g.total)
        ? ' · показано ' + rows.length + ' из ' + Number(g.total)
        : '';
      return '<section class="rec-group">' +
        '<div class="rec-group-head">' +
          '<div class="rec-group-title">' + escapeHtml(trackName(g.track)) +
            '<span class="rec-mode ' + (g.mode === 'acro' ? 'acro' : 'angle') + '">' +
              escapeHtml(modeName(g.mode)) + '</span></div>' +
          '<div class="rec-group-meta">Рекорд: <b>' + fmtSec(g.record) + '</b> · участников: ' +
            Number(g.total || 0) + shown + '</div>' +
        '</div>' +
        '<div class="res-table-wrap" tabindex="0" role="region" aria-label="Таблица рекордов">' +
        '<table class="rec-table">' +
          '<thead><tr><th>#</th><th>Время</th><th>Пилот</th>' +
            '<th>БПЛА и параметры</th><th class="hide-sm">Класс</th><th>Тип</th><th class="hide-sm">Дата</th>' +
            '<th>Повтор</th></tr></thead>' +
          '<tbody>' + rowsHtml + '</tbody>' +
        '</table></div>' +
      '</section>';
    }).join('');
  }

  async function load(){
    const my = ++loadSeq;
    clearNotes();
    elRefresh.disabled = true;
    try{
      const res = await loadPair('records', buildQuery());
      /* Пока ждали ответ, фильтры могли поменять — старый ответ не должен
         перерисовать доску и сбросить селекты. */
      if(my !== loadSeq) return;
      const data = res.data || {};
      meId = data.me && data.me.user_id ? Number(data.me.user_id) : 0;
      applyFacets(data.facets);
      renderSummary(data);
      renderBoard(data.groups || []);
      syncUrl();
      if(res.local){
        elStatus.hidden = false;
        elStatus.className = 'res-note res-status';
        elStatus.textContent = 'Локальный архив релея: здесь видны его одиночные полёты и соревнования. ' +
          'Рекорды сайта — на fly.nayanovaacademy.ru; соревнования синхронизируются на сайт.';
      }
    }catch(err){
      if(my !== loadSeq) return;
      if(err && err.auth){
        setAuthPrompt();
      }else{
        showError('Не удалось загрузить доску рекордов: ' +
          (err && err.message ? err.message : 'ошибка сети'));
        elBoard.innerHTML = '';
        elSummary.textContent = '';
      }
    }finally{
      if(my === loadSeq) elRefresh.disabled = false;
    }
  }

  elForm.addEventListener('submit', (e) => {
    e.preventDefault();
    load();
  });
  elReset.addEventListener('click', () => {
    elKind.value = '';
    elTrack.value = '';
    elMode.value = '';
    elModel.value = '';
    elClass.value = '';
    pendingClass = '';
    elFrom.value = '';
    elTo.value = '';
    elQ.value = '';
    elPer.value = '10';
    load();
  });
  elRefresh.addEventListener('click', load);
  elPer.addEventListener('change', load);
  /* Ручной выбор класса отменяет «ожидающий» класс из URL. */
  elClass.addEventListener('change', () => { pendingClass = ''; });

  readUrl();
  load();
})();
