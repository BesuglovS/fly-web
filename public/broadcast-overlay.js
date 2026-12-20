/* Внешний оверлей титров для OBS (BD-16): читает снапшот из BroadcastChannel
   'fly-studio' (или localStorage-фолбэк) и рисует только текст/DOM без inline
   стилей. Открывается как второй browser-source: broadcast-overlay.html */
const STORAGE_KEY = 'fly-studio-broadcast';
const els = {
  root: document.getElementById('ovRoot'),
  heat: document.getElementById('ovHeat'),
  clock: document.getElementById('ovClock'),
  kicker: document.getElementById('ovKicker'),
  title: document.getElementById('ovTitle'),
  sub: document.getElementById('ovSub'),
  next: document.getElementById('ovNext'),
  stand: document.getElementById('ovStand'),
  feed: document.getElementById('ovFeed'),
  standTitle: document.getElementById('ovStandTitle'),
};
let lastSeq = -1;
let lastRenderKey = '';

function text(el, value) {
  if (!el) return;
  const v = String(value == null ? '' : value);
  if (el.textContent !== v) el.textContent = v;
}

function fmtClock(ms) {
  const sec = Math.max(0, Number(ms) || 0) / 1000;
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return m > 0 ? m + ':' + (s < 10 ? '0' : '') + s.toFixed(1) : s.toFixed(1) + ' с';
}

function safeHref() {
  try {
    const q = new URLSearchParams(location.search);
    return q.get('layout');
  } catch (_) { return ''; }
}

function render(snap) {
  if (!snap || typeof snap !== 'object') return;
  const seq = Number(snap.seq) || 0;
  if (seq && seq <= lastSeq) return;
  if (seq) lastSeq = seq;
  const layout = safeHref();
  if (layout && els.root) els.root.dataset.layout = layout;
  const heat = snap.heat || {};
  const heatBits = [];
  if (heat.phase) heatBits.push({ prep: 'Подготовка', countdown: 'Отсчёт', running: 'В эфире', heat_done: 'Заезд завершён', finished: 'Турнир завершён' }[heat.phase] || heat.phase);
  if (heat.label) heatBits.push(heat.label);
  if (heat.track) heatBits.push(heat.track);
  text(els.heat, heatBits.join(' · ') || 'Fly-Web');
  text(els.clock, fmtClock(snap.clockMs));
  const prog = snap.program;
  if (prog) {
    text(els.kicker, (snap.manual ? 'РУЧНОЙ' : 'ЭФИР') + (snap.delayMs > 0 ? ' · −' + (snap.delayMs / 1000).toFixed(1) + ' с' : ''));
    text(els.title, prog.label || prog.kind || '—');
    const reasonBits = [];
    if (prog.reason) reasonBits.push(prog.reason);
    if (prog.gapS != null) reasonBits.push('Δ' + Number(prog.gapS).toFixed(2) + ' с');
    if (prog.urgent) reasonBits.push('срочно');
    text(els.sub, reasonBits.join(' · '));
  } else {
    text(els.kicker, 'ЭФИР');
    text(els.title, 'Ожидание плана…');
    text(els.sub, '');
  }
  const nxt = snap.next;
  text(els.next, nxt ? 'Далее: ' + (nxt.label || nxt.kind || '') : '');
  const standings = Array.isArray(snap.standings) ? snap.standings.slice(0, 6) : [];
  text(els.standTitle, heat.phase === 'finished' || heat.phase === 'heat_done' ? 'РЕЗУЛЬТАТЫ' : 'ПОЛОЖЕНИЕ');
  const standHtml = standings.map((r) =>
    '<div class="ov-stand-row"><b>' + (Number(r.place) || '—') + '</b><span>' +
    escapeText(r.name || 'Ученик') + '</span><em>' + escapeText(r.note || '') + '</em></div>').join('');
  if (els.stand && els.stand.dataset.html !== standHtml) {
    els.stand.dataset.html = standHtml;
    els.stand.innerHTML = standHtml;
  }
  const events = Array.isArray(snap.events) ? snap.events.slice(-4).reverse() : [];
  const feedHtml = events.map((ev) => {
    const kind = String(ev.kind || '').replace(/[^a-z]/g, '');
    const sec = Math.max(0, Number(ev.clockMs) || 0) / 1000;
    return '<div class="ov-event ev-' + kind + '">' + sec.toFixed(1) + ' с · ' +
      escapeText(ev.text || '') + '</div>';
  }).join('');
  if (els.feed && els.feed.dataset.html !== feedHtml) {
    els.feed.dataset.html = feedHtml;
    els.feed.innerHTML = feedHtml;
  }
}

function escapeText(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function tryApplyRaw(raw) {
  if (!raw) return;
  try {
    const snap = JSON.parse(raw);
    const key = String(snap.seq) + '|' + String(snap.program && snap.program.key) + '|'
      + String(snap.program && snap.program.label) + '|' + String(snap.standings && snap.standings.length)
      + '|' + String(snap.events && snap.events.length) + '|' + Math.floor((Number(snap.clockMs) || 0) / 100);
    if (key === lastRenderKey) return;
    lastRenderKey = key;
    render(snap);
  } catch (_) {}
}

try {
  const ch = new BroadcastChannel('fly-studio');
  ch.addEventListener('message', (ev) => {
    if (ev && ev.data) render(ev.data);
  });
} catch (_) {}

window.addEventListener('storage', (ev) => {
  if (ev && ev.key === STORAGE_KEY) tryApplyRaw(ev.newValue);
});
try { tryApplyRaw(localStorage.getItem(STORAGE_KEY)); } catch (_) {}
