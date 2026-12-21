/** Reddit Reader — minimalist archive explorer with resumable full-history retrieval. */

'use strict';

import {
  normalizeUsername, validateRedditLink, buildCandidateLink, displayTitle,
  displayBody, displayScore, displayDate, createStream, applyPageToStream,
  filterAndSort, buildJsonExport, buildCsvExport, exportFilename,
  streamSnapshot, restoreStream, dateOf, itemId,
} from './core.js';
import { fetchArchivePage, recoverSaturatedWindow, fetchUserMetadata, fetchMonthlyAggregate, parseMonthlyAggregate } from './archive-client.js';
import { loadProfile, saveProfileState, saveRecords } from './storage.js';

const $ = (id) => document.getElementById(id);
const PACE_MS = 450;
const MAX_PAGES_PER_STREAM = 5000;
const RENDER_PAGE_SIZE = 200;

const state = {
  user: '', kind: 'all', posts: createStream(), comments: createStream(),
  searchAttempted: false, scanRunning: false, scanPaused: false,
  scanController: null, scanCancelled: false, storageAvailable: true,
  storageWarning: '', coverage: null, profileMetadata: null, renderLimit: RENDER_PAGE_SIZE,
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}
function streamFor(kind) { return kind === 'post' ? state.posts : state.comments; }
function anyLoading() { return state.posts.loading || state.comments.loading; }
function activeKinds() { return state.kind === 'post' ? ['post'] : state.kind === 'comment' ? ['comment'] : ['post', 'comment']; }
function wait(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function updateStatus(text) {
  $('status').textContent = text || '';
}

function diagnosticsForStream(stream) {
  return {
    records: stream.items.length,
    pages: stream.pages,
    apiRowsReceived: stream.received,
    duplicateRows: stream.duplicateCount,
    oldestRetrievedUtc: stream.oldestSeen,
    newestRetrievedUtc: stream.newestSeen,
    nextBeforeCursor: stream.cursor,
    exhausted: stream.exhausted,
    stalled: stream.stalled,
    boundarySecondSkips: stream.boundarySkips,
    recoveryWindowRequests: stream.recoveryWindowRequests || 0,
    unresolvedSmallTimeWindows: stream.unresolvedSmallTimeWindows || 0,
    recoveryRequestBudgetStops: stream.recoveryRequestBudgetStops || 0,
    lastError: stream.lastError,
  };
}

async function persistState(kind, newRows = []) {
  if (!state.storageAvailable || !state.user) return;
  try {
    if (newRows.length) await saveRecords(state.user, kind, newRows);
    await saveProfileState(state.user, {
      posts: streamSnapshot(state.posts),
      comments: streamSnapshot(state.comments),
      profileMetadata: state.profileMetadata,
      scanVersion: 2,
    });
    state.storageWarning = '';
  } catch (error) {
    state.storageAvailable = false;
    state.storageWarning = 'Local checkpoint storage failed. Current results remain available until this tab closes.';
    console.warn('[Reddit Reader] Checkpoint storage failed', error);
  }
}

async function fetchPage(kind, cursor, signal) {
  return fetchArchivePage({
    kind, author: state.user, before: cursor, signal,
    onRetry: ({ attempt, maxRetries, delay, status }) => {
      updateStatus(`${kind === 'post' ? 'Posts' : 'Comments'} request retry ${attempt}/${maxRetries}${status ? ` (HTTP ${status})` : ''}; waiting ${(delay / 1000).toFixed(1)}s…`);
    },
  });
}

/** Fetch and merge exactly one page. Timestamp stalls are recoverable, not exhaustion. */
async function loadStream(kind, { initial = false, signal = null } = {}) {
  const stream = streamFor(kind);
  if (stream.loading || stream.exhausted) return { added: 0, error: null, exhausted: stream.exhausted };
  stream.loading = true;
  stream.lastError = null;
  render();
  try {
    const cursor = initial ? null : stream.cursor;
    let rows = await fetchPage(kind, cursor, signal);
    // `limit=auto` is variable (100–1000). When the response reaches the
    // documented minimum auto batch size, recursively split its observed time
    // span. This catches additional records hidden behind a dense date window.
    if (rows.length >= 100) {
      const timestamps = rows.map(dateOf).filter((value) => value > 0);
      if (timestamps.length) {
        const low = Math.max(0, Math.min(...timestamps) - 1);
        const high = Math.max(...timestamps) + 1;
        if (high - low > 1) {
          const recovery = await recoverSaturatedWindow({
            kind, author: state.user, after: low, before: high, signal,
            onRetry: ({ attempt, maxRetries, delay, status }) => updateStatus(`${kind === 'post' ? 'Posts' : 'Comments'} recovery retry ${attempt}/${maxRetries}${status ? ` (HTTP ${status})` : ''}; waiting ${(delay / 1000).toFixed(1)}s…`),
            onProgress: ({ requests, after, before }) => updateStatus(`Recovering dense ${kind} date window (${requests} subqueries; ${new Date(after * 1000).toISOString()} to ${new Date(before * 1000).toISOString()})…`),
          });
          stream.recoveryWindowRequests = (stream.recoveryWindowRequests || 0) + recovery.requests;
          stream.unresolvedSmallTimeWindows = (stream.unresolvedSmallTimeWindows || 0) + recovery.unresolvedSmallTimeLeaves;
        if (recovery.truncatedByRequestBudget) stream.recoveryRequestBudgetStops = (stream.recoveryRequestBudgetStops || 0) + 1;
          const merged = new Map();
          for (const row of [...rows, ...recovery.rows]) merged.set(kind + ':' + itemId(row), row);
          rows = [...merged.values()].sort((a, b) => dateOf(b) - dateOf(a));
        }
      }
    }
    const result = applyPageToStream(stream, rows, kind);
    const newRows = result.added ? stream.items.slice(-result.added).map(({ __kind, ...x }) => x) : [];
    await persistState(kind, newRows);

    // The provider only documents timestamp filtering, not a unique item cursor.
    // After two non-advancing pages, stop and expose a manual one-second recovery.
    if (result.stalled) {
      stream.stallCount = (stream.stallCount || 0) + 1;
      if (stream.stallCount <= 1 && stream.cursor != null && stream.cursor > 0) {
        // Recover a narrow boundary window before moving past the second.
        const boundary = stream.cursor;
        const recovery = await recoverSaturatedWindow({
          kind, author: state.user, after: Math.max(0, boundary - 1), before: boundary + 1,
          signal,
          onRetry: ({ delay }) => updateStatus(`Boundary recovery retry; waiting ${(delay / 1000).toFixed(1)}s…`),
        });
        stream.recoveryWindowRequests = (stream.recoveryWindowRequests || 0) + recovery.requests;
        stream.unresolvedSmallTimeWindows = (stream.unresolvedSmallTimeWindows || 0) + recovery.unresolvedSmallTimeLeaves;
        if (recovery.truncatedByRequestBudget) stream.recoveryRequestBudgetStops = (stream.recoveryRequestBudgetStops || 0) + 1;
        let boundaryAdded = 0;
        for (const row of recovery.rows) {
          const key = kind + ':' + itemId(row);
          if (!stream.seen.has(key)) {
            stream.seen.add(key);
            stream.items.push({ ...row, __kind: kind });
            boundaryAdded += 1;
          }
        }
        if (boundaryAdded) {
          stream.received += recovery.rows.length;
          const recoveredTimes = recovery.rows.map(dateOf).filter((t) => t > 0);
          if (recoveredTimes.length) {
            stream.oldestSeen = stream.oldestSeen == null ? Math.min(...recoveredTimes) : Math.min(stream.oldestSeen, ...recoveredTimes);
            stream.newestSeen = stream.newestSeen == null ? Math.max(...recoveredTimes) : Math.max(stream.newestSeen, ...recoveredTimes);
          }
          await persistState(kind, recovery.rows);
          const older = recovery.rows.map(dateOf).filter((t) => t > 0 && t < boundary);
          if (older.length) stream.cursor = Math.min(...older);
        }
        stream.cursor = Math.max(0, stream.cursor - 1);
        stream.boundarySkips += 1;
        stream.stalled = false;
        await persistState(kind, []);
        return { added: result.added, error: null, recovered: true, exhausted: false };
      }
      stream.stalled = true;
    } else if (result.cursorAdvanced) {
      stream.stallCount = 0;
    }
    return { added: result.added, error: null, exhausted: stream.exhausted, stalled: stream.stalled };
  } catch (error) {
    if (error && error.name === 'AbortError') return { added: 0, error: 'Cancelled.', cancelled: true };
    const message = error && error.message ? error.message : 'Archive request failed.';
    stream.lastError = message;
    stream.firstLoaded = true;
    await persistState(kind, []);
    console.error('[Reddit Reader]', kind, error);
    return { added: 0, error: message };
  } finally {
    stream.loading = false;
    render();
  }
}

function mergedView() {
  return filterAndSort([...state.posts.items, ...state.comments.items], {
    kind: state.kind,
    filter: $('filterText') ? $('filterText').value : '',
    sort: $('sort') ? $('sort').value : 'newest',
  });
}

function createCard(x) {
  const kind = x.__kind;
  const title = displayTitle(x, kind);
  const body = displayBody(x, kind);
  const card = el('article', 'item');
  const head = el('div', 'itemhead');
  head.append(el('span', 'kind', kind === 'post' ? 'Post' : 'Comment'));
  head.append(el('span', 'sub', 'r/' + (x.subreddit != null ? String(x.subreddit) : 'unknown')));
  head.append(el('span', null, '·'));
  head.append(el('span', null, displayDate(x)));
  card.append(head, el('h3', null, title));
  card.append(body ? el('div', 'body', body) : el('div', 'body quiet', 'No text content available.'));
  const foot = el('div', 'itemfoot');
  foot.append(el('span', null, displayScore(x)));
  const href = validateRedditLink(buildCandidateLink(x, kind));
  if (href) {
    const a = el('a', null, 'Open on Reddit ↗');
    a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer'; foot.append(a);
  }
  if (body.length > 260) {
    const btn = el('button', 'tab expand', 'Expand text');
    btn.type = 'button';
    btn.addEventListener('click', () => {
      const bodyNode = card.querySelector('.body');
      const open = bodyNode.classList.toggle('expanded');
      btn.textContent = open ? 'Collapse text' : 'Expand text';
    });
    foot.append(btn);
  }
  card.append(foot);
  return card;
}

function emptyStateMessage() {
  const p = state.posts, c = state.comments;
  const anyItems = p.items.length + c.items.length > 0;
  const anyFailed = p.lastError || c.lastError;
  const filterActive = ($('filterText') && $('filterText').value.trim()) || state.kind !== 'all';
  if (!state.searchAttempted) return 'Search for a username to begin.';
  if (!anyItems && anyFailed) return 'Could not load archive data. See the status message above and retry.';
  if (!anyItems && p.firstLoaded && c.firstLoaded) return 'No archived posts or comments were returned for this username.';
  if (anyItems && filterActive) return 'No matching items for the current filter or tab. Try another filter or view.';
  return 'No results to show yet.';
}

function progressText() {
  const p = state.posts, c = state.comments;
  return `Posts ${p.items.length.toLocaleString()} · ${p.pages} pages; comments ${c.items.length.toLocaleString()} · ${c.pages} pages`;
}

function statusMessage(loadResults) {
  const p = state.posts, c = state.comments;
  const parts = [];
  if (loadResults) {
    for (const [key, label] of [['post', 'Posts'], ['comment', 'Comments']]) {
      const result = loadResults[key];
      if (result && result.error && result.error !== 'Cancelled.') parts.push(`${label}: ${result.error}`);
    }
    const added = (loadResults.post?.added || 0) + (loadResults.comment?.added || 0);
    if (added) parts.push(`Loaded ${added} new item${added === 1 ? '' : 's'}.`);
    if (!parts.length) parts.push('Page checked.');
  }
  if (anyLoading() && !state.scanRunning) parts.push('Loading archive data…');
  if (state.scanRunning) parts.push(`Full-history retrieval running. ${progressText()}.`);
  if (p.stalled || c.stalled) parts.push('A timestamp cursor is stalled. The affected stream is not marked complete; use “Skip stalled timestamp” to attempt recovery.');
  if (p.exhausted && c.exhausted && state.searchAttempted) parts.push('The archive returned empty pages for both streams. This only means the queried archive ranges are exhausted, not that the Reddit account has no other activity.');
  if (state.storageWarning) parts.push(state.storageWarning);
  if (state.coverage && state.coverage.summary) parts.push(state.coverage.summary);
  return parts.join(' ');
}

function canLoadMore() {
  if (anyLoading() || !state.searchAttempted || state.scanRunning) return false;
  return activeKinds().some((kind) => {
    const s = streamFor(kind);
    return !s.exhausted || !!s.lastError || s.stalled;
  });
}

function updateControls(totalVisibleRecords = null) {
  const busy = anyLoading() || state.scanRunning;
  $('searchBtn').disabled = busy;
  $('loadMore').disabled = !canLoadMore();
  $('loadMore').textContent = state.posts.stalled || state.comments.stalled ? 'Continue past stalled timestamp' : 'Load older activity';
  $('fullScan').disabled = !state.searchAttempted || (anyLoading() && !state.scanRunning);
  $('fullScan').textContent = state.scanRunning ? 'Pause full scan' : 'Load full available history';
  $('cancelScan').classList.toggle('hidden', !state.scanRunning);
  $('skipStalled').classList.toggle('hidden', !(state.posts.stalled || state.comments.stalled));
  $('loadRow').classList.toggle('hidden', !state.searchAttempted);
  const hasExport = (totalVisibleRecords == null ? mergedView().length : totalVisibleRecords) > 0;
  $('exportJson').disabled = !hasExport || busy;
  $('exportCsv').disabled = !hasExport || busy;
  $('exportDiagnostics').disabled = !state.searchAttempted || busy;
  $('coverageCheck').disabled = !state.searchAttempted || busy;
}

function render(loadResults) {
  $('postCount').textContent = state.posts.items.length.toLocaleString();
  $('commentCount').textContent = state.comments.items.length.toLocaleString();
  $('totalCount').textContent = (state.posts.items.length + state.comments.items.length).toLocaleString();
  $('retrievalProgress').textContent = progressText();
  $('archiveMetadata').textContent = state.profileMetadata ? `Provider index (may be stale): ${state.profileMetadata.indexedPosts == null ? 'posts n/a' : state.profileMetadata.indexedPosts.toLocaleString() + ' posts'} · ${state.profileMetadata.indexedComments == null ? 'comments n/a' : state.profileMetadata.indexedComments.toLocaleString() + ' comments'} · Retrieved: ${state.posts.items.length.toLocaleString()} posts / ${state.comments.items.length.toLocaleString()} comments` : '';
  const results = $('results');
  results.replaceChildren();
  const allItems = mergedView();
  const items = allItems.slice(0, state.renderLimit);
  if (!items.length) results.append(el('div', 'empty', emptyStateMessage()));
  else {
    const fragment = document.createDocumentFragment();
    for (const item of items) {
      try { fragment.append(createCard(item)); }
      catch (error) { console.warn('[Reddit Reader] Skipping malformed record', error); }
    }
    results.append(fragment);
    if (allItems.length > items.length) {
      const more = el('button', 'show-more', `Show next ${Math.min(RENDER_PAGE_SIZE, allItems.length - items.length).toLocaleString()} of ${(allItems.length - items.length).toLocaleString()} remaining loaded records`);
      more.type = 'button';
      more.addEventListener('click', () => { state.renderLimit += RENDER_PAGE_SIZE; render(); });
      results.append(more);
    }
  }
  const status = statusMessage(loadResults);
  if (status) updateStatus(status);
  updateControls(allItems.length);
}

function restoreCheckpointData(username, saved) {
  if (!saved || !saved.profile) return false;
  const meta = saved.profile;
  state.posts = restoreStream(meta.posts, saved.posts, 'post');
  state.comments = restoreStream(meta.comments, saved.comments, 'comment');
  state.profileMetadata = meta.profileMetadata || null;
  return true;
}

async function search(reset) {
  if (anyLoading() || state.scanRunning) return;
  if (reset) {
    try { state.user = normalizeUsername($('username').value); }
    catch (error) { updateStatus(error.message || 'Invalid username.'); return; }
    state.posts = createStream();
    state.comments = createStream();
    state.renderLimit = RENDER_PAGE_SIZE;
    state.searchAttempted = false;
    state.coverage = null;
    state.profileMetadata = null;
    state.storageAvailable = true;
    state.storageWarning = '';
    $('profileName').textContent = 'u/' + state.user;
    $('profile').style.display = 'block';
    $('toolbar').style.display = 'flex';
    history.replaceState(null, '', '#' + encodeURIComponent(state.user));
    updateStatus('Checking for a saved retrieval checkpoint…');

    try {
      const saved = await loadProfile(state.user);
      if (restoreCheckpointData(state.user, saved)) {
        state.searchAttempted = true;
        render();
        updateStatus(`Restored ${state.posts.items.length + state.comments.items.length} saved records and the last pagination checkpoint. Resume the full scan to continue. Existing archive records may have changed since the checkpoint was saved.`);
        return;
      }
    } catch (error) {
      state.storageAvailable = false;
      state.storageWarning = 'Persistent local storage is unavailable; this session will not resume after the tab closes.';
      console.warn('[Reddit Reader] Could not restore checkpoint', error);
    }
    updateStatus('Searching public archive…');
  }

  const jobs = {};
  for (const kind of activeKinds()) {
    const stream = streamFor(kind);
    if (stream.exhausted) continue;
    if (stream.stalled) {
      stream.cursor = stream.cursor == null ? null : Math.max(0, stream.cursor - 1);
      stream.boundarySkips += 1;
      stream.stalled = false;
      stream.stallCount = 0;
    }
    jobs[kind] = await loadStream(kind, { initial: !stream.firstLoaded });
  }
  state.searchAttempted = true;
  render(jobs);
  // Best-effort user-index counts help spot obvious coverage shortfalls. This
  // index is periodically updated by the provider and is not ground truth.
  if (!state.profileMetadata) {
    try {
      state.profileMetadata = await fetchUserMetadata({ author: state.user });
      await persistState('post', []);
      render();
    } catch (error) {
      console.info('[Reddit Reader] Provider user metadata unavailable', error);
    }
  }
}

async function fullScan() {
  if (state.scanRunning) {
    state.scanPaused = true;
    state.scanRunning = false;
    if (state.scanController) state.scanController.abort();
    render();
    updateStatus(`Full scan paused. ${progressText()}. Press “Load full available history” to resume.`);
    return;
  }
  if (!state.searchAttempted) return;
  state.scanRunning = true;
  state.scanPaused = false;
  state.scanCancelled = false;
  state.scanController = new AbortController();
  updateControls();
  updateStatus(`Starting full-history retrieval. ${progressText()}.`);

  try {
    let pagesThisRun = 0;
    const blockedThisRun = new Set();
    while (!state.scanPaused && !state.scanCancelled && pagesThisRun < MAX_PAGES_PER_STREAM * 2) {
      let madeRequest = false;
      for (const kind of ['post', 'comment']) {
        const stream = streamFor(kind);
        if (state.scanPaused || state.scanCancelled) break;
        if (stream.exhausted || stream.stalled || blockedThisRun.has(kind)) continue;
        if (stream.pages >= MAX_PAGES_PER_STREAM) {
          stream.lastError = `Safety stop: reached ${MAX_PAGES_PER_STREAM} pages for this stream.`;
          continue;
        }
        const result = await loadStream(kind, { initial: !stream.firstLoaded, signal: state.scanController.signal });
        pagesThisRun += 1;
        madeRequest = true;
        render({ [kind]: result });
        if (result.error || result.cancelled) { blockedThisRun.add(kind); continue; }
        if (!stream.exhausted && !stream.stalled && !state.scanPaused) await wait(PACE_MS);
      }
      if (!madeRequest) break;
    }
  } finally {
    state.scanRunning = false;
    state.scanController = null;
    render();
    if (state.scanCancelled) updateStatus(`Full scan cancelled. ${progressText()}. You can resume later from the saved checkpoint.`);
    else if (state.posts.exhausted && state.comments.exhausted) updateStatus(`Full scan reached empty archive pages. ${progressText()}. Archive coverage is not guaranteed.`);
    else if (state.posts.stalled || state.comments.stalled) updateStatus(`Full scan stopped at a timestamp pagination limitation. ${progressText()}. Use the stalled-timestamp recovery control.`);
    else updateStatus(`Full scan paused or stopped. ${progressText()}.`);
  }
}

function cancelScan() {
  state.scanCancelled = true;
  state.scanPaused = true;
  if (state.scanController) state.scanController.abort();
}

async function skipStalledTimestamp() {
  const kinds = activeKinds().filter((kind) => streamFor(kind).stalled);
  if (!kinds.length) return;
  for (const kind of kinds) {
    const stream = streamFor(kind);
    if (stream.cursor != null && stream.cursor > 0) {
      stream.cursor = Math.max(0, stream.cursor - 1);
      stream.boundarySkips += 1;
      stream.stalled = false;
      stream.stallCount = 0;
      await persistState(kind, []);
      const result = await loadStream(kind, { initial: false });
      render({ [kind]: result });
    }
  }
}

function downloadBlob(filename, mime, content) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.rel = 'noopener';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
function doExport(format) {
  const items = mergedView();
  if (!items.length) return;
  const filename = exportFilename(state.user, state.kind, format);
  if (format === 'csv') downloadBlob(filename, 'text/csv;charset=utf-8', buildCsvExport(items));
  else downloadBlob(filename, 'application/json;charset=utf-8', JSON.stringify(buildJsonExport(items, state.user, state.kind), null, 2));
}
function exportDiagnostics() {
  const payload = {
    application: 'Reddit Reader', version: '2.0.0', exportedAt: new Date().toISOString(),
    username: state.user, source: 'Arctic Shift public archive',
    streams: { posts: diagnosticsForStream(state.posts), comments: diagnosticsForStream(state.comments) },
    totals: { posts: state.posts.items.length, comments: state.comments.items.length, uniqueRecords: state.posts.items.length + state.comments.items.length },
    providerUserIndex: state.profileMetadata,
    coverage: state.coverage,
    limitations: [
      'The provider archive may omit Reddit activity that was never collected or is no longer available.',
      'The API documents timestamp filters, not a unique continuation token. Records sharing a timestamp at a page boundary may be skipped.',
      'Empty pages indicate exhaustion of the queried provider archive, not proof of complete Reddit account history.',
    ],
  };
  downloadBlob(`reddit-reader-${state.user}-diagnostics.json`, 'application/json;charset=utf-8', JSON.stringify(payload, null, 2));
}

function monthCounts(records) {
  const counts = new Map();
  for (const item of records) {
    const t = dateOf(item);
    if (!t) continue;
    const month = new Date(t * 1000).toISOString().slice(0, 7);
    counts.set(month, (counts.get(month) || 0) + 1);
  }
  return counts;
}
async function checkCoverage() {
  if (anyLoading() || state.scanRunning) return;
  $('coverageCheck').disabled = true;
  updateStatus('Checking monthly archive aggregates. This is a best-effort diagnostic and may time out for very active accounts…');
  const coverage = { checkedAt: new Date().toISOString(), posts: null, comments: null, summary: '' };
  try {
    for (const kind of ['post', 'comment']) {
      const json = await fetchMonthlyAggregate({
        kind, author: state.user,
        onRetry: ({ delay }) => updateStatus(`Monthly aggregate retry; waiting ${(delay / 1000).toFixed(1)}s…`),
      });
      const buckets = parseMonthlyAggregate(json);
      if (!buckets.length) {
        coverage[kind === 'post' ? 'posts' : 'comments'] = { comparable: false, reason: 'Unrecognized aggregate response shape.', sampleKeys: Array.isArray(json?.data) && json.data[0] ? Object.keys(json.data[0]) : [] };
        continue;
      }
      const retrieved = monthCounts(streamFor(kind).items);
      const months = buckets.map((bucket) => ({
        month: bucket.month, providerCount: bucket.count,
        retrievedCount: retrieved.get(bucket.month) || 0,
        difference: Math.max(0, bucket.count - (retrieved.get(bucket.month) || 0)),
      }));
      const providerTotal = buckets.reduce((sum, bucket) => sum + bucket.count, 0);
      const retrievedTotal = streamFor(kind).items.length;
      coverage[kind === 'post' ? 'posts' : 'comments'] = {
        comparable: true, providerMonthlyTotal: providerTotal, retrievedTotal,
        monthsWithDifference: months.filter((x) => x.difference > 0).length,
        months,
      };
    }
    const comparable = [coverage.posts, coverage.comments].filter((x) => x && x.comparable);
    coverage.summary = comparable.length
      ? `Monthly archive check: ${comparable.map((x) => `${x.monthsWithDifference} months with fewer retrieved records than provider aggregate`).join('; ')}. Aggregate counts are diagnostics, not an exhaustive ground truth.`
      : 'The provider aggregate response could not be compared automatically; export diagnostics for details.';
    state.coverage = coverage;
  } catch (error) {
    coverage.error = error.message;
    coverage.summary = `Monthly archive check failed: ${error.message}`;
    state.coverage = coverage;
  } finally {
    render();
    $('coverageCheck').disabled = false;
  }
}

// UI event wiring.
$('searchForm').addEventListener('submit', (event) => { event.preventDefault(); search(true); });
$('loadMore').addEventListener('click', () => search(false));
$('fullScan').addEventListener('click', () => fullScan());
$('cancelScan').addEventListener('click', cancelScan);
$('exportDiagnostics').addEventListener('click', exportDiagnostics);
$('coverageCheck').addEventListener('click', checkCoverage);
$('skipStalled').addEventListener('click', skipStalledTimestamp);
document.querySelectorAll('.tab[data-kind]').forEach((button) => {
  button.addEventListener('click', () => {
    document.querySelectorAll('.tab[data-kind]').forEach((tab) => {
      const active = tab === button;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    state.kind = button.dataset.kind;
    render();
  });
});
$('filterText').addEventListener('input', () => render());
$('sort').addEventListener('change', () => render());
$('exportJson').addEventListener('click', () => doExport('json'));
$('exportCsv').addEventListener('click', () => doExport('csv'));

const initial = decodeURIComponent(location.hash.slice(1) || '');
if (initial) { $('username').value = initial; search(true); }

// Theme preference.
const THEME_KEY = 'reddit-reader-theme';
function readStoredTheme() {
  try { const value = localStorage.getItem(THEME_KEY); if (value === 'light' || value === 'dark') return value; } catch (_) {}
  return 'dark';
}
function applyTheme(theme) {
  const value = theme === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', value);
  try { localStorage.setItem(THEME_KEY, value); } catch (_) {}
  const meta = $('metaThemeColor');
  if (meta) meta.setAttribute('content', value === 'light' ? '#f5f5f3' : '#121212');
  const button = $('themeToggle');
  if (button) {
    const light = value === 'light';
    button.setAttribute('aria-checked', light ? 'true' : 'false');
    button.setAttribute('aria-label', light ? 'Switch to dark mode' : 'Switch to light mode');
    button.textContent = light ? 'Dark mode' : 'Light mode';
  }
}
applyTheme(readStoredTheme());
$('themeToggle').addEventListener('click', () => {
  const current = document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
  applyTheme(current === 'dark' ? 'light' : 'dark');
});

export { state, createCard, el, search, mergedView, diagnosticsForStream, progressText };
