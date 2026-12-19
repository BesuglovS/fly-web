'use strict';

import { trackName } from './tracks.js';
import { droneBuildLabel } from './drones.js';
import { escapeHtml, fmtTime, fmtResult } from './ui-format.js';

const MAP_NAMES = {
  meadow: 'Луг',
  city: 'Город',
  canyon: 'Каньон',
  forest: 'Лесная дорога',
};
const KIND_NAMES = {
  comp: 'Соревнование',
  pair: 'Парная гонка 1×1',
  director: 'Гонка с наблюдателем',
  room: 'Сетевая игра',
};

const elRefresh = document.getElementById('repRefresh');
const elError = document.getElementById('repError');
const elStatus = document.getElementById('repStatus');
const elList = document.getElementById('repList');

let loadSeq = 0;

function showError(text) {
  elError.hidden = false;
  elError.textContent = text;
}
function clearNotes() {
  elError.hidden = true;
  elError.textContent = '';
  elStatus.hidden = true;
  elStatus.textContent = '';
}
function fmtDuration(ms) {
  const sec = Math.max(0, Math.round((Number(ms) || 0) / 100) / 10);
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return m > 0
    ? m + ':' + (s < 10 ? '0' : '') + s.toFixed(1)
    : s.toFixed(1) + ' с';
}
function fmtSize(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1).replace('.', ',') + ' МБ';
  return Math.max(1, Math.round(n / 1024)) + ' КБ';
}
function modeName(m) {
  return m === 'acro' ? 'Акро' : 'Angle';
}
function placeTitle(r) {
  if (!r) return '—';
  if (r.track) return trackName(r.track);
  if (r.map) return MAP_NAMES[r.map] || r.map;
  return 'Свободный полёт';
}
function resultRowsHtml(rec) {
  const results = Array.isArray(rec.results) ? rec.results.slice() : [];
  if (results.length) {
    results.sort((a, b) => (Number(a.place) || 99) - (Number(b.place) || 99));
    return '<div class="rep-rows">' + results.map((r) =>
      '<div class="rep-row' + (r.failed && !r.done ? ' fail' : '') + '">' +
        '<b>' + (Number(r.place) || '—') + '</b>' +
        '<span>' + escapeHtml(r.name || 'Участник') + '</span>' +
        '<em>' + escapeHtml(r.dns ? 'не явился' : fmtResult(r)) + '</em>' +
      '</div>').join('') + '</div>';
  }
  const pilots = Array.isArray(rec.pilots) ? rec.pilots : [];
  if (!pilots.length) return '';
  return '<div class="rep-rows">' + pilots.map((p, i) =>
    '<div class="rep-row">' +
      '<b>' + (i + 1) + '</b>' +
      '<span>' + escapeHtml(p.name || 'Пилот') +
        (p.station ? ' <small>· ' + escapeHtml(p.station) + '</small>' : '') + '</span>' +
      '<em>' + (Number(p.sampleCount) ? 'записан' : '—') + '</em>' +
    '</div>').join('') + '</div>';
}
function renderList(recordings) {
  if (!recordings.length) {
    elList.innerHTML = '<div class="rep-empty">Записей пока нет. Запустите сетевую гонку на релее — ' +
      'после старта запись начнётся автоматически, а после финиша появится здесь.</div>';
    return;
  }
  elList.innerHTML = recordings.map((rec) => {
    const kind = KIND_NAMES[rec.kind] || KIND_NAMES.room;
    const kindCls = KIND_NAMES[rec.kind] ? rec.kind : 'room';
    const title = rec.heatLabel && rec.kind === 'comp'
      ? (rec.title + ' · ' + rec.heatLabel)
      : (rec.title || kind);
    const meta = [];
    if (rec.className && rec.kind === 'comp') meta.push('класс <b>' + escapeHtml(rec.className) + '</b>');
    meta.push('трасса <b>' + escapeHtml(placeTitle(rec)) + '</b>');
    meta.push('режим <b>' + escapeHtml(modeName(rec.mode)) + '</b>');
    meta.push('длительность <b>' + escapeHtml(fmtDuration(rec.durationMs)) + '</b>');
    const build = droneBuildLabel(rec);
    if (build && build !== '—') meta.push('БПЛА <b>' + escapeHtml(build) + '</b>');
    const when = fmtTime(rec.startedAt);
    return '<article class="rep-card">' +
      '<div class="rep-main">' +
        '<div class="rep-head">' +
          '<span class="rep-kind ' + kindCls + '">' + escapeHtml(kind) + '</span>' +
          '<h2 class="rep-title">' + escapeHtml(title) + '</h2>' +
          (rec.interrupted ? '<span class="rep-badge">прерван</span>' : '') +
        '</div>' +
        '<div class="rep-meta">' + when + ' · ' + meta.join(' · ') + '</div>' +
        resultRowsHtml(rec) +
      '</div>' +
      '<div class="rep-side">' +
        '<a class="rep-open" href="/?replay=' + encodeURIComponent(rec.id) + '">▶ Смотреть повтор</a>' +
        '<span class="rep-size">' + escapeHtml(fmtSize(rec.sizeBytes)) + '</span>' +
      '</div>' +
    '</article>';
  }).join('');
}

async function load() {
  const seq = ++loadSeq;
  clearNotes();
  elRefresh.disabled = true;
  try {
    const res = await fetch('/api/replays?limit=200', { headers: { 'Accept': 'application/json' } });
    let data = null;
    try { data = await res.json(); } catch (_) {}
    if (!res.ok || !data) {
      if (res.status === 404) {
        throw new Error('Повторы доступны на локальном LAN-рееле: откройте эту страницу по адресу релея.');
      }
      throw new Error((data && data.error) || ('HTTP ' + res.status));
    }
    if (seq !== loadSeq) return;
    const recordings = Array.isArray(data.recordings) ? data.recordings : [];
    renderList(recordings);
    elStatus.hidden = false;
    elStatus.textContent = 'Записей: ' + recordings.length +
      (recordings.length ? ' · хранятся локально на релее' : '');
  } catch (err) {
    if (seq !== loadSeq) return;
    elList.innerHTML = '';
    showError('Не удалось загрузить повторы: ' + (err && err.message ? err.message : 'ошибка сети'));
  } finally {
    if (seq === loadSeq) elRefresh.disabled = false;
  }
}

elRefresh.addEventListener('click', load);
load();
