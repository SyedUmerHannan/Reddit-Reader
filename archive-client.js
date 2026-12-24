/** Network clients for Reddit Reader 3.1. */

import { normalizeApiResponse } from './core.js';

export const ARCTIC_API = 'https://arctic-shift.photon-reddit.com/api';
export const PULLPUSH_API = 'https://api.pullpush.io';
export const POST_FIELDS = 'id,author,subreddit,created_utc,score,title,selftext,url,num_comments,over_18,spoiler,link_flair_text';
export const COMMENT_FIELDS = 'id,author,subreddit,created_utc,score,body,link_id,parent_id';

function makeAbortError() {
  const error = new Error('Request cancelled.');
  error.name = 'AbortError';
  return error;
}

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(makeAbortError());
    const timer = setTimeout(() => { cleanup(); resolve(); }, Math.max(0, ms));
    const onAbort = () => { clearTimeout(timer); cleanup(); reject(makeAbortError()); };
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function rateLimitDelay(response, attempt) {
  const get = (name) => Number(response.headers?.get?.(name));
  const retryAfter = get('Retry-After');
  const resetSeconds = get('X-RateLimit-Reset');
  const resetAt = get('X-RateLimit-Reset-At');
  if (Number.isFinite(retryAfter) && retryAfter > 0) return Math.min(retryAfter * 1000, 180000);
  if (Number.isFinite(resetSeconds) && resetSeconds > 0) return Math.min(resetSeconds * 1000, 180000);
  if (Number.isFinite(resetAt) && resetAt > 0) {
    const ms = resetAt > 1e12 ? resetAt - Date.now() : resetAt * 1000 - Date.now();
    if (ms > 0) return Math.min(ms, 180000);
  }
  return Math.min(1500 * (2 ** attempt), 30000);
}

function timeoutSignal(parentSignal, timeoutMs) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error('Request timed out.')), timeoutMs);
  const parentAbort = () => controller.abort(parentSignal?.reason || makeAbortError());
  if (parentSignal) {
    if (parentSignal.aborted) parentAbort();
    else parentSignal.addEventListener('abort', parentAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timeout);
      parentSignal?.removeEventListener('abort', parentAbort);
    },
  };
}

async function readBody(response) {
  if (typeof response.text === 'function') {
    const raw = await response.text();
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { return raw; }
  }
  if (typeof response.json === 'function') {
    try { return await response.json(); } catch { return null; }
  }
  return null;
}

function messageFromBody(body) {
  if (typeof body === 'string') return body.trim().slice(0, 500);
  if (body && typeof body === 'object') {
    return String(body.error || body.message || body.detail || body.reason || JSON.stringify(body)).slice(0, 500);
  }
  return '';
}

export async function requestJson(url, {
  signal, fetchImpl = globalThis.fetch, maxRetries = 3, timeoutMs = 45000,
  onRetry = () => {},
} = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('Fetch is unavailable in this browser.');
  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (signal?.aborted) throw makeAbortError();
    const timed = timeoutSignal(signal, timeoutMs);
    try {
      const response = await fetchImpl(url, {
        headers: { Accept: 'application/json' },
        signal: timed.signal,
      });
      const body = await readBody(response);
      if (!response.ok) {
        const detail = messageFromBody(body);
        const error = new Error(`HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
        error.status = response.status;
        error.detail = detail;
        error.retryDelay = response.status === 429 ? rateLimitDelay(response, attempt) : null;
        throw error;
      }
      if (typeof body === 'string') throw new Error(`Archive returned non-JSON data: ${body.slice(0, 160)}`);
      if (body == null) throw new Error('Archive returned an empty response.');
      return body;
    } catch (error) {
      lastError = error;
      if (signal?.aborted) throw makeAbortError();
      const retryable = error.name === 'AbortError' || error.status === 429 || error.status >= 500 || !('status' in error);
      if (!retryable || attempt >= maxRetries) {
        if (error.name === 'AbortError') throw new Error('Request timed out.');
        if (error.status) throw new Error(`Request failed (${error.status})${error.detail ? `: ${error.detail}` : ''}`);
        throw new Error(error.message || 'Could not reach the archive service.');
      }
      const delay = error.retryDelay || Math.min(700 * (2 ** attempt) + Math.random() * 250, 15000);
      onRetry({ attempt: attempt + 1, maxRetries, delay, status: error.status || null, message: error.message });
      await wait(delay, signal);
    } finally {
      timed.cleanup();
    }
  }
  throw lastError || new Error('Archive request failed.');
}

export function rowsFromResponse(json) {
  if (Array.isArray(json)) return json.filter((x) => x && typeof x === 'object');
  if (Array.isArray(json?.data)) return json.data.filter((x) => x && typeof x === 'object');
  if (Array.isArray(json?.results)) return json.results.filter((x) => x && typeof x === 'object');
  return normalizeApiResponse(json);
}

/**
 * Fast-mode transport intentionally mirrors the original working Reddit Reader
 * implementation: a plain GET, no fields projection, no timeout wrapper, and
 * no retry middleware. This keeps the quick path as small as possible and
 * avoids coupling it to the more complex Full-mode client.
 */
export async function fetchFastArcticPage({ kind, author, signal, fetchImpl = globalThis.fetch }) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('Fetch is unavailable in this browser.');
  }
  const endpoint = kind === 'post' ? '/posts/search' : '/comments/search';
  const params = new URLSearchParams({
    author,
    limit: '100',
    sort: 'desc',
  });
  const url = `${ARCTIC_API}${endpoint}?${params}`;

  let response;
  try {
    // Match the original Reddit Reader request shape exactly.
    const init = { headers: { Accept: 'application/json' } };
    if (signal) init.signal = signal;
    response = await fetchImpl(url, init);
  } catch (error) {
    const detail = error?.message || 'The browser blocked or could not complete the request.';
    const wrapped = new Error(
      `Could not reach Arctic Shift for ${kind}s. Browser network/CORS failure: ${detail}. ` +
      `Check whether this endpoint opens directly: ${url}`
    );
    wrapped.cause = error;
    wrapped.url = url;
    throw wrapped;
  }

  const raw = await response.text();
  let json = null;
  if (raw) {
    try { json = JSON.parse(raw); }
    catch {
      throw new Error(`Arctic Shift returned non-JSON data for ${kind}s (HTTP ${response.status}): ${raw.slice(0, 240)}`);
    }
  }
  if (!response.ok) {
    const detail = messageFromBody(json) || raw.slice(0, 300);
    const error = new Error(`Arctic Shift ${kind} request failed (HTTP ${response.status})${detail ? `: ${detail}` : ''}`);
    error.status = response.status;
    throw error;
  }
  if (json == null) throw new Error(`Arctic Shift returned an empty ${kind} response.`);
  return rowsFromResponse(json);
}

export function classifySourceError(error) {
  const message = String(error?.message || error || 'Unknown source error');
  if (/failed to fetch|network|cors|dns|name not resolved|connection|could not reach|timed out|timeout/i.test(message)) return 'network-or-cors';
  const status = Number(error?.status || message.match(/HTTP\s*(\d{3})/i)?.[1] || message.match(/\((\d{3})\)/)?.[1]);
  if (status === 429) return 'rate-limited';
  if (status >= 500) return 'server-error';
  if (status >= 400) return 'http-error';
  return 'unknown-error';
}

export async function fetchArcticPage({ kind, author, after = null, before = null, sort = 'desc', subreddit = null, limit = 'auto', signal, onRetry, fetchImpl }) {
  const endpoint = kind === 'post' ? '/posts/search' : '/comments/search';
  const params = new URLSearchParams({
    author,
    limit: String(limit),
    sort,
    fields: kind === 'post' ? POST_FIELDS : COMMENT_FIELDS,
  });
  if (after != null) params.set('after', String(Math.floor(after)));
  if (before != null) params.set('before', String(Math.ceil(before)));
  if (subreddit) params.set('subreddit', subreddit);
  const json = await requestJson(`${ARCTIC_API}${endpoint}?${params}`, { signal, onRetry, fetchImpl });
  return rowsFromResponse(json);
}

export async function fetchPullPushPage({ kind, author, after = null, before = null, sort = 'desc', subreddit = null, excludeIds = [], signal, fetchImpl, maxRetries = 1, onRetry }) {
  // PullPush's documented legacy routes are /topic for submissions and /comment for comments.
  // exclude_ids allows a caller to advance across multiple records sharing the same
  // inclusive timestamp boundary without skipping the remaining IDs at that second.
  const endpoint = kind === 'post' ? '/topic' : '/comment';
  const params = new URLSearchParams({ author, size: '100', sort, sort_type: 'created_utc' });
  if (after != null) params.set('after', String(Math.floor(after)));
  if (before != null) params.set('before', String(Math.ceil(before)));
  if (subreddit) params.set('subreddit', subreddit);
  const excluded = [...new Set((Array.isArray(excludeIds) ? excludeIds : String(excludeIds || '').split(',')).map((id) => String(id).trim()).filter(Boolean))];
  if (excluded.length) params.set('exclude_ids', excluded.join(','));
  const json = await requestJson(`${PULLPUSH_API}${endpoint}?${params}`, {
    signal, fetchImpl, maxRetries, onRetry, timeoutMs: 30000,
  });
  return rowsFromResponse(json);
}

function firstRecord(json) {
  const rows = rowsFromResponse(json);
  if (rows.length) return rows[0];
  if (json && typeof json === 'object' && !Array.isArray(json)) return json;
  return null;
}

function asNumber(...values) {
  for (const value of values) {
    if (value == null || value === '') continue;
    const number = Number(value);
    if (Number.isFinite(number)) return number;
  }
  return null;
}

function asEpoch(...values) {
  for (const value of values) {
    if (value == null || value === '') continue;
    const number = Number(value);
    if (Number.isFinite(number) && number > 0) return Math.floor(number > 1e12 ? number / 1000 : number);
    const parsed = Date.parse(String(value));
    if (Number.isFinite(parsed)) return Math.floor(parsed / 1000);
  }
  return null;
}

export function parseUserMetadata(json) {
  const row = firstRecord(json);
  if (!row) return null;
  const meta = row._meta || row.meta || json?._meta || {};
  return {
    author: row.author || row.name || null,
    indexedPosts: asNumber(meta.num_posts, row.num_posts),
    indexedComments: asNumber(meta.num_comments, row.num_comments),
    earliestPostUtc: asEpoch(meta.earliest_post_at, row.earliest_post_at),
    earliestCommentUtc: asEpoch(meta.earliest_comment_at, row.earliest_comment_at),
    latestPostUtc: asEpoch(meta.latest_post_at, row.latest_post_at),
    latestCommentUtc: asEpoch(meta.latest_comment_at, row.latest_comment_at),
    sourceUpdatedAt: asEpoch(meta.updated_at, row.updated_at),
    freshness: 'Provider index may be stale.',
  };
}

export async function fetchUserMetadata({ author, signal, onRetry, fetchImpl }) {
  const params = new URLSearchParams({ author, limit: '1' });
  const json = await requestJson(`${ARCTIC_API}/users/search?${params}`, {
    signal, onRetry, fetchImpl, maxRetries: 1, timeoutMs: 25000,
  });
  return parseUserMetadata(json);
}

export function parseSubredditInteractions(json) {
  let rows = [];
  const bucketCandidates = [
    json?.data?.aggregations?.subreddit?.buckets,
    json?.aggregations?.subreddit?.buckets,
    json?.data?.buckets,
    json?.buckets,
    json?.data,
    json?.results,
  ];
  for (const candidate of bucketCandidates) {
    if (Array.isArray(candidate)) { rows = candidate; break; }
  }
  if (!rows.length && json?.data && typeof json.data === 'object') {
    if (json.data.subreddit || json.data.display_name || json.data.key) rows = [json.data];
    else rows = Object.entries(json.data).map(([subreddit, value]) => ({
      subreddit, count: typeof value === 'object' ? (value.count ?? value.value ?? value.doc_count) : value,
    }));
  } else if (!rows.length && (json?.subreddit || json?.display_name || json?.key)) rows = [json];
  const parsed = [];
  for (const row of rows) {
    const name = String(row.subreddit || row.display_name || row.name || row.key || '').replace(/^r\//i, '').trim();
    if (!name) continue;
    const count = asNumber(row.count, row.interactions, row.total, row.value, row.num_interactions, row.doc_count) ?? 0;
    parsed.push({ subreddit: name, count });
  }
  const byName = new Map();
  for (const row of parsed) {
    const key = row.subreddit.toLowerCase();
    const previous = byName.get(key);
    if (!previous || row.count > previous.count) byName.set(key, row);
  }
  return [...byName.values()].sort((a, b) => b.count - a.count);
}

export async function fetchUserSubreddits({ author, after = null, before = null, signal, onRetry, fetchImpl }) {
  const params = new URLSearchParams({ author, limit: '1000' });
  if (after != null) params.set('after', String(Math.floor(after)));
  if (before != null) params.set('before', String(Math.ceil(before)));
  const json = await requestJson(`${ARCTIC_API}/users/interactions/subreddits?${params}`, {
    signal, onRetry, fetchImpl, maxRetries: 1, timeoutMs: 45000,
  });
  return parseSubredditInteractions(json);
}

export async function fetchYearlyAggregate({ kind, author, after = null, before = null, signal, onRetry, fetchImpl }) {
  const endpoint = kind === 'post' ? '/posts/search/aggregate' : '/comments/search/aggregate';
  const params = new URLSearchParams({ author, aggregate: 'created_utc', frequency: 'year' });
  if (after != null) params.set('after', String(Math.floor(after)));
  if (before != null) params.set('before', String(Math.ceil(before)));
  return requestJson(`${ARCTIC_API}${endpoint}?${params}`, {
    signal, onRetry, fetchImpl, maxRetries: 1, timeoutMs: 60000,
  });
}

export function parseYearlyAggregate(json) {
  // Arctic Shift's aggregation response is Elasticsearch-style:
  // data.aggregations.created_utc.buckets[{ key, key_as_string, doc_count }].
  const candidates = [
    json?.data?.aggregations?.created_utc?.buckets,
    json?.aggregations?.created_utc?.buckets,
    json?.data?.created_utc?.buckets,
    json?.created_utc?.buckets,
    json?.data?.buckets,
    json?.buckets,
    json?.data,
    json?.results,
  ];
  let rows = [];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) { rows = candidate; break; }
  }
  const bucketToYear = (row) => {
    const rawDate = row.key_as_string ?? row.created_utc ?? row.date ?? row.timestamp ?? row.year ?? row.key;
    const count = asNumber(row.count, row.value, row.total, row.doc_count, row.aggregate);
    if (rawDate == null || count == null) return null;
    let date;
    if (typeof rawDate === 'number' || /^\d+(\.\d+)?$/.test(String(rawDate))) {
      const n = Number(rawDate);
      // Elasticsearch date histogram keys are milliseconds, while plain UTC timestamps are seconds.
      date = new Date(n > 1e12 ? n : n * 1000);
    } else {
      const text = String(rawDate);
      const yearOnly = /^\d{4}$/.test(text);
      date = yearOnly ? new Date(Date.UTC(Number(text), 0, 1)) : new Date(text);
    }
    if (!Number.isFinite(date.getTime())) return null;
    let year = date.getUTCFullYear();
    // The live Arctic Shift `frequency=year` response represents local
    // midnight at Jan 1 as the previous UTC date at 23:00 (for example,
    // 2005-12-31T23:00:00.000Z is the 2006 bucket). Avoid shifting these
    // year-boundary buckets into the preceding year.
    if (typeof rawDate === 'string'
        && date.getUTCMonth() === 11
        && date.getUTCDate() === 31
        && date.getUTCHours() >= 22) {
      year += 1;
    }
    return { year, count };
  };
  if (rows.length) return rows.map(bucketToYear).filter(Boolean);
  if (Array.isArray(json)) return json.map(bucketToYear).filter(Boolean);
  if (json?.data && typeof json.data === 'object') {
    const one = bucketToYear(json.data);
    return one ? [one] : [];
  }
  return [];
}
