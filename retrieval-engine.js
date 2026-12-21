/**
 * Reddit Reader 3.0 multi-route historical collector.
 *
 * Retrieval routes:
 *  - Arctic Shift author/date shards in both chronological directions.
 *  - Adaptive subdivision of dense windows.
 *  - Date-scoped subreddit discovery and community fan-out.
 *  - PullPush legacy /topic and /comment endpoints as an optional historical source.
 *
 * Every provider is treated as an incomplete archive, not ground truth. Successful
 * queries are checkpointed individually so a cancelled run can resume without
 * replaying every completed shard.
 */

import {
  fetchArcticPage,
  fetchPullPushPage,
  fetchUserMetadata,
  fetchUserSubreddits,
  fetchYearlyAggregate,
  parseYearlyAggregate,
} from './archive-client.js';
import { dateOf, itemId } from './core.js';

const REDDIT_EARLIEST_UTC = Date.UTC(2005, 5, 1) / 1000;
// PullPush's published archive visibility is historical and variable. This
// conservative date is only the upper bound used for its supplementary sweep.
const PULLPUSH_CUTOFF_UTC = Date.UTC(2025, 4, 21) / 1000;
const SATURATION_THRESHOLD = 95;
const MIN_SHARD_SECONDS = 60;
const DEFAULT_LIMITS = {
  arcticPaceMs: 450,
  pullpushPaceMs: 1800,
  maxRequests: 6000,
  maxDepth: 24,
  maxSubreddits: 15,
  maxFanoutPerYear: 10,
  pullpushEnabled: true,
};

function abortIfNeeded(signal) {
  if (signal?.aborted) {
    const error = new Error('Retrieval cancelled.');
    error.name = 'AbortError';
    throw error;
  }
}

function pause(ms, signal) {
  if (!ms) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const error = new Error('Retrieval cancelled.');
      error.name = 'AbortError';
      reject(error);
      return;
    }
    const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      const error = new Error('Retrieval cancelled.');
      error.name = 'AbortError';
      reject(error);
    };
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function utcYearStart(year) {
  return Date.UTC(year, 0, 1) / 1000;
}

function validEpoch(value) {
  if (value == null || value === '') return null;
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) return Math.floor(numeric > 1e12 ? numeric / 1000 : numeric);
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null;
}

function getBounds(metadata, kind, observedRows = []) {
  const earliestKey = kind === 'post' ? 'earliestPostUtc' : 'earliestCommentUtc';
  const latestKey = kind === 'post' ? 'latestPostUtc' : 'latestCommentUtc';
  const observedTimes = observedRows.map(dateOf).filter((value) => value > 0);
  const earliestKnown = validEpoch(metadata?.[earliestKey]);
  const latestKnown = validEpoch(metadata?.[latestKey]);
  const earliest = earliestKnown || (observedTimes.length ? Math.min(...observedTimes) : REDDIT_EARLIEST_UTC);
  // Round the upper edge to the end of the current UTC hour. This avoids
  // querying future dates while keeping resumable shard boundaries stable during
  // a long-running scan and across a browser reload within the same hour.
  const now = Math.floor(Date.now() / 1000);
  const currentHourEnd = Math.floor(now / 3600) * 3600 + 3600;
  const latest = Math.max(latestKnown || 0, observedTimes.length ? Math.max(...observedTimes) : 0, currentHourEnd);
  return { after: Math.min(earliest, latest), before: latest + 1 };
}

function yearWindows(after, before) {
  const firstYear = new Date(after * 1000).getUTCFullYear();
  const lastYear = new Date((before - 1) * 1000).getUTCFullYear();
  const windows = [];
  for (let year = firstYear; year <= lastYear; year += 1) {
    const low = Math.max(after, utcYearStart(year));
    const high = Math.min(before, utcYearStart(year + 1));
    if (high > low) windows.push({ year, after: low, before: high });
  }
  return windows;
}

function idKey(row, kind) {
  return `${kind}:${String(itemId(row))}`;
}

function mergeCandidate(map, row, kind, source, route, author) {
  if (!row || typeof row !== 'object') return { added: false, changed: false, item: null };
  const rowAuthor = String(row.author || '').toLowerCase();
  if (rowAuthor && rowAuthor !== String(author).toLowerCase()) return { added: false, changed: false, item: null };
  if (!dateOf(row)) return { added: false, changed: false, item: null };
  const key = idKey(row, kind);
  const existing = map.get(key);
  if (!existing) {
    const item = { ...row, __kind: kind, __sources: [source], __routes: [route] };
    map.set(key, item);
    return { added: true, changed: true, item };
  }
  const before = JSON.stringify(existing);
  const sources = new Set(existing.__sources || []);
  sources.add(source);
  const routes = new Set(existing.__routes || []);
  routes.add(route);
  const merged = { ...existing };
  for (const [field, value] of Object.entries(row)) {
    if ((merged[field] == null || merged[field] === '') && value != null && value !== '') merged[field] = value;
  }
  merged.__sources = [...sources];
  merged.__routes = [...routes];
  map.set(key, merged);
  return { added: false, changed: JSON.stringify(merged) !== before, item: merged };
}

function rowsForYear(map, year) {
  const low = utcYearStart(year);
  const high = utcYearStart(year + 1);
  let count = 0;
  for (const row of map.values()) {
    const time = dateOf(row);
    if (time >= low && time < high) count += 1;
  }
  return count;
}

function makeProgressReporter(onProgress, report) {
  return (stage, message, extra = {}) => {
    onProgress?.({ stage, message, requests: report.requests, records: report.records, ...extra });
  };
}

function makeQueryKey(source, kind, low, high, sort, subreddit = null) {
  return [source, kind, subreddit || '*', Math.floor(low), Math.ceil(high), sort].join('|');
}

export async function collectFullHistory({
  author,
  signal,
  onProgress = () => {},
  onRecords = async () => {},
  onCheckpoint = async () => {},
  checkpoint = null,
  existingRecords = { posts: [], comments: [] },
  limits = {},
  fetchImpl,
} = {}) {
  if (!author) throw new Error('A Reddit username is required.');
  const config = { ...DEFAULT_LIMITS, ...limits };
  const report = {
    requests: 0,
    records: 0,
    unresolvedWindows: [],
    sources: {
      'arctic-shift': { requests: 0, records: 0, errors: [], warnings: [] },
      pullpush: { requests: 0, records: 0, errors: [], enabled: !!config.pullpushEnabled },
    },
    subreddits: [],
    subredditsByYear: { posts: {}, comments: {} },
    providerAggregates: { posts: [], comments: [] },
    years: { posts: [], comments: [] },
  };
  const progress = makeProgressReporter(onProgress, report);
  const maps = { post: new Map(), comment: new Map() };
  for (const row of existingRecords?.posts || []) {
    if (row && typeof row === 'object') maps.post.set(idKey(row, 'post'), { ...row, __kind: 'post' });
  }
  for (const row of existingRecords?.comments || []) {
    if (row && typeof row === 'object') maps.comment.set(idKey(row, 'comment'), { ...row, __kind: 'comment' });
  }
  report.records = maps.post.size + maps.comment.size;

  let lastRequestAt = { arctic: 0, pullpush: 0 };
  let pullpushDisabled = !config.pullpushEnabled;
  let checkpointFingerprint = null;
  let completedQueries = new Set();
  let queryCounts = new Map();
  let checkpointWrites = 0;
  const sourceKeys = { 'arctic-shift': new Set(), pullpush: new Set() };

  // Reconstruct which sources have already supplied records restored from IndexedDB.
  for (const kind of ['post', 'comment']) {
    for (const row of maps[kind].values()) {
      const key = idKey(row, kind);
      for (const source of row.__sources || []) {
        if (sourceKeys[source]) sourceKeys[source].add(key);
      }
    }
  }

  async function publishCheckpoint(complete = false) {
    const snapshot = {
      version: 3,
      author: String(author).toLowerCase(),
      fingerprint: checkpointFingerprint,
      completedQueries: [...completedQueries],
      queryCounts: Object.fromEntries(queryCounts),
      complete,
      updatedAt: new Date().toISOString(),
    };
    await onCheckpoint(snapshot);
    checkpointWrites += 1;
    return snapshot;
  }

  async function pace(source) {
    const key = source === 'pullpush' ? 'pullpush' : 'arctic';
    const minimum = source === 'pullpush' ? config.pullpushPaceMs : config.arcticPaceMs;
    const delay = Math.max(0, minimum - (Date.now() - lastRequestAt[key]));
    if (delay) await pause(delay, signal);
    lastRequestAt[key] = Date.now();
  }

  function countRequest(source) {
    abortIfNeeded(signal);
    if (report.requests >= config.maxRequests) {
      throw new Error(`Safety stop: reached the ${config.maxRequests.toLocaleString()} request budget.`);
    }
    report.requests += 1;
    report.sources[source].requests += 1;
  }

  async function emitRows(rows, kind, source, route) {
    const changedRows = [];
    for (const row of rows || []) {
      const result = mergeCandidate(maps[kind], row, kind, source, route, author);
      if (!result.item) continue;
      const key = idKey(result.item, kind);
      if (sourceKeys[source] && !sourceKeys[source].has(key)) {
        sourceKeys[source].add(key);
        report.sources[source].records += 1;
      }
      if (result.added) report.records += 1;
      if (result.changed) changedRows.push(result.item);
    }
    if (changedRows.length) {
      await onRecords(kind, changedRows, { source, route, total: maps[kind].size });
    }
    return changedRows.length;
  }

  function restoreCheckpointIfValid(boundsByKind) {
    const fingerprint = [
      String(author).toLowerCase(),
      Math.floor(boundsByKind.post.after),
      Math.floor(boundsByKind.comment.after),
      new Date().getUTCFullYear(),
      'reddit-reader-3',
    ].join('|');
    checkpointFingerprint = fingerprint;
    if (checkpoint && checkpoint.version === 3 && !checkpoint.complete
        && String(checkpoint.author || '') === String(author).toLowerCase()
        && checkpoint.fingerprint === fingerprint) {
      completedQueries = new Set(Array.isArray(checkpoint.completedQueries) ? checkpoint.completedQueries : []);
      queryCounts = new Map(Object.entries(checkpoint.queryCounts || {}).map(([key, value]) => [key, Number(value) || 0]));
    }
  }

  progress('discover', 'Discovering profile history…');
  let metadata = null;
  try {
    countRequest('arctic-shift');
    metadata = await fetchUserMetadata({ author, signal, fetchImpl });
  } catch (error) {
    if (error.name === 'AbortError') throw error;
    report.sources['arctic-shift'].errors.push(`User index: ${error.message}`);
  }

  try {
    await pace('arctic');
    countRequest('arctic-shift');
    report.subreddits = await fetchUserSubreddits({ author, signal, fetchImpl });
  } catch (error) {
    if (error.name === 'AbortError' || String(error.message).startsWith('Safety stop:')) throw error;
    report.sources['arctic-shift'].errors.push(`Subreddit discovery: ${error.message}`);
    report.subreddits = [];
  }
  report.subreddits = report.subreddits.slice(0, config.maxSubreddits);

  const boundsByKind = {
    post: getBounds(metadata, 'post'),
    comment: getBounds(metadata, 'comment'),
  };
  const aggregateMaps = { post: new Map(), comment: new Map() };
  for (const kind of ['post', 'comment']) {
    const kindBounds = boundsByKind[kind];
    try {
      await pace('arctic');
      countRequest('arctic-shift');
      const json = await fetchYearlyAggregate({
        kind, author, after: kindBounds.after, before: kindBounds.before, signal, fetchImpl,
      });
      const buckets = parseYearlyAggregate(json);
      for (const bucket of buckets) aggregateMaps[kind].set(bucket.year, bucket.count);
      report.providerAggregates[kind === 'post' ? 'posts' : 'comments'] = buckets;
    } catch (error) {
      if (error.name === 'AbortError' || String(error.message).startsWith('Safety stop:')) throw error;
      report.sources['arctic-shift'].warnings.push(`${kind} whole-range yearly aggregate failed; retrying by year: ${error.message}`);
      // The aggregate endpoint can time out on high-volume authors. Retry in
      // date-bounded year windows, which the API documentation recommends for
      // expensive user queries. A failed diagnostic does not stop retrieval.
      for (const window of yearWindows(kindBounds.after, kindBounds.before)) {
        try {
          await pace('arctic');
          countRequest('arctic-shift');
          const json = await fetchYearlyAggregate({
            kind, author, after: window.after, before: window.before, signal, fetchImpl,
          });
          const buckets = parseYearlyAggregate(json);
          for (const bucket of buckets) aggregateMaps[kind].set(bucket.year, bucket.count);
          report.providerAggregates[kind === 'post' ? 'posts' : 'comments'].push(...buckets);
        } catch (fallbackError) {
          if (fallbackError.name === 'AbortError' || String(fallbackError.message).startsWith('Safety stop:')) throw fallbackError;
          report.sources['arctic-shift'].errors.push(`${kind} ${window.year} yearly aggregate: ${fallbackError.message}`);
        }
      }
    }
  }
  restoreCheckpointIfValid(boundsByKind);

  async function arcticQuery(kind, after, before, sort, subreddit = null) {
    const key = makeQueryKey('arctic', kind, after, before, sort, subreddit);
    if (completedQueries.has(key)) return queryCounts.get(key) || 0;
    await pace('arctic');
    countRequest('arctic-shift');
    const rows = await fetchArcticPage({ kind, author, after, before, sort, subreddit, signal, fetchImpl });
    const route = `${subreddit ? `subreddit:${subreddit}` : 'author'}:${sort}`;
    await emitRows(rows, kind, 'arctic-shift', route);
    completedQueries.add(key);
    queryCounts.set(key, rows.length);
    await publishCheckpoint(false);
    progress('arctic', `${kind === 'post' ? 'Posts' : 'Comments'} · ${new Date(after * 1000).toISOString().slice(0, 10)} – ${new Date(before * 1000).toISOString().slice(0, 10)}`);
    return rows.length;
  }

  async function scanArcticWindow(kind, low, high, depth = 0, subreddit = null) {
    abortIfNeeded(signal);
    if (high <= low || depth > config.maxDepth) return { saturated: false, failed: false };
    let descCount = 0;
    let ascCount = 0;
    let descOk = false;
    let ascOk = false;
    try {
      descCount = await arcticQuery(kind, low, high, 'desc', subreddit);
      descOk = true;
    } catch (error) {
      if (error.name === 'AbortError' || String(error.message).startsWith('Safety stop:')) throw error;
      report.sources['arctic-shift'].errors.push(`${kind} ${subreddit || 'global'} descending ${Math.floor(low)}-${Math.ceil(high)}: ${error.message}`);
    }
    try {
      ascCount = await arcticQuery(kind, low, high, 'asc', subreddit);
      ascOk = true;
    } catch (error) {
      if (error.name === 'AbortError' || String(error.message).startsWith('Safety stop:')) throw error;
      report.sources['arctic-shift'].errors.push(`${kind} ${subreddit || 'global'} ascending ${Math.floor(low)}-${Math.ceil(high)}: ${error.message}`);
    }
    const failed = !descOk || !ascOk;
    if (!descOk && !ascOk) return { saturated: false, failed: true };

    const saturated = Math.max(descCount, ascCount) >= SATURATION_THRESHOLD;
    if (!saturated) return { saturated: false, failed };

    const span = high - low;
    if (span > MIN_SHARD_SECONDS) {
      const mid = Math.floor((low + high) / 2);
      if (mid <= low || mid >= high) {
        report.unresolvedWindows.push({ source: 'arctic-shift', kind, subreddit, after: low, before: high, reason: 'timestamp subdivision reached resolution limit' });
        return { saturated: true, failed };
      }
      const left = await scanArcticWindow(kind, low, Math.min(high, mid + 1), depth + 1, subreddit);
      const right = await scanArcticWindow(kind, Math.max(low, mid - 1), high, depth + 1, subreddit);
      return { saturated: left.saturated || right.saturated, failed: failed || left.failed || right.failed };
    }

    if (!subreddit && report.subreddits.length) {
      for (const entry of report.subreddits.slice(0, config.maxFanoutPerYear)) {
        abortIfNeeded(signal);
        await scanArcticWindow(kind, low, high, depth + 1, entry.subreddit);
      }
    } else {
      report.unresolvedWindows.push({ source: 'arctic-shift', kind, subreddit, after: low, before: high, reason: 'saturated at minimum time resolution' });
    }
    return { saturated: true, failed };
  }

  async function scanPullPushWindow(kind, low, high, depth = 0) {
    if (pullpushDisabled || high <= low || depth > config.maxDepth) return;
    abortIfNeeded(signal);
    const counts = [];
    for (const sort of ['desc', 'asc']) {
      const key = makeQueryKey('pullpush', kind, low, high, sort);
      if (completedQueries.has(key)) {
        counts.push(queryCounts.get(key) || 0);
        continue;
      }
      try {
        await pace('pullpush');
        countRequest('pullpush');
        const rows = await fetchPullPushPage({ kind, author, after: low, before: high, sort, signal, fetchImpl });
        await emitRows(rows, kind, 'pullpush', `pullpush:${sort}`);
        completedQueries.add(key);
        queryCounts.set(key, rows.length);
        await publishCheckpoint(false);
        counts.push(rows.length);
      } catch (error) {
        if (error.name === 'AbortError' || String(error.message).startsWith('Safety stop:')) throw error;
        pullpushDisabled = true;
        report.sources.pullpush.enabled = false;
        report.sources.pullpush.errors.push(error.message);
        return;
      }
    }
    if (Math.max(0, ...counts) >= 100) {
      const span = high - low;
      if (span <= MIN_SHARD_SECONDS) {
        report.unresolvedWindows.push({ source: 'pullpush', kind, after: low, before: high, reason: 'saturated at minimum time resolution' });
        return;
      }
      const mid = Math.floor((low + high) / 2);
      await scanPullPushWindow(kind, low, mid + 1, depth + 1);
      await scanPullPushWindow(kind, mid - 1, high, depth + 1);
    }
  }

  progress('arctic', 'Scanning independent yearly windows in both directions…');
  const yearsByKind = {
    post: yearWindows(boundsByKind.post.after, boundsByKind.post.before),
    comment: yearWindows(boundsByKind.comment.after, boundsByKind.comment.before),
  };
  for (const kind of ['post', 'comment']) {
    for (const window of yearsByKind[kind]) {
      abortIfNeeded(signal);
      const startCount = maps[kind].size;
      const unresolvedStart = report.unresolvedWindows.length;
      const globalResult = await scanArcticWindow(kind, window.after, window.before, 0, null);
      const retrieved = rowsForYear(maps[kind], window.year);
      const providerCount = aggregateMaps[kind].get(window.year) ?? null;
      const possibleGap = providerCount == null ? null : Math.max(0, providerCount - retrieved);
      const windowUnresolved = report.unresolvedWindows.length > unresolvedStart;
      const yearReport = {
        year: window.year,
        providerAggregateCount: providerCount,
        retrievedCount: retrieved,
        possibleGap,
        windowUnresolved,
        queryFailed: globalResult.failed,
      };
      report.years[kind === 'post' ? 'posts' : 'comments'].push(yearReport);

      // Query subreddit interactions scoped to the current year when the global
      // scan has an unknown count, a provider-count discrepancy, or unresolved density.
      if (providerCount == null || possibleGap > 0 || windowUnresolved || globalResult.failed) {
        let yearSubreddits = [];
        try {
          await pace('arctic');
          countRequest('arctic-shift');
          yearSubreddits = await fetchUserSubreddits({ author, after: window.after, before: window.before, signal, fetchImpl });
        } catch (error) {
          if (error.name === 'AbortError' || String(error.message).startsWith('Safety stop:')) throw error;
          report.sources['arctic-shift'].errors.push(`${kind} ${window.year} subreddit discovery: ${error.message}`);
        }
        const fallbackSubs = yearSubreddits.length ? yearSubreddits : report.subreddits;
        const selected = fallbackSubs.slice(0, config.maxFanoutPerYear);
        report.subredditsByYear[kind === 'post' ? 'posts' : 'comments'][window.year] = selected;
        if (selected.length) {
          const beforeFanout = maps[kind].size;
          for (const entry of selected) {
            abortIfNeeded(signal);
            await scanArcticWindow(kind, window.after, window.before, 0, entry.subreddit);
          }
          yearReport.subredditFanoutAdded = maps[kind].size - beforeFanout;
          yearReport.subredditFanoutCount = selected.length;
        }
      }
      progress('arctic', `${kind === 'post' ? 'Posts' : 'Comments'} · ${window.year} complete`, {
        year: window.year,
        yearRecords: maps[kind].size - startCount,
      });
    }
  }

  // Supplement Arctic Shift with PullPush's documented historical routes.
  if (!pullpushDisabled) {
    progress('pullpush', 'Checking supplementary historical archive…');
    for (const kind of ['post', 'comment']) {
      const bounds = boundsByKind[kind];
      const start = Math.max(bounds.after, REDDIT_EARLIEST_UTC);
      const end = Math.min(bounds.before, PULLPUSH_CUTOFF_UTC);
      if (end <= start) continue;
      for (const window of yearWindows(start, end)) {
        abortIfNeeded(signal);
        await scanPullPushWindow(kind, window.after, window.before, 0);
        if (pullpushDisabled) break;
      }
      if (pullpushDisabled) break;
    }
  }

  for (const kind of ['post', 'comment']) {
    report.years[kind === 'post' ? 'posts' : 'comments'].sort((a, b) => a.year - b.year);
  }
  report.sources['arctic-shift'].uniqueRecords = [...maps.post.values(), ...maps.comment.values()]
    .filter((row) => (row.__sources || []).includes('arctic-shift')).length;
  report.sources.pullpush.uniqueRecords = [...maps.post.values(), ...maps.comment.values()]
    .filter((row) => (row.__sources || []).includes('pullpush')).length;
  report.totals = {
    posts: maps.post.size,
    comments: maps.comment.size,
    uniqueRecords: maps.post.size + maps.comment.size,
  };
  const searchErrors = report.sources['arctic-shift'].errors.filter((entry) => /descending|ascending|subreddit discovery/i.test(entry));
  report.scanComplete = searchErrors.length === 0 && report.unresolvedWindows.length === 0;
  report.checkpoint = {
    fingerprint: checkpointFingerprint,
    completedQueries: completedQueries.size,
    checkpointWrites,
    complete: report.scanComplete,
  };
  await publishCheckpoint(report.scanComplete);
  progress('complete', `Retrieved ${report.totals.uniqueRecords.toLocaleString()} unique records across available routes.`);
  return {
    ...report,
    metadata,
    subreddits: report.subreddits,
    posts: [...maps.post.values()],
    comments: [...maps.comment.values()],
  };
}
