/** One search: page each archive backwards from its newest item until it returns nothing. */
import { fetchArcticPage, fetchPullPushPage } from './archive-client.js';
import { dateOf, itemId } from './core.js';

export async function fetchHistory({ kind, author, signal, onRows, onWait, fetchImpl, paceMs = 500, maxPages = 2000 }) {
  const routes = [
    ['arctic-shift', 1, (before) => fetchArcticPage({ kind, author, before, signal, fetchImpl, onRetry: onWait })],
    ['pullpush', 2, (before) => fetchPullPushPage({ kind, author, before, signal, fetchImpl, maxRetries: 3, onRetry: onWait })],
  ];
  const errors = [];
  const finished = [];
  const stopIfCancelled = () => {
    if (signal?.aborted) throw Object.assign(new Error('Cancelled.'), { name: 'AbortError' });
  };
  // Both archives are read in full, Arctic Shift first so its copy of a shared item is the one kept.
  for (const [source, slowdown, fetchPage] of routes) {
    const seen = new Set();
    let before = null;
    try {
      for (let page = 0; page < maxPages; page += 1) {
        stopIfCancelled();
        const rows = await fetchPage(before);
        if (!rows.length) { finished.push(source); break; }
        const fresh = rows.filter((row) => !seen.has(itemId(row)));
        fresh.forEach((row) => seen.add(itemId(row)));
        if (fresh.length) await onRows(fresh, source);
        const times = rows.map(dateOf).filter(Boolean);
        if (!times.length) throw new Error('Results had no timestamps.');
        // +1 re-reads the boundary second; the min() guarantees progress.
        const next = Math.min(...times) + 1;
        before = before == null ? next : Math.min(next, before - 1);
        await new Promise((resolve) => setTimeout(resolve, paceMs * slowdown));
      }
    } catch (error) {
      stopIfCancelled();
      errors.push(`${source}: ${error.message}`);
    }
  }
  // PullPush stops in 2025, so only Arctic Shift can vouch for a complete run.
  return { complete: finished.includes('arctic-shift'), errors };
}
