'use strict';

import { trackName, TRACK_IDS } from './tracks.js';
import { DRONE_IDS, droneBuildLabel } from './drones.js';
import { escapeHtml, fmtTime, fmtResult, fmtDelta } from './ui-format.js';

(function(){
  const AUTH_BASE = 'https://auth.nayanovaacademy.ru';
  const elForm = document.getElementById('histFilters');
  const elClass = document.getElementById('fClass');
  const elTrack = document.getElementById('fTrack');
  const elModel = document.getElementById('fModel');
  const elRated = document.getElementById('fRated');
  const elSource = document.getElementById('fSource');
  const elFrom = document.getElementById('fFrom');
  const elTo = document.getElementById('fTo');
  const elQ = document.getElementById('fQ');
  const elPer = document.getElementById('fPer');
  const elRefresh = document.getElementById('histRefresh');
  const elReset = document.getElementById('histReset');
  const elAuth = document.getElementById('histAuth');
  const elLogin = document.getElementById('histLogin');
  const elError = document.getElementById('histError');
  const elSummary = document.getElementById('histSummary');
  const elList = document.getElementById('histList');
  const elPager = document.getElementById('histPager');

  let page = 1;
  let pages = 1;
  let loadSeq = 0;   // ответы не по порядку не должны перерисовывать список
  let pendingClass = '';  // класс из URL до прихода фасетов

  function sourceName(s){
    return s === 'comp' ? 'соревнование' : (s === 'net' ? 'сетевая' : (s || '—'));
  }

  function showAuth(){
    elAuth.hidden = false;
    elLogin.href = AUTH_BASE + '/index.php?page=login&redirect=' + encodeURIComponent(location.href);
    elList.innerHTML = '<div class="adm-empty">Войдите как администратор, чтобы открыть полную историю.</div>';
    elSummary.textContent = '';
    elPager.innerHTML = '';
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

  function fillSelect(el, values, allLabel, labelFn){
    const cur = el.value || (el === elClass ? pendingClass : '');
    const label = (v) => (labelFn ? labelFn(v) : v);
    el.innerHTML = '<option value="">' + allLabel + '</option>' +
      values.map((v) => '<option value="' + escapeHtml(v) + '">' + escapeHtml(label(v)) + '</option>').join('');
    /* Класса из URL может не быть в фасетах — добавляем option. */
    if(cur && values.indexOf(cur) < 0){
      const opt = document.createElement('option');
      opt.value = cur;
      opt.textContent = cur === '__none__' ? 'Без класса' : cur;
      el.appendChild(opt);
    }
    if(cur) el.value = cur;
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
    fillSelect(elClass, facets.classes || [], 'Все классы');
    /* В списке — человеческие названия трасс, а не сырые utt1/city17. */
    fillSelect(elTrack, facets.tracks || [], 'Все трассы', trackName);
    fillModelSelect(facets.models || DRONE_IDS);
    pendingClass = '';
  }

  function buildQuery(){
    const p = new URLSearchParams();
    if(elClass.value) p.set('class', elClass.value);
    else if(pendingClass) p.set('class', pendingClass);
    if(elTrack.value) p.set('track', elTrack.value);
    if(elModel.value) p.set('model', elModel.value);
    if(elRated.value !== '') p.set('rated', elRated.value);
    if(elSource.value) p.set('source', elSource.value);
    if(elFrom.value) p.set('from', elFrom.value);
    if(elTo.value) p.set('to', elTo.value);
    if(elQ.value.trim()) p.set('q', elQ.value.trim());
    p.set('per', elPer.value || '25');
    p.set('page', String(page));
    return p;
  }

  /* Фильтры и страница в URL: ссылку на выборку можно передать коллеге. */
  function readUrl(){
    const p = new URLSearchParams(location.search);
    fillSelect(elTrack, TRACK_IDS, 'Все трассы', trackName);
    fillModelSelect(DRONE_IDS);
    const set = (el, name) => { if(p.has(name)) el.value = p.get(name); };
    set(elRated, 'rated');
    set(elModel, 'model');
    set(elSource, 'source');
    set(elFrom, 'from');
    set(elTo, 'to');
    set(elQ, 'q');
    set(elPer, 'per');
    const track = p.get('track') || '';
    if(track) elTrack.value = track;
    pendingClass = p.get('class') || '';
    const pg = Number(p.get('page'));
    if(Number.isFinite(pg) && pg > 0) page = Math.trunc(pg);
  }
  function syncUrl(){
    const qs = buildQuery().toString();
    const next = location.pathname + (qs ? '?' + qs : '') + (location.hash || '');
    const cur = location.pathname + location.search + (location.hash || '');
    if(next !== cur){
      try{ history.replaceState(null, '', next); }catch(_){}
    }
  }

  function renderEvents(events){
    if(!Array.isArray(events) || !events.length){
      elList.innerHTML = '<div class="adm-empty">По выбранным фильтрам заездов нет.</div>';
      return;
    }
    elList.innerHTML = events.map((e) => {
      const rows = Array.isArray(e.rows) ? e.rows : [];
      const badges = [
        '<span class="adm-badge ' + (e.rated ? 'gold' : '') + '">' + (e.rated ? 'рейтинговая' : 'тренировка') + '</span>',
        '<span class="adm-badge">' + escapeHtml(sourceName(e.source)) + '</span>',
        droneBuildLabel(e) !== '—' ? '<span class="adm-badge">БПЛА: ' + escapeHtml(droneBuildLabel(e)) + '</span>' : '',
        e.track ? '<span class="adm-badge green">' + escapeHtml(trackName(e.track)) + '</span>' : '',
        e.class_name ? '<span class="adm-badge">' + escapeHtml(e.class_name) + '</span>' : '',
      ].join('');
      const rowsHtml = rows.map((r) => {
        const d = Number(r.rating_delta) || 0;
        const dCls = d > 0 ? ' plus' : (d < 0 ? ' minus' : '');
        return '<tr>' +
          '<td class="place">' + Number(r.place || 0) + '</td>' +
          '<td class="name">' + escapeHtml(r.name || ('Участник ' + Number(r.user_id || 0))) +
            (r.class_name ? ' <span class="res-pill">' + escapeHtml(r.class_name) + '</span>' : '') +
            (droneBuildLabel(r) !== '—' ? ' <span class="res-pill">' + escapeHtml(droneBuildLabel(r)) + '</span>' : '') + '</td>' +
          '<td class="' + (r.failed ? 'fail' : '') + '">' + fmtResult(r) + '</td>' +
          '<td class="num">' + (r.points ? Number(r.points) : '—') + '</td>' +
          '<td class="num hide-sm">' + (r.rating_before ? Math.round(Number(r.rating_before)) : '—') + '</td>' +
          '<td class="num">' + (r.rating_after ? Math.round(Number(r.rating_after)) : '—') + '</td>' +
          '<td class="delta num' + dCls + '">' + fmtDelta(r.rating_delta) + '</td>' +
        '</tr>';
      }).join('');
      return '<article class="adm-event">' +
        '<div class="adm-event-head">' +
          '<div><div class="adm-event-title">' + escapeHtml(e.title || 'Заезд') +
            (e.label ? ' · ' + escapeHtml(e.label) : '') + '</div>' +
            '<div class="adm-badges">' + badges + '</div></div>' +
          '<div class="adm-event-meta">' +
            (e.replayId
              ? '<a class="res-replay-link" href="/?replay=' + encodeURIComponent(String(e.replayId)) +
                '" title="Открыть 3D-повтор заезда">▶ Смотреть повтор</a> '
              : '') +
            escapeHtml(fmtTime(e.finished_at)) +
          '</div>' +
        '</div>' +
        '<div class="res-table-wrap" tabindex="0" role="region" aria-label="Таблица истории заездов">' +
        '<table class="adm-table">' +
          '<thead><tr><th>#</th><th>Участник</th><th>Результат</th><th>Очки</th>' +
            '<th class="hide-sm">Было</th><th>Стало</th><th>Δ</th></tr></thead>' +
          '<tbody>' + rowsHtml + '</tbody>' +
        '</table></div>' +
      '</article>';
    }).join('');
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
    for(let p = start; p <= end; p++){
      add(p, String(p), p === page ? 'cur' : '');
    }
    if(end < pages - 1) buttons.push('<span class="res-muted">…</span>');
    if(end < pages) add(pages, String(pages));
    add(Math.min(pages, page + 1), '→', '', page >= pages);
    elPager.innerHTML = buttons.join('');
    elPager.querySelectorAll('button[data-page]').forEach((b) => {
      b.addEventListener('click', () => {
        page = Math.max(1, Math.min(pages, Number(b.dataset.page) || 1));
        load(false);
      });
    });
  }

  async function load(resetPage){
    const my = ++loadSeq;
    clearNotes();
    if(resetPage) page = 1;
    elRefresh.disabled = true;
    try{
      const res = await fetch('/api/results/admin_history.php?' + buildQuery().toString(), {
        credentials: 'include',
        headers: { 'Accept': 'application/json' },
      });
      let data = null;
      try { data = await res.json(); } catch (_) {}
      if(my !== loadSeq) return;
      if(res.status === 401){ showAuth(); return; }
      if(res.status === 403){
        showError('Полная история доступна только администратору. Войдите под администраторской учётной записью.');
        elList.innerHTML = '';
        elSummary.textContent = '';
        elPager.innerHTML = '';
        return;
      }
      if(!res.ok){
        throw new Error((data && data.error) || ('HTTP ' + res.status));
      }
      applyFacets(data.facets);
      pages = Math.max(1, Number(data.pages) || 1);
      page = Math.max(1, Math.min(pages, Number(data.page) || 1));
      elSummary.textContent = 'Найдено заездов: ' + (Number(data.total) || 0) +
        ' · страница ' + page + ' из ' + pages +
        (data.updatedAt ? ' · ' + fmtTime(data.updatedAt) : '');
      renderEvents(data.events || []);
      renderPager();
      syncUrl();
    }catch(err){
      if(my !== loadSeq) return;
      showError('Не удалось загрузить историю: ' + (err && err.message ? err.message : 'ошибка сети'));
    }finally{
      if(my === loadSeq) elRefresh.disabled = false;
    }
  }

  elForm.addEventListener('submit', (e) => {
    e.preventDefault();
    load(true);
  });
  elReset.addEventListener('click', () => {
    elClass.value = '';
    pendingClass = '';
    elTrack.value = '';
    elModel.value = '';
    elRated.value = '';
    elSource.value = '';
    elFrom.value = '';
    elTo.value = '';
    elQ.value = '';
    elPer.value = '25';
    load(true);
  });
  elRefresh.addEventListener('click', () => load(false));
  elPer.addEventListener('change', () => load(true));
  elClass.addEventListener('change', () => { pendingClass = ''; });

  readUrl();
  load(false);
})();
