/**
 * Маршрутизация запросов страницы повторов: на локальном LAN-рееле —
 * /api/replays (Node), на сайте — PHP-эндпоинты /api/results/replays_*.php.
 * Чистые функции без DOM, проверяются в tools/test-client-logic.mjs.
 */

export function replayApiMode(opts) {
  const o = opts || {};
  const protocol = o.protocol != null
    ? String(o.protocol)
    : (typeof location !== 'undefined' ? location.protocol : 'https:');
  const search = o.search != null
    ? String(o.search)
    : (typeof location !== 'undefined' ? location.search : '');
  if (protocol === 'http:') return 'local';
  let p;
  try { p = new URLSearchParams(search); } catch (_) { p = null; }
  if (p && (p.has('lan') || p.has('relay'))) return 'local';
  return 'site';
}

export function replayListUrl(mode, query) {
  const q = query ? ('?' + String(query).replace(/^\?/, '')) : '';
  return mode === 'local' ? '/api/replays' + q : '/api/results/replays_list.php' + q;
}

export function replayGetUrl(mode, id) {
  const enc = encodeURIComponent(String(id || ''));
  return mode === 'local'
    ? '/api/replays/' + enc
    : '/api/results/replays_get.php?id=' + enc;
}

export function replayDownloadUrl(id) {
  return '/api/results/replays_download.php?id=' + encodeURIComponent(String(id || ''));
}

export function replayDownloadZipUrl(ids) {
  const list = (Array.isArray(ids) ? ids : []).map((x) => String(x)).filter(Boolean);
  return '/api/results/replays_download.php?ids=' + encodeURIComponent(list.join(','));
}

export function replayDeleteUrl() {
  return '/api/results/replays_delete.php';
}
