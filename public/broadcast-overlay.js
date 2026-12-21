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
  sticks: document.getElementById('ovSticks'),
  sticksTitle: document.getElementById('ovSticksTitle'),
  sticksList: document.getElementById('ovSticksList'),
};
let lastSticksKey = '';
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
  renderSticks(snap && snap.sticks);
}

/* Стики фокусного пилота и пилота PiP из снапшота студии (broadcast-overlay).
   В clean-раскладке блок остаётся внутри карточки программы — только без
   боковой таблицы и ленты. Числовых значений нет: две площадки «Л»/«П». */
function renderSticks(pack) {
  if (!els.sticks || !els.sticksList) return;
  const list = [];
  const seen = new Set();
  const add = (item) => {
    if (!item || item.id == null || seen.has(String(item.id))) return;
    const vals = [item.lx, item.ly, item.rx, item.ry].map(Number);
    if (vals.some((v) => !Number.isFinite(v))) return;
    seen.add(String(item.id));
    list.push({ id: String(item.id), name: String(item.name || 'Гонщик'), vals });
  };
  const focus = pack && Array.isArray(pack.focus) ? pack.focus : [];
  for (const item of focus) add(item);
  if (pack && pack.pip) add(pack.pip);
  if (!list.length) {
    if (!els.sticks.hidden) els.sticks.hidden = true;
    lastSticksKey = '';
    return;
  }
  els.sticks.hidden = false;
  const key = list.map((it) => it.id + ':' + it.vals.map((v) => v.toFixed(2)).join(',')).join('|');
  if (key === lastSticksKey) return;
  lastSticksKey = key;
  if (els.sticksTitle) {
    els.sticksTitle.textContent = list.length > 1 || (pack && pack.pip)
      ? 'СТИКИ · ' + list.map((it) => it.name).join(' · ')
      : 'СТИКИ';
  }
  els.sticksList.innerHTML = '';
  for (const it of list) {
    const row = document.createElement('div');
    row.className = 'ov-stick';
    const name = document.createElement('div');
    name.className = 'ov-stick-name';
    name.textContent = it.name;
    row.appendChild(name);
    const pads = document.createElement('div');
    pads.className = 'ov-stick-pads';
    const pairs = [['Л', 0, 1], ['П', 2, 3]];
    for (const [letter, xi, yi] of pairs) {
      const pad = document.createElement('div');
      pad.className = 'ov-pad';
      pad.title = letter === 'Л' ? 'Левый стик: рыскание / газ' : 'Правый стик: крен / тангаж';
      const dot = document.createElement('i');
      dot.className = 'ov-pad-dot';
      dot.style.left = (50 + Math.max(-1, Math.min(1, it.vals[xi])) * 38).toFixed(1) + '%';
      dot.style.top = (50 - Math.max(-1, Math.min(1, it.vals[yi])) * 38).toFixed(1) + '%';
      const tag = document.createElement('i');
      tag.className = 'ov-pad-letter';
      tag.textContent = letter;
      pad.appendChild(dot);
      pad.appendChild(tag);
      pads.appendChild(pad);
    }
    row.appendChild(pads);
    els.sticksList.appendChild(row);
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
    const st = snap.sticks || {};
    const stickSig = (r) => r ? [r.id, r.lx, r.ly, r.rx, r.ry].map((x) => Number(x).toFixed(2)).join(',') : '';
    const key = String(snap.seq) + '|' + String(snap.program && snap.program.key) + '|'
      + String(snap.program && snap.program.label) + '|' + String(snap.standings && snap.standings.length)
      + '|' + String(snap.events && snap.events.length) + '|' + Math.floor((Number(snap.clockMs) || 0) / 100)
      + '|' + (Array.isArray(st.focus) ? st.focus.map(stickSig).join(';') : '') + '|' + stickSig(st.pip);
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
