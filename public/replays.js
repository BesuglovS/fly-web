'use strict';

import { trackName } from './tracks.js';
import { droneBuildLabel } from './drones.js';
import { escapeHtml, fmtTime, fmtResult } from './ui-format.js';
import {
  replayApiMode, replayListUrl, replayDownloadUrl, replayDownloadZipUrl, replayDeleteUrl,
} from './replay-api.js';

const AUTH_BASE = 'https://auth.nayanovaacademy.ru';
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
const SYNC_BADGES = {
  uploaded: ['на сайте', 'ok'],
  pending: ['ожидает отправки', 'wait'],
  quota_full: ['не отправлено: нет места на сайте', 'err'],
  error: ['ошибка отправки', 'err'],
};

const MODE = replayApiMode();
const IS_LOCAL = MODE === 'local';
const elRefresh = document.getElementById('repRefresh');
const elError = document.getElementById('repError');
const elStatus = document.getElementById('repStatus');
const elAuth = document.getElementById('repAuth');
const elLogin = document.getElementById('repLogin');
const elUsage = document.getElementById('repUsage');
const elBulk = document.getElementById('repBulk');
const elBulkCount = document.getElementById('repBulkCount');
const elDownloadZip = document.getElementById('repDownloadZip');
const elDeleteSel = document.getElementById('repDeleteSel');
const elList = document.getElementById('repList');

let loadSeq = 0;
let canManage = false;

function loginUrl() {
  return AUTH_BASE + '/index.php?page=login&redirect=' + encodeURIComponent(location.href);
}
function showError(text) {
  elError.hidden = false;
  elError.textContent = text;
}
function showAuth() {
  elAuth.hidden = false;
  elLogin.href = loginUrl();
  elList.innerHTML = '<div class="rep-empty">Войдите через ' +
    '<a href="' + escapeHtml(loginUrl()) + '" rel="noopener">портал</a>, ' +
    'чтобы увидеть повторы, загруженные на сайт.</div>';
  elUsage.hidden = true;
  elBulk.hidden = true;
  elStatus.hidden = true;
}
function clearNotes() {
  elError.hidden = true;
  elError.textContent = '';
  elStatus.hidden = true;
  elStatus.textContent = '';
  elAuth.hidden = true;
  elUsage.hidden = true;
  elUsage.className = 'rep-usage';
  elBulk.hidden = true;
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
  if (n >= 1024) return Math.max(1, Math.round(n / 1024)) + ' КБ';
  return n + ' Б';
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

function renderUsage(site, recordings) {
  if (!site) { elUsage.hidden = true; return; }
  let cls = 'rep-usage';
  let html = '';
  if (!site.configured) {
    html = '<div class="rep-usage-head"><b>Синхронизация с сайтом не настроена</b></div>' +
      '<div class="rep-usage-note">Записи сохраняются только на этом локальном релее. ' +
      'Чтобы отправлять их на сайт, укажите FLY_SYNC_TOKEN и FLY_SYNC_URL (или файл data/sync-token).</div>';
  } else if (!site.online) {
    cls += ' error';
    html = '<div class="rep-usage-head"><b>Сайт недоступен</b>' +
      '<span>' + (site.lastCheckAt ? 'проверено ' + fmtTime(site.lastCheckAt) : 'проверка…') + '</span></div>' +
      '<div class="rep-usage-note">Новые записи останутся на локальном релее и отправятся на сайт позже' +
      (site.error ? ' (' + escapeHtml(site.error) + ')' : '') + '.</div>';
  } else {
    const limit = Math.max(0, Number(site.limitBytes) || 0);
    const used = Math.max(0, Number(site.usedBytes) || 0);
    const free = Math.max(0, Number(site.freeBytes) || Math.max(0, limit - used));
    const pct = limit > 0 ? Math.min(100, Math.round(used / limit * 100)) : 0;
    let note = '';
    if (site.full) {
      cls += ' full';
      note = 'Место на сайте закончилось (' + escapeHtml(fmtSize(limit)) + '). Новые заезды ' +
        'записываются только на локальном релее и не попадут на сайт, пока старые записи не скачают и не удалят.';
    } else if (site.near) {
      cls += ' warn';
      note = 'На сайте осталось мало места для повторов (' + escapeHtml(fmtSize(free)) + '). ' +
        'Скачайте и удалите старые записи, чтобы новые заезды продолжали попадать на сайт.';
    } else {
      note = 'Свободно на сайте для новых повторов: ' + escapeHtml(fmtSize(free)) + '.';
    }
    if (!IS_LOCAL && site.near && !canManage) {
      note += ' Освободить место может администратор.';
    }
    html = '<div class="rep-usage-head"><b>На сайте: ' + escapeHtml(fmtSize(used)) + ' из ' +
      escapeHtml(fmtSize(limit)) + ' (' + pct + '%)</b><span>записей: ' + recordings.length + '</span></div>' +
      '<progress class="rep-progress" max="' + limit + '" value="' + used + '"></progress>' +
      '<div class="rep-usage-note">' + note + '</div>';
  }
  elUsage.className = cls;
  elUsage.innerHTML = html;
  elUsage.hidden = false;
}

function renderList(recordings, data) {
  const site = data.site || (IS_LOCAL ? null : {
    configured: true,
    online: true,
    limitBytes: Number(data.limitBytes) || 0,
    usedBytes: Number(data.usedBytes) || 0,
    freeBytes: Number(data.freeBytes) || 0,
    near: !!data.near,
    full: !!data.full,
  });
  renderUsage(site, recordings);
  canManage = IS_LOCAL ? false : !!data.canManage;
  if (!recordings.length) {
    elList.innerHTML = '<div class="rep-empty">' +
      (IS_LOCAL
        ? 'Записей пока нет. Запустите сетевую гонку на релее — после старта запись начнётся автоматически, а после финиша появится здесь.'
        : 'На сайте пока нет загруженных повторов. Они появятся здесь после синхронизации с локального релея.') +
      '</div>';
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
    if (!IS_LOCAL && rec.uploadedAt) meta.push('на сайте <b>' + escapeHtml(fmtTime(rec.uploadedAt)) + '</b>');
    const when = fmtTime(rec.startedAt);
    let syncBadge = '';
    if (IS_LOCAL && site && site.configured) {
      const badge = SYNC_BADGES[rec.siteState] || SYNC_BADGES.pending;
      syncBadge = '<span class="rep-sync ' + badge[1] + '" title="' +
        escapeHtml(rec.siteError || '') + '">' + escapeHtml(badge[0]) + '</span>';
    }
    const checkHtml = canManage
      ? '<label class="rep-check-row"><input type="checkbox" class="rep-check" value="' +
          escapeHtml(rec.id) + '"> выбрать</label>'
      : '';
    const dlHtml = !IS_LOCAL
      ? '<a class="rep-dl" href="' + escapeHtml(replayDownloadUrl(rec.id)) + '">⬇ Скачать</a>'
      : '';
    return '<article class="rep-card" data-id="' + escapeHtml(rec.id) + '">' +
      '<div class="rep-main">' +
        checkHtml +
        '<div class="rep-head">' +
          '<span class="rep-kind ' + kindCls + '">' + escapeHtml(kind) + '</span>' +
          '<h2 class="rep-title">' + escapeHtml(title) + '</h2>' +
          (rec.interrupted ? '<span class="rep-badge">прерван</span>' : '') +
          syncBadge +
        '</div>' +
        '<div class="rep-meta">' + when + ' · ' + meta.join(' · ') + '</div>' +
        resultRowsHtml(rec) +
      '</div>' +
      '<div class="rep-side">' +
        '<a class="rep-open" href="/?replay=' + encodeURIComponent(rec.id) + '">▶ Смотреть повтор</a>' +
        dlHtml +
        '<span class="rep-size">' + escapeHtml(fmtSize(rec.sizeBytes)) + '</span>' +
      '</div>' +
    '</article>';
  }).join('');
  updateBulk();
}

function selectedIds() {
  return Array.from(elList.querySelectorAll('.rep-check:checked')).map((el) => el.value);
}
function updateBulk() {
  if (!canManage) {
    elBulk.hidden = true;
    return;
  }
  const ids = selectedIds();
  elBulk.hidden = false;
  elBulkCount.textContent = 'Выбрано: ' + ids.length;
  elDownloadZip.disabled = ids.length === 0;
  elDeleteSel.disabled = ids.length === 0;
}

async function fetchJson(url, opts) {
  const res = await fetch(url, Object.assign({
    credentials: 'include',
    headers: { 'Accept': 'application/json' },
  }, opts || {}));
  let data = null;
  try { data = await res.json(); } catch (_) {}
  if (res.status === 401) {
    const err = new Error('auth');
    err.auth = true;
    throw err;
  }
  if (!res.ok || data == null) {
    const err = new Error((data && data.error) || ('HTTP ' + res.status));
    err.status = res.status || 404;
    throw err;
  }
  return data;
}

async function load() {
  const seq = ++loadSeq;
  clearNotes();
  elRefresh.disabled = true;
  try {
    const data = await fetchJson(replayListUrl(MODE, 'limit=200'));
    if (seq !== loadSeq) return;
    const recordings = Array.isArray(data.recordings) ? data.recordings : [];
    renderList(recordings, data);
    const pending = IS_LOCAL && Array.isArray(data.site) && data.site.configured
      ? recordings.filter((r) => r.siteState !== 'uploaded').length
      : 0;
    elStatus.hidden = false;
    elStatus.textContent = 'Записей: ' + recordings.length +
      (IS_LOCAL
        ? (data.site && data.site.configured
            ? ' · ожидает отправки на сайт: ' + pending
            : ' · локальный релей')
        : ' · загружено на сайт') +
      (data.updatedAt ? ' · обновлено ' + fmtTime(data.updatedAt) : '');
  } catch (err) {
    if (seq !== loadSeq) return;
    if (err && err.auth) {
      showAuth();
      return;
    }
    elList.innerHTML = '';
    elUsage.hidden = true;
    elBulk.hidden = true;
    if (err && err.status === 404) {
      showError('Сервис повторов не найден. На локальном LAN-рееле откройте эту страницу по адресу релея; на сайте проверьте, что сервер обновлён.');
    } else {
      showError('Не удалось загрузить повторы: ' + (err && err.message ? err.message : 'ошибка сети'));
    }
  } finally {
    if (seq === loadSeq) elRefresh.disabled = false;
  }
}

async function deleteSelected() {
  const ids = selectedIds();
  if (!ids.length) return;
  if (!confirm('Удалить выбранные записи (' + ids.length + ') с сайта? Сначала убедитесь, что скачали их — восстановить записи с сайта будет нельзя.')) return;
  elDeleteSel.disabled = true;
  try {
    const data = await fetchJson(replayDeleteUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ ids }),
    });
    await load();
    elStatus.hidden = false;
    elStatus.textContent = 'Удалено записей: ' + Number(data.removedCount || 0) +
      ', освобождено ' + fmtSize(data.removedBytes || 0);
  } catch (err) {
    if (err && err.auth) { showAuth(); return; }
    showError('Не удалось удалить записи: ' + (err && err.message ? err.message : 'ошибка сети'));
    updateBulk();
  }
}

elRefresh.addEventListener('click', load);
elList.addEventListener('change', (e) => {
  if (e.target && e.target.classList.contains('rep-check')) updateBulk();
});
elDownloadZip.addEventListener('click', () => {
  const ids = selectedIds();
  if (!ids.length) return;
  const a = document.createElement('a');
  a.href = replayDownloadZipUrl(ids);
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
});
elDeleteSel.addEventListener('click', deleteSelected);
load();
