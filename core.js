/**
 * Reddit Reader — pure data and pagination helpers.
 * The archive API exposes timestamp filters, not a unique continuation token.
 * A stalled timestamp is therefore NOT evidence that the archive is exhausted.
 */

'use strict';

const USERNAME_RE = /^[A-Za-z0-9_-]{1,20}$/;
const ALLOWED_REDDIT_HOSTS = new Set([
  'reddit.com', 'www.reddit.com', 'old.reddit.com', 'new.reddit.com',
  'np.reddit.com', 'redd.it',
]);

function normalizeUsername(raw) {
  if (raw == null) throw new Error('Enter a Reddit username or profile URL.');
  let s = String(raw).trim();
  if (!s) throw new Error('Enter a Reddit username or profile URL.');
  if (s.startsWith('@')) s = s.slice(1).trim();

  const looksLikeUrl = /^https?:\/\//i.test(s) || /^www\./i.test(s) ||
    /^reddit\.com\//i.test(s) || /^old\.reddit\.com\//i.test(s);
  if (looksLikeUrl) {
    const urlStr = /^https?:\/\//i.test(s) ? s : 'https://' + s;
    let url;
    try { url = new URL(urlStr); } catch { throw new Error('That does not look like a valid Reddit profile URL.'); }
    const host = url.hostname.replace(/^www\./i, '').toLowerCase();
    if (!['reddit.com', 'old.reddit.com', 'new.reddit.com', 'np.reddit.com'].includes(host)) {
      throw new Error('Only Reddit profile URLs are accepted (reddit.com/user/… or /u/…).');
    }
    const match = url.pathname.match(
      /^\/(user|u)\/([A-Za-z0-9_-]{1,20})(?:\/?(?:(?:submitted|comments|about|saved|upvoted|downvoted|gilded|hidden|overview)\/?)?)?$/i
    );
    if (!match) throw new Error('Only Reddit profile URLs are accepted (reddit.com/user/… or /u/…).');
    s = match[2];
  } else {
    s = s.replace(/^u\//i, '').replace(/\/+$/, '');
    if (/\s/.test(s) || s.includes('/') || s.includes('?') || s.includes('#')) {
      throw new Error('Enter a valid Reddit username or profile URL.');
    }
  }
  if (!USERNAME_RE.test(s)) throw new Error('Username must be 1–20 characters and contain only letters, numbers, underscores, or hyphens.');
  return s;
}

function validateRedditLink(input) {
  if (input == null) return null;
  const s = String(input).trim();
  if (!s) return null;
  if (s.startsWith('/')) {
    if (s.startsWith('//') || /[\s<>"']/.test(s)) return null;
    try { return validateRedditLink(new URL(s, 'https://www.reddit.com').href); } catch { return null; }
  }
  let url;
  try { url = new URL(s); } catch { return null; }
  if (url.protocol !== 'https:' || !ALLOWED_REDDIT_HOSTS.has(url.hostname.toLowerCase())) return null;
  if (url.username || url.password || (url.port && url.port !== '443')) return null;
  return url.href;
}

function normalizeApiResponse(json) {
  if (json == null) return [];
  if (Array.isArray(json)) return json.filter((x) => x && typeof x === 'object');
  if (typeof json !== 'object') throw new Error('Unexpected archive response format.');
  if (json.data && typeof json.data === 'object' && Array.isArray(json.data.children)) {
    return json.data.children.map((c) => c && typeof c === 'object' ? c.data || c : null)
      .filter((x) => x && typeof x === 'object');
  }
  if (Array.isArray(json.data)) return json.data.filter((x) => x && typeof x === 'object');
  if (Array.isArray(json.results)) return json.results.filter((x) => x && typeof x === 'object');
  if (Object.keys(json).length === 0 || (json.data == null && json.results == null)) return [];
  throw new Error('Unexpected archive response format.');
}

function buildCandidateLink(x, kind) {
  if (!x || typeof x !== 'object') return null;
  if (x.permalink) {
    const p = String(x.permalink);
    if (p.startsWith('http') || p.startsWith('/')) return p;
  }
  if (kind === 'post' && x.id) return 'https://www.reddit.com/comments/' + String(x.id).replace(/^t3_/, '') + '/';
  if (kind === 'comment' && x.link_id && x.id) {
    const postId = String(x.link_id).replace(/^t3_/, '');
    const commentId = String(x.id).replace(/^t1_/, '');
    if (postId && commentId) return `https://www.reddit.com/comments/${postId}/_/${commentId}/`;
  }
  return null;
}

function displayTitle(x, kind) {
  if (kind === 'post') return x && x.title != null && String(x.title).trim() ? String(x.title) : '(untitled post)';
  return 'Comment in r/' + (x && x.subreddit != null ? String(x.subreddit) : 'unknown');
}
function displayBody(x, kind) {
  if (kind === 'post') {
    if (x && x.selftext != null && String(x.selftext).length) return String(x.selftext);
    if (x && x.url != null && String(x.url).length) return String(x.url);
    return '';
  }
  return x && x.body != null ? String(x.body) : '';
}
function displayScore(x) {
  const n = Number(x && x.score);
  return Number.isFinite(n) ? n + ' points' : 'Score unavailable';
}
function dateOf(x) { return Number((x && (x.created_utc || x.created)) || 0); }
function displayDate(x) {
  const t = dateOf(x);
  if (!t) return 'Date unavailable';
  try { return new Date(t * 1000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }); }
  catch { return 'Date unavailable'; }
}
function itemId(x) {
  const raw = x && (x.id || x.name || x.permalink);
  if (raw != null && String(raw)) return String(raw).replace(/^t[13]_/, '');
  // Keep a deterministic fallback for malformed archive rows without IDs.
  return JSON.stringify([x && x.author, dateOf(x), x && x.subreddit, x && (x.title || x.body || x.selftext)]);
}

function createStream() {
  return {
    items: [], cursor: null, firstLoaded: false, loading: false,
    exhausted: false, stalled: false, lastError: null, seen: new Set(),
    pages: 0, received: 0, duplicateCount: 0, boundarySkips: 0,
    oldestSeen: null, newestSeen: null, stallCount: 0,
    recoveryWindowRequests: 0, unresolvedSmallTimeWindows: 0, recoveryRequestBudgetStops: 0,
  };
}

/**
 * Merge a response page. `exhausted` is set only by an empty page.
 * A duplicate-only/non-advancing page is surfaced as `stalled` so recovery can run.
 */
function applyPageToStream(stream, rows, kind) {
  const page = Array.isArray(rows) ? rows : [];
  let added = 0;
  let oldest = Infinity;
  let newest = 0;
  stream.pages += 1;
  stream.received += page.length;

  for (const x of page) {
    if (!x || typeof x !== 'object') continue;
    const t = dateOf(x);
    if (t > 0) { oldest = Math.min(oldest, t); newest = Math.max(newest, t); }
    const key = kind + ':' + itemId(x);
    if (stream.seen.has(key)) { stream.duplicateCount += 1; continue; }
    stream.seen.add(key);
    stream.items.push({ ...x, __kind: kind });
    added += 1;
  }

  stream.firstLoaded = true;
  stream.lastError = null;
  if (newest > 0) stream.newestSeen = stream.newestSeen == null ? newest : Math.max(stream.newestSeen, newest);
  if (Number.isFinite(oldest)) stream.oldestSeen = stream.oldestSeen == null ? oldest : Math.min(stream.oldestSeen, oldest);

  if (page.length === 0) {
    stream.exhausted = true;
    stream.stalled = false;
    return { added, exhaustedNow: true, stalled: false, cursorAdvanced: false };
  }
  if (!Number.isFinite(oldest)) {
    stream.stalled = true;
    return { added, exhaustedNow: false, stalled: true, cursorAdvanced: false, reason: 'missing-timestamps' };
  }

  const previous = stream.cursor;
  if (previous == null || oldest < previous) {
    stream.cursor = oldest;
    stream.stalled = false;
    return { added, exhaustedNow: false, stalled: false, cursorAdvanced: true };
  }

  // A page can contain only duplicates yet still include an older timestamp in a
  // subsequent request. Do not call it complete; report a pagination stall.
  stream.stalled = true;
  return { added, exhaustedNow: false, stalled: true, cursorAdvanced: false, reason: 'non-advancing-timestamp' };
}

function filterAndSort(list, opts = {}) {
  let a = Array.isArray(list) ? [...list] : [];
  const kind = opts.kind || 'all';
  if (kind === 'post') a = a.filter((x) => x.__kind === 'post');
  else if (kind === 'comment') a = a.filter((x) => x.__kind === 'comment');
  const q = (opts.filter || '').trim().toLowerCase();
  if (q) {
    const words = q.split(/\s+/);
    a = a.filter((x) => {
      const text = [x.title, x.selftext, x.body, x.subreddit, x.author, x.url].join(' ').toLowerCase();
      return words.every((word) => text.includes(word));
    });
  }
  const sort = opts.sort || 'newest';
  a.sort((x, y) => sort === 'oldest' ? dateOf(x) - dateOf(y) : sort === 'score' ? Number(y.score || 0) - Number(x.score || 0) : dateOf(y) - dateOf(x));
  return a;
}
function sanitizeFilenamePart(user) {
  const s = String(user || 'user').replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 20);
  return s || 'user';
}
function guardCsvFormula(value) {
  if (value === '' || value == null) return '';
  const s = String(value);
  return /^[\s\uFEFF\u200B\u0000-\u001F]*[=+\-@]/.test(s) ? "'" + s : s;
}
function csvEscape(value) {
  if (value == null) return '';
  const s = guardCsvFormula(String(value));
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function buildJsonExport(records, username, viewKind) {
  return { exported_at: new Date().toISOString(), source: 'Reddit Reader (public archive)', username: username || null, view: viewKind, count: records.length,
    records: records.map((x) => { const { __kind, ...rest } = x; return { type: __kind || null, ...rest }; }) };
}
function buildCsvExport(records) {
  const headers = ['type','id','author','subreddit','title','body','created_utc','score','permalink','url','sources'];
  const lines = [headers.join(',')];
  for (const x of records) {
    const kind = x.__kind || '';
    const body = kind === 'post' ? (x.selftext != null ? String(x.selftext) : '') : (x.body != null ? String(x.body) : '');
    const title = kind === 'post' && x.title != null ? String(x.title) : '';
    lines.push([kind, x.id, x.author, x.subreddit, title, body, x.created_utc != null ? x.created_utc : x.created, x.score, x.permalink, x.url, (x.__sources || []).join('; ')].map(csvEscape).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}
function exportFilename(username, viewKind, format) {
  const view = viewKind === 'post' ? 'posts' : viewKind === 'comment' ? 'comments' : 'all-activity';
  return `reddit-reader-${sanitizeFilenamePart(username)}-${view}.${format === 'csv' ? 'csv' : 'json'}`;
}
function streamSnapshot(stream) {
  return {
    cursor: stream.cursor, firstLoaded: stream.firstLoaded, exhausted: stream.exhausted,
    stalled: stream.stalled, lastError: stream.lastError, pages: stream.pages,
    received: stream.received, duplicateCount: stream.duplicateCount,
    boundarySkips: stream.boundarySkips, oldestSeen: stream.oldestSeen,
    newestSeen: stream.newestSeen, stallCount: stream.stallCount || 0,
    recoveryWindowRequests: stream.recoveryWindowRequests || 0,
    unresolvedSmallTimeWindows: stream.unresolvedSmallTimeWindows || 0,
    recoveryRequestBudgetStops: stream.recoveryRequestBudgetStops || 0,
  };
}
function restoreStream(snapshot, rows, kind) {
  const stream = createStream();
  if (snapshot && typeof snapshot === 'object') {
    for (const key of ['cursor','firstLoaded','exhausted','stalled','lastError','pages','received','duplicateCount','boundarySkips','oldestSeen','newestSeen','stallCount','recoveryWindowRequests','unresolvedSmallTimeWindows','recoveryRequestBudgetStops']) {
      if (Object.prototype.hasOwnProperty.call(snapshot, key)) stream[key] = snapshot[key];
    }
  }
  stream.items = (Array.isArray(rows) ? rows : []).map((x) => ({ ...x, __kind: kind }));
  stream.seen = new Set(stream.items.map((x) => kind + ':' + itemId(x)));
  return stream;
}

export {
  USERNAME_RE, ALLOWED_REDDIT_HOSTS, normalizeUsername, validateRedditLink,
  normalizeApiResponse, buildCandidateLink, displayTitle, displayBody,
  displayScore, displayDate, itemId, dateOf, createStream, applyPageToStream,
  filterAndSort, sanitizeFilenamePart, guardCsvFormula, csvEscape,
  buildJsonExport, buildCsvExport, exportFilename, streamSnapshot, restoreStream,
};
