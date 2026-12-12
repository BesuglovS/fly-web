'use strict';

(function(){
  const AUTH_BASE = 'https://auth.nayanovaacademy.ru';
  const elForm = document.getElementById('recFilters');
  const elKind = document.getElementById('fKind');
  const elTrack = document.getElementById('fTrack');
  const elMode = document.getElementById('fMode');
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

  const TRACK_NAMES = {
    utt1: 'Серпантин (UTT-1)', utt2: 'Цунами (UTT-2)', utt5: 'Спираль (UTT-5)',
    utt4: 'Высокое напряжение (UTT-4)', forest: 'Лесная дорога',
    city: 'Городская трасса', village: 'Деревенская дорога',
    quarry: 'Каменный карьер', port: 'Порт', alpine: 'Зимний перевал',
    metro: 'Метро-депо', skyport: 'Небесный порт', foundry: 'Кибер-завод',
    city17: 'Сити-17', ravenholm: 'Равенхольм',
  };
  const KIND_NAMES = { solo: 'одиночный', training: 'тренировка', rated: 'рейтинг' };

  function escapeHtml(s){
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }
  function trackName(t){
    return TRACK_NAMES[t] || (t ? String(t).toUpperCase() : '—');
  }
  function modeName(m){
    return m === 'acro' ? 'Акро' : 'Angle';
  }
  function fmtSec(t){
    const n = Number(t) || 0;
    return n.toFixed(2) + ' с';
  }
  function fmtDate(ts){
    const n = Number(ts) || 0;
    if(!n) return '';
    const d = new Date(n > 1e12 ? n : n * 1000);
    try{
      return d.toLocaleDateString('ru-RU', { day:'2-digit', month:'2-digit', year:'2-digit' });
    }catch(_){
      return d.toISOString().slice(0, 10);
    }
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
    elLogin.href = AUTH_BASE + '/index.php?page=login&redirect=' + encodeURIComponent(location.href);
    elSummary.textContent = '';
    elBoard.innerHTML = '<div class="rec-empty">Войдите через портал, чтобы увидеть доску рекордов.</div>';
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
    try{
      const local = await fetchJson('/api/results/' + name + q);
      return { data: local, local: true };
    }catch(err){
      if(err.auth) throw err;
      if(err.status && err.status !== 404 && err.status !== 405){
        /* Локального API нет — пробуем сервер сайта. */
      }
    }
    const data = await fetchJson('/api/results/' + name + '.php' + q);
    return { data, local: false };
  }

  function fillClassSelect(values){
    const cur = elClass.value;
    elClass.innerHTML = '<option value="">Все классы</option>' +
      values.map((v) => '<option value="' + escapeHtml(v) + '">' + escapeHtml(v) + '</option>').join('') +
      '<option value="__none__">Без класса</option>';
    if(values.indexOf(cur) >= 0 || cur === '__none__') elClass.value = cur;
  }
  function fillTrackSelect(values){
    const cur = elTrack.value;
    elTrack.innerHTML = '<option value="">Все трассы</option>' +
      values.map((v) => '<option value="' + escapeHtml(v) + '">' + escapeHtml(trackName(v)) + '</option>').join('');
    if(values.indexOf(cur) >= 0) elTrack.value = cur;
  }
  function applyFacets(facets){
    if(!facets) return;
    fillTrackSelect(facets.tracks || []);
    fillClassSelect(facets.classes || []);
  }

  function buildQuery(){
    const p = new URLSearchParams();
    if(elKind.value) p.set('kind', elKind.value);
    if(elTrack.value) p.set('track', elTrack.value);
    if(elMode.value) p.set('mode', elMode.value);
    if(elClass.value) p.set('class', elClass.value);
    if(elFrom.value) p.set('from', elFrom.value);
    if(elTo.value) p.set('to', elTo.value);
    if(elQ.value.trim()) p.set('q', elQ.value.trim());
    p.set('per', elPer.value || '10');
    return p.toString();
  }

  function kindBadge(kind){
    const k = KIND_NAMES[kind] ? kind : 'training';
    return '<span class="rec-kind ' + k + '">' + escapeHtml(KIND_NAMES[k]) + '</span>';
  }

  function renderSummary(data){
    const summary = data.summary || {};
    const parts = [
      'Рекордов: ' + Number(data.total || 0),
      'засчитанных результатов: ' + Number(summary.runs || 0),
      'одиночных: ' + Number(summary.solo || 0),
      'тренировочных: ' + Number(summary.training || 0),
      'рейтинговых: ' + Number(summary.rated || 0),
    ];
    elSummary.textContent = parts.join(' · ') +
      (data.updatedAt ? ' · обновлено ' + new Date(Number(data.updatedAt) * 1000).toLocaleString('ru-RU') : '');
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
        const stars = Number(r.stars) > 0
          ? '<span class="rec-stars">' + '★'.repeat(Math.min(3, Number(r.stars))) + '</span>'
          : '';
        return '<tr class="' + (isMe ? 'me ' : '') + (record ? 'record' : '') + '">' +
          '<td class="rank">' + Number(r.rank || 0) + '</td>' +
          '<td class="time">' + fmtSec(r.time) + stars + '</td>' +
          '<td class="name">' + escapeHtml(r.name || ('Участник ' + Number(r.user_id || 0))) +
            (record ? '<span class="rec-rec">рекорд</span>' : '') + '</td>' +
          '<td class="cls hide-sm">' + escapeHtml(r.class_name || '—') + '</td>' +
          '<td>' + kindBadge(r.kind) + '</td>' +
          '<td class="date hide-sm">' + escapeHtml(fmtDate(r.ts)) + '</td>' +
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
        '<div class="res-table-wrap"><table class="rec-table">' +
          '<thead><tr><th>#</th><th>Время</th><th>Пилот</th>' +
            '<th class="hide-sm">Класс</th><th>Тип</th><th class="hide-sm">Дата</th></tr></thead>' +
          '<tbody>' + rowsHtml + '</tbody>' +
        '</table></div>' +
      '</section>';
    }).join('');
  }

  async function load(){
    clearNotes();
    elRefresh.disabled = true;
    try{
      const res = await loadPair('records', buildQuery());
      const data = res.data || {};
      meId = data.me && data.me.user_id ? Number(data.me.user_id) : 0;
      applyFacets(data.facets);
      renderSummary(data);
      renderBoard(data.groups || []);
      if(res.local){
        elStatus.hidden = false;
        elStatus.className = 'res-note res-status';
        elStatus.textContent = 'Локальный архив релея: здесь видны его одиночные полёты и соревнования. ' +
          'Рекорды сайта — на fly.nayanovaacademy.ru; соревнования синхронизируются на сайт.';
      }
    }catch(err){
      if(err && err.auth){
        setAuthPrompt();
      }else{
        showError('Не удалось загрузить доску рекордов: ' +
          (err && err.message ? err.message : 'ошибка сети'));
        elBoard.innerHTML = '';
        elSummary.textContent = '';
      }
    }finally{
      elRefresh.disabled = false;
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
    elClass.value = '';
    elFrom.value = '';
    elTo.value = '';
    elQ.value = '';
    elPer.value = '10';
    load();
  });
  elRefresh.addEventListener('click', load);
  elPer.addEventListener('change', load);

  load();
})();
