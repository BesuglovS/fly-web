/**
 * Общие форматтеры для страниц рейтинга и рекордов.
 *
 * До этого escapeHtml/fmtTime/fmtSec/fmtDate были скопированы в records.js,
 * results.js и results-admin.js — три копии одной логики, которые легко
 * разъехались бы по формату.
 */

/** Экранирование текста перед вставкой в innerHTML. */
export function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

/** Время события: секунды или миллисекунды → «дд.мм.гг чч:мм». */
export function fmtTime(ts, shortYear) {
  const n = Number(ts) || 0;
  if (!n) return '';
  const d = new Date(n > 1e12 ? n : n * 1000);
  if (!Number.isFinite(d.getTime())) return '';
  const opts = {
    day: '2-digit', month: '2-digit', year: shortYear ? '2-digit' : 'numeric',
    hour: '2-digit', minute: '2-digit',
  };
  try {
    return d.toLocaleString('ru-RU', opts);
  } catch (_) {
    return d.toISOString().slice(0, 16).replace('T', ' ');
  }
}

/** Дата без времени: «дд.мм.гг». */
export function fmtDate(ts) {
  const n = Number(ts) || 0;
  if (!n) return '';
  const d = new Date(n > 1e12 ? n : n * 1000);
  if (!Number.isFinite(d.getTime())) return '';
  try {
    return d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: '2-digit' });
  } catch (_) {
    return d.toISOString().slice(0, 10);
  }
}

/** Время круга: «12.34 с». */
export function fmtSec(t) {
  const n = Number(t);
  return (Number.isFinite(n) && n > 0 ? n : 0).toFixed(2) + ' с';
}

/** Результат строки заезда: сход / 12.34 с / финиш / 40% / —. */
export function fmtResult(r) {
  if (!r) return '—';
  if (r.failed) return 'сход';
  if (r.fin != null) return Number(r.fin).toFixed(2) + ' с';
  if (r.done) return 'финиш';
  return r.prog ? Number(r.prog) + '%' : '—';
}

/** Дельта рейтинга: +12.3 / −4.5 / —. */
export function fmtDelta(v) {
  const n = Number(v);
  if (!n) return '—';
  return (n > 0 ? '+' : '') + n.toFixed(1);
}
