'use strict';

/**
 * Разовая очистка локального архива релея от результатов старой физики.
 *
 * Запускать на машине релея при остановленном сервере:
 *   node purge-old-results.js
 * Можно передать свой timestamp (Unix, секунды):
 *   node purge-old-results.js 1796900400
 *
 * Скрипт удаляет старые события и solo-рекорды, пересобирает рейтинг и
 * записывает границу в data/min_finished_at, чтобы старый competition.json
 * не вернул удалённые заезды при следующем запуске.
 */

const path = require('path');
const results = require('./results');

const DEFAULT_CUTOFF = 1796900400; // 2026-12-10 15:00:00 +04:00 (после соревнований 7 А на старой физике)
const arg = Number(process.argv[2]);
const cutoff = Number.isFinite(arg) && arg > 0 ? Math.floor(arg) : DEFAULT_CUTOFF;
const dataDir = path.join(__dirname, 'data');

results.initResults({ dataDir, syncToken: '' });
const purged = results.purgeBefore(cutoff);
console.log(JSON.stringify({ cutoff, ...purged }, null, 2));
process.exit(0);
