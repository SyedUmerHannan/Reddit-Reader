/** Resilient Arctic Shift API client. */

import { normalizeApiResponse } from './core.js';

export const API_BASE = 'https://arctic-shift.photon-reddit.com/api';
export const POST_FIELDS = 'id,author,subreddit,created_utc,score,title,selftext,url,num_comments,over_18,spoiler,link_flair_text';
export const COMMENT_FIELDS = 'id,author,subreddit,created_utc,score,body,link_id,parent_id';

function abortError() {
  const error = new Error('Request cancelled.');
  error.name = 'AbortError';
  return error;
}

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortError());
    const timer = setTimeout(done, Math.max(0, ms));
    function done() {
      cleanup();
      resolve();
    }
    function onAbort() {
      clearTimeout(timer);
      cleanup();
      reject(abortError());
    }
    function cleanup() {
      if (signal) signal.removeEventListener('abort', onAbort);
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function rateLimitDelay(response, attempt) {
  const seconds = Number(response.headers.get('X-RateLimit-Reset'));
  const resetAt = Number(response.headers.get('X-RateLimit-Reset-At'));
  const retryAfter = Number(response.headers.get('Retry-After'));
  if (Number.isFinite(retryAfter) && retryAfter > 0) return Math.min(retryAfter * 1000, 120000);
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds * 1000, 120000);
  if (Number.isFinite(resetAt) && resetAt > 0) {
    const ms = resetAt > 1e12 ? resetAt - Date.now() : resetAt * 1000 - Date.now();
    if (ms > 0) return Math.min(ms, 120000);
  }
  return Math.min(1500 * (2 ** attempt), 30000);
}

function timeoutSignal(parentSignal, timeoutMs) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error('Request timed out.')), timeoutMs);
  const parentAbort = () => controller.abort(parentSignal.reason || abortError());
  if (parentSignal) {
    if (parentSignal.aborted) parentAbort();
    else parentSignal.addEventListener('abort', parentAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timeout);
      if (parentSignal) parentSignal.removeEventListener('abort', parentAbort);
    },
  };
}

export async function requestJson(url, {
  signal, fetchImpl = globalThis.fetch, maxRetries = 3, timeoutMs = 45000,
  onRetry = () => {},
} = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('Fetch is unavailable in this browser.');
  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (signal && signal.aborted) throw abortError();
    const timed = timeoutSignal(signal, timeoutMs);
    try {
      const response = await fetchImpl(url, { headers: { Accept: 'application/json' }, signal: timed.signal });
      if (!response.ok) {
        const error = new Error(`Archive request failed (${response.status}).`);
        error.status = response.status;
        error.retryDelay = response.status === 429 ? rateLimitDelay(response, attempt) : null;
        if (response.status === 429 || response.status >= 500) throw error;
        throw error;
      }
      try { return await response.json(); }
      catch { throw new Error('Archive returned invalid JSON.'); }
    } catch (error) {
      lastError = error;
      if (signal && signal.aborted) throw abortError();
      const retryable = error.name === 'AbortError' || error.status === 429 || error.status >= 500 || !('status' in error);
      if (!retryable || attempt >= maxRetries) {
        if (error.name === 'AbortError') throw new Error('Archive request timed out. Try again or use a narrower date range.');
        if (error.status === 429) throw new Error('Archive rate limit persisted after retries. Wait before continuing.');
        if (error.status) throw new Error(`Archive request failed (${error.status}).`);
        throw new Error(error.message || 'Could not reach the archive service.');
      }
      const delay = error.retryDelay || Math.min(600 * (2 ** attempt) + Math.random() * 250, 12000);
      onRetry({ attempt: attempt + 1, maxRetries, delay, status: error.status || null });
      await wait(delay, signal);
    } finally {
      timed.cleanup();
    }
  }
  throw lastError || new Error('Archive request failed.');
}

export async function fetchArchivePage({ kind, author, before = null, after = null, signal, onRetry, fetchImpl }) {
  const endpoint = kind === 'post' ? '/posts/search' : '/comments/search';
  const params = new URLSearchParams({
    author,
    limit: 'auto',
    sort: 'desc',
    fields: kind === 'post' ? POST_FIELDS : COMMENT_FIELDS,
  });
  if (before != null) params.set('before', String(before));
  if (after != null) params.set('after', String(after));
  const json = await requestJson(`${API_BASE}${endpoint}?${params.toString()}`, { signal, onRetry, fetchImpl });
  return normalizeApiResponse(json);
}


function stableRowKey(row) {
  const id = row && (row.id || row.name || row.permalink);
  return id != null ? String(id).replace(/^t[13]_/, '') : JSON.stringify([row && row.author, row && row.created_utc, row && row.subreddit, row && (row.title || row.body)]);
}

/**
 * Recursively split a timestamp window when Arctic Shift returns 100+ rows.
 * The API's `auto` limit can be capacity-dependent; a full-looking response is
 * therefore treated as potentially truncated. Adjacent windows overlap by one
 * second and are deduplicated by item ID. A saturated few-second leaf is flagged
 * because the API exposes no secondary unique cursor to split that boundary.
 */
export async function recoverSaturatedWindow({
  kind, author, after, before, signal, onRetry, onProgress,
  maxRequests = 48, maxDepth = 16, requestPaceMs = 350, fetchImpl,
}) {
  let requests = 0;
  let unresolvedSmallTimeLeaves = 0;
  const allRows = new Map();
  async function walk(low, high, depth) {
    if (signal && signal.aborted) throw Object.assign(new Error('Request cancelled.'), { name: 'AbortError' });
    if (requests >= maxRequests || high <= low) return;
    const rows = await fetchArchivePage({ kind, author, after: low, before: high, signal, onRetry, fetchImpl });
    requests += 1;
    if (onProgress) onProgress({ requests, rows: rows.length, after: low, before: high, depth });
    for (const row of rows) allRows.set(stableRowKey(row), row);
    const span = high - low;
    if (rows.length >= 100) {
      if (span <= 3 || depth >= maxDepth || requests >= maxRequests) {
        unresolvedSmallTimeLeaves += 1;
        return;
      }
      const mid = Math.floor((low + high) / 2);
      // Overlap by one second to avoid boundary holes from inclusive/exclusive filters.
      await wait(requestPaceMs, signal);
      await walk(low, Math.min(high, mid + 1), depth + 1);
      if (requests < maxRequests) {
        await wait(requestPaceMs, signal);
        await walk(Math.max(low, mid - 1), high, depth + 1);
      }
    }
  }
  await walk(Math.floor(after), Math.ceil(before), 0);
  return { rows: [...allRows.values()], requests, unresolvedSmallTimeLeaves, truncatedByRequestBudget: requests >= maxRequests };
}

export async function fetchUserMetadata({ author, signal, onRetry, fetchImpl }) {
  const params = new URLSearchParams({ author, limit: '1' });
  const json = await requestJson(`${API_BASE}/users/search?${params.toString()}`, {
    signal, onRetry, fetchImpl, maxRetries: 1, timeoutMs: 25000,
  });
  return parseUserMetadata(json);
}

export function parseUserMetadata(json) {
  let rows = [];
  if (Array.isArray(json)) rows = json;
  else if (Array.isArray(json && json.data)) rows = json.data;
  else if (Array.isArray(json && json.results)) rows = json.results;
  else if (json && json.data && typeof json.data === 'object') rows = [json.data];
  else if (json && typeof json === 'object') rows = [json];
  const row = rows.find((item) => item && typeof item === 'object');
  if (!row) return null;
  const meta = row._meta || row.meta || json?._meta || {};
  const pick = (...values) => {
    for (const value of values) {
      if (value !== undefined && value !== null && value !== '') {
        const number = Number(value);
        if (Number.isFinite(number)) return number;
      }
    }
    return null;
  };
  return {
    author: row.author || row.name || null,
    indexedPosts: pick(meta.num_posts, row.num_posts),
    indexedComments: pick(meta.num_comments, row.num_comments),
    earliestPostUtc: pick(meta.earliest_post_at, row.earliest_post_at),
    earliestCommentUtc: pick(meta.earliest_comment_at, row.earliest_comment_at),
    latestPostUtc: pick(meta.latest_post_at, row.latest_post_at),
    latestCommentUtc: pick(meta.latest_comment_at, row.latest_comment_at),
    sourceUpdatedAt: pick(meta.updated_at, row.updated_at),
    freshness: 'The provider user index is updated infrequently and may be stale.',
  };
}

export async function fetchMonthlyAggregate({ kind, author, signal, onRetry, fetchImpl }) {
  const endpoint = kind === 'post' ? '/posts/search/aggregate' : '/comments/search/aggregate';
  const params = new URLSearchParams({ author, aggregate: 'created_utc', frequency: 'month' });
  return requestJson(`${API_BASE}${endpoint}?${params.toString()}`, {
    signal, onRetry, fetchImpl, maxRetries: 1, timeoutMs: 60000,
  });
}

export function parseMonthlyAggregate(json) {
  let rows = [];
  if (Array.isArray(json)) rows = json;
  else if (Array.isArray(json && json.data)) rows = json.data;
  else if (Array.isArray(json && json.results)) rows = json.results;
  else if (json && json.data && Array.isArray(json.data.buckets)) rows = json.data.buckets;
  const parsed = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const dateValue = row.created_utc ?? row.date ?? row.timestamp ?? row.month ?? row.bucket ?? row.key;
    const countValue = row.count ?? row.value ?? row.total ?? row.doc_count ?? row.aggregate;
    if (dateValue == null || countValue == null) continue;
    let date;
    if (typeof dateValue === 'number' || /^\d+(\.\d+)?$/.test(String(dateValue))) {
      const n = Number(dateValue);
      date = new Date((n > 1e12 ? n : n * 1000));
    } else date = new Date(String(dateValue));
    const count = Number(countValue);
    if (!Number.isFinite(date.getTime()) || !Number.isFinite(count)) continue;
    parsed.push({ month: date.toISOString().slice(0, 7), count });
  }
  return parsed;
}
