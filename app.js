/** Reddit Reader 3.0.1 — Fast and Full archive retrieval modes. */

'use strict';

import {
  normalizeUsername,
  validateRedditLink,
  buildCandidateLink,
  displayTitle,
  displayBody,
  displayScore,
  displayDate,
  createStream,
  filterAndSort,
  buildJsonExport,
  buildCsvExport,
  exportFilename,
  itemId,
  dateOf,
} from './core.js';
import { collectFullHistory } from './retrieval-engine.js';
import { fetchArcticPage } from './archive-client.js';
import { loadProfile, saveProfileState, saveRecords } from './storage.js';

const $ = (id) => document.getElementById(id);
const RENDER_PAGE_SIZE = 200;

const state = {
  user: '',
  kind: 'all',
  posts: createStream(),
  comments: createStream(),
  scanRunning: false,
  scanController: null,
  storageAvailable: true,
  storageWarning: '',
  profileMetadata: null,
  runReport: null,
  checkpoint: null,
  status: '',
  renderLimit: RENDER_PAGE_SIZE,
  progress: { stage: 'idle', message: '', requests: 0, records: 0 },
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function streamFor(kind) { return kind === 'post' ? state.posts : state.comments; }
function updateStatus(message) {
  state.status = message || '';
  $('status').textContent = state.status;
}

function selectedRetrievalMode() {
  return $('modeFull')?.checked ? 'full' : 'fast';
}

function updateModeControls() {
  const mode = selectedRetrievalMode();
  $('modeFast').disabled = state.scanRunning;
  $('modeFull').disabled = state.scanRunning;
  $('modeFast').closest('.mode-option')?.classList.toggle('selected', mode === 'fast');
  $('modeFull').closest('.mode-option')?.classList.toggle('selected', mode === 'full');
  $('runBtn').textContent = state.scanRunning
    ? 'Retrieving…'
    : mode === 'full' ? 'Run full retrieval' : 'Run fast search';
}

function updateProgress(progress = {}) {
  state.progress = { ...state.progress, ...progress };
  const label = $('progressLabel');
  const bar = $('progressBar');
  const wrap = $('progressWrap');
  if (!state.scanRunning && state.progress.stage === 'idle') {
    wrap.classList.add('hidden');
    return;
  }
  wrap.classList.remove('hidden');
  const done = state.progress.stage === 'complete';
  bar.classList.toggle('indeterminate', !done && state.scanRunning);
  bar.style.width = done ? '100%' : '38%';
  const requests = Number(state.progress.requests || 0).toLocaleString();
  const records = Number(state.progress.records || 0).toLocaleString();
  label.textContent = done
    ? `Finished · ${records} unique records`
    : `${state.progress.message || 'Retrieving archive'} · ${requests} requests · ${records} records`;
}

function stableKey(kind, row) {
  return `${kind}:${itemId(row)}`;
}

function mergeIntoStream(kind, rows) {
  const stream = streamFor(kind);
  const index = new Map(stream.items.map((row, i) => [stableKey(kind, row), i]));
  const added = [];
  const updated = [];
  for (const raw of rows || []) {
    if (!raw || typeof raw !== 'object') continue;
    const key = stableKey(kind, raw);
    const existingIndex = index.get(key);
    if (existingIndex == null) {
      const normalized = { ...raw, __kind: kind };
      stream.items.push(normalized);
      index.set(key, stream.items.length - 1);
      stream.seen.add(key);
      added.push(normalized);
    } else {
      const previous = stream.items[existingIndex];
      const sources = new Set([...(previous.__sources || []), ...(raw.__sources || [])]);
      const routes = new Set([...(previous.__routes || []), ...(raw.__routes || [])]);
      const merged = { ...previous };
      for (const [field, value] of Object.entries(raw)) {
        if ((merged[field] == null || merged[field] === '') && value != null && value !== '') merged[field] = value;
      }
      merged.__sources = [...sources];
      merged.__routes = [...routes];
      const changed = JSON.stringify(previous) !== JSON.stringify(merged);
      if (changed) {
        stream.items[existingIndex] = merged;
        updated.push(merged);
      }
    }
  }
  stream.items.sort((a, b) => dateOf(b) - dateOf(a));
  stream.firstLoaded = true;
  stream.received += (rows || []).length;
  stream.pages = Number(state.progress.requests || 0);
  stream.exhausted = false;
  return { added, updated, persisted: [...added, ...updated] };
}

async function persistBatch(kind, newRows) {
  if (!state.storageAvailable || !state.user) return;
  try {
    if (newRows.length) await saveRecords(state.user, kind, newRows);
    await saveProfileState(state.user, {
      posts: { records: state.posts.items.length },
      comments: { records: state.comments.items.length },
      profileMetadata: state.profileMetadata,
      runReport: state.runReport,
      checkpoint: state.checkpoint,
      engineVersion: 3,
    });
  } catch (error) {
    state.storageAvailable = false;
    state.storageWarning = `Local checkpoint unavailable: ${error.message}`;
    console.warn('[Reddit Reader] Checkpoint persistence failed', error);
  }
}

function mergedView() {
  return filterAndSort([...state.posts.items, ...state.comments.items], {
    kind: state.kind,
    filter: $('filterText')?.value || '',
    sort: $('sort')?.value || 'newest',
  });
}

function createCard(row) {
  const kind = row.__kind;
  const title = displayTitle(row, kind);
  const body = displayBody(row, kind);
  const card = el('article', 'item');
  const head = el('div', 'itemhead');
  head.append(el('span', 'kind', kind === 'post' ? 'Post' : 'Comment'));
  head.append(el('span', 'sub', `r/${row.subreddit || 'unknown'}`));
  head.append(el('span', null, '·'));
  head.append(el('span', null, displayDate(row)));
  card.append(head, el('h3', null, title));
  card.append(body ? el('div', 'body', body) : el('div', 'body quiet', 'No text content available.'));
  const foot = el('div', 'itemfoot');
  foot.append(el('span', null, displayScore(row)));
  const sourceLabels = (row.__sources || []).map((source) => source === 'arctic-shift' ? 'Arctic Shift' : source === 'pullpush' ? 'PullPush' : source);
  if (sourceLabels.length) foot.append(el('span', 'source-label', sourceLabels.join(' + ')));
  const href = validateRedditLink(buildCandidateLink(row, kind));
  if (href) {
    const link = el('a', null, 'Open on Reddit ↗');
    link.href = href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    foot.append(link);
  }
  if (body.length > 260) {
    const button = el('button', 'expand-link', 'Expand text');
    button.type = 'button';
    button.addEventListener('click', () => {
      const bodyNode = card.querySelector('.body');
      const expanded = bodyNode.classList.toggle('expanded');
      button.textContent = expanded ? 'Collapse text' : 'Expand text';
    });
    foot.append(button);
  }
  card.append(foot);
  return card;
}

function render() {
  $('profileName').textContent = state.user ? `u/${state.user}` : '';

  const results = $('results');
  results.replaceChildren();
  const allItems = mergedView();
  const visible = allItems.slice(0, state.renderLimit);
  if (!visible.length) {
    const text = state.scanRunning
      ? 'Retrieving records…'
      : state.user
        ? 'No records have been retrieved yet.'
        : 'Enter a Reddit username to begin.';
    results.append(el('div', 'empty', text));
  } else {
    const fragment = document.createDocumentFragment();
    for (const record of visible) {
      try { fragment.append(createCard(record)); }
      catch (error) { console.warn('[Reddit Reader] Skipping malformed item', error); }
    }
    results.append(fragment);
    if (allItems.length > visible.length) {
      const more = el('button', 'show-more', `Show next ${Math.min(RENDER_PAGE_SIZE, allItems.length - visible.length).toLocaleString()} records`);
      more.type = 'button';
      more.addEventListener('click', () => { state.renderLimit += RENDER_PAGE_SIZE; render(); });
      results.append(more);
    }
  }

  $('runBtn').disabled = state.scanRunning;
  updateModeControls();
  $('cancelBtn').classList.toggle('hidden', !state.scanRunning);
  $('exportJson').disabled = !allItems.length || state.scanRunning;
  $('exportCsv').disabled = !allItems.length || state.scanRunning;
  $('exportDiagnostics').disabled = !state.user || state.scanRunning;
  $('importBulk').disabled = state.scanRunning;
  $('status').textContent = state.status;
  updateProgress();
}

function restoreSaved(saved) {
  if (!saved) return;
  state.profileMetadata = saved.profile?.profileMetadata || null;
  const posts = (saved.posts || []).map((row) => ({ ...row, __kind: 'post' }));
  const comments = (saved.comments || []).map((row) => ({ ...row, __kind: 'comment' }));
  mergeIntoStream('post', posts);
  mergeIntoStream('comment', comments);
  state.runReport = saved.profile?.runReport || null;
  state.checkpoint = saved.profile?.checkpoint || null;
}

async function runFastSearch() {
  if (state.scanRunning) return;
  let author;
  try { author = normalizeUsername($('username').value); }
  catch (error) { updateStatus(error.message || 'Enter a valid Reddit username.'); return; }

  const sameProfile = author.toLowerCase() === state.user.toLowerCase();
  if (!sameProfile) {
    state.posts = createStream();
    state.comments = createStream();
    state.profileMetadata = null;
    state.runReport = null;
    state.checkpoint = null;
  }
  state.user = author;
  state.renderLimit = RENDER_PAGE_SIZE;
  state.scanRunning = true;
  state.scanController = new AbortController();
  state.progress = {
    stage: 'fast',
    message: 'Fetching newest posts and comments',
    requests: 0,
    records: state.posts.items.length + state.comments.items.length,
  };
  updateStatus('');
  $('profile').classList.remove('hidden');
  $('toolbar').classList.remove('hidden');
  history.replaceState(null, '', `#${encodeURIComponent(author)}`);

  const errors = [];
  let postRows = [];
  let commentRows = [];
  try {
    if (!sameProfile || (!state.posts.items.length && !state.comments.items.length)) {
      try {
        const saved = await loadProfile(author);
        if (saved?.profile) restoreSaved(saved);
      } catch (error) {
        state.storageAvailable = false;
        state.storageWarning = error.message;
      }
    }
    render();

    // Fast mode intentionally makes one bounded request per stream. It does
    // not discover metadata/subreddits, subdivide time ranges, or query PullPush.
    const jobs = await Promise.allSettled(['post', 'comment'].map((kind) => fetchArcticPage({
      kind,
      author,
      sort: 'desc',
      limit: '100',
      signal: state.scanController.signal,
      onRetry: ({ attempt, maxRetries, delay, status }) => {
        updateStatus(`${kind === 'post' ? 'Posts' : 'Comments'} retry ${attempt}/${maxRetries}${status ? ` (HTTP ${status})` : ''}; waiting ${(delay / 1000).toFixed(1)}s…`);
      },
    })));

    for (let index = 0; index < jobs.length; index += 1) {
      const kind = index === 0 ? 'post' : 'comment';
      const result = jobs[index];
      state.progress.requests += 1;
      if (result.status === 'fulfilled') {
        const rows = result.value;
        if (kind === 'post') postRows = rows;
        else commentRows = rows;
        const merged = mergeIntoStream(kind, rows);
        await persistBatch(kind, merged.persisted);
      } else if (result.reason?.name === 'AbortError') {
        errors.push(`${kind}: cancelled`);
      } else {
        const message = result.reason?.message || 'Archive request failed.';
        errors.push(`${kind}: ${message}`);
        streamFor(kind).lastError = message;
      }
      state.progress.records = state.posts.items.length + state.comments.items.length;
      render();
    }

    state.runReport = {
      mode: 'fast',
      scanComplete: false,
      requests: state.progress.requests,
      unresolvedWindows: [],
      totals: {
        posts: state.posts.items.length,
        comments: state.comments.items.length,
        uniqueRecords: state.posts.items.length + state.comments.items.length,
      },
      sources: {
        'arctic-shift': {
          requests: state.progress.requests,
          records: postRows.length + commentRows.length,
          errors,
          warnings: ['Fast mode retrieves only the newest bounded page from each stream.'],
        },
        pullpush: { enabled: false, requests: 0, records: 0, errors: [] },
      },
    };
    await persistBatch('post', []);

    if (state.scanController.signal.aborted) {
      updateStatus('Fast search cancelled. Retrieved records have been kept.');
    } else if (errors.length) {
      updateStatus(`Fast search retrieved ${state.posts.items.length.toLocaleString()} posts and ${state.comments.items.length.toLocaleString()} comments. ${errors.join(' · ')}`);
    } else {
      updateStatus(`Fast search retrieved ${postRows.length.toLocaleString()} posts and ${commentRows.length.toLocaleString()} comments.`);
    }
  } catch (error) {
    if (error.name === 'AbortError') updateStatus('Fast search cancelled. Retrieved records have been kept.');
    else updateStatus(`Fast search stopped: ${error.message}`);
  } finally {
    state.scanRunning = false;
    state.scanController = null;
    state.progress = {
      ...state.progress,
      stage: 'complete',
      message: 'Fast search complete',
      records: state.posts.items.length + state.comments.items.length,
    };
    render();
  }
}

async function runFullRetrieval() {
  if (state.scanRunning) return;
  let author;
  try { author = normalizeUsername($('username').value); }
  catch (error) { updateStatus(error.message || 'Enter a valid Reddit username.'); return; }

  const sameProfile = author.toLowerCase() === state.user.toLowerCase();
  if (!sameProfile) {
    state.posts = createStream();
    state.comments = createStream();
    state.profileMetadata = null;
    state.runReport = null;
    state.checkpoint = null;
  }
  state.user = author;
  if (state.checkpoint?.complete) state.checkpoint = null;
  state.renderLimit = RENDER_PAGE_SIZE;
  state.scanRunning = true;
  state.scanController = new AbortController();
  state.progress = { stage: 'discover', message: 'Discovering profile', requests: 0, records: state.posts.items.length + state.comments.items.length };
  updateStatus('');
  $('profile').classList.remove('hidden');
  $('toolbar').classList.remove('hidden');
  history.replaceState(null, '', `#${encodeURIComponent(author)}`);

  try {
    if (!sameProfile || (!state.posts.items.length && !state.comments.items.length)) {
      try {
        const saved = await loadProfile(author);
        if (saved?.profile) restoreSaved(saved);
      } catch (error) {
        state.storageAvailable = false;
        state.storageWarning = error.message;
      }
    }
    render();
    state.runReport = await collectFullHistory({
      author,
      signal: state.scanController.signal,
      checkpoint: state.checkpoint,
      existingRecords: { posts: state.posts.items, comments: state.comments.items },
      onProgress: (progress) => {
        state.progress = { ...state.progress, ...progress };
        render();
      },
      onRecords: async (kind, rows) => {
        const merged = mergeIntoStream(kind, rows);
        await persistBatch(kind, merged.persisted);
        state.progress.records = state.posts.items.length + state.comments.items.length;
        render();
      },
      onCheckpoint: async (checkpoint) => {
        state.checkpoint = checkpoint;
        await persistBatch('post', []);
      },
    });
    state.profileMetadata = state.runReport.metadata || null;
    state.checkpoint = { ...state.checkpoint, complete: !!state.runReport.scanComplete };
    await persistBatch('post', []);
    const total = state.posts.items.length + state.comments.items.length;
    const unresolved = state.runReport.unresolvedWindows?.length || 0;
    const pullpush = state.runReport.sources?.pullpush;
    const pullpushNote = pullpush?.enabled === false ? ' PullPush was unavailable; Arctic Shift results were retained.' : '';
    const errors = [
      ...(state.runReport.sources?.['arctic-shift']?.errors || []),
      ...(pullpush?.errors || []),
    ];
    const warning = errors.length ? ` First source warning: ${errors[0].slice(0, 240)}.` : '';
    const completeness = state.runReport.scanComplete ? ' The source scan finished without unresolved time windows.' : ' The source scan is not fully resolved; see diagnostics.';
    updateStatus(`Retrieved ${total.toLocaleString()} unique records.${completeness}${unresolved ? ` ${unresolved} dense time windows remain unresolved.` : ''}${warning}${pullpushNote}`);
  } catch (error) {
    if (error.name === 'AbortError') updateStatus('Retrieval cancelled. Results already collected are kept and checkpointed.');
    else updateStatus(`Retrieval stopped: ${error.message}`);
  } finally {
    state.scanRunning = false;
    state.scanController = null;
    if (state.progress.stage !== 'complete') {
      state.progress = { ...state.progress, stage: 'idle' };
    }
    render();
  }
}

function cancelRetrieval() {
  state.scanController?.abort();
}

function downloadBlob(filename, mime, content) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function exportRecords(format) {
  const rows = mergedView();
  if (!rows.length) return;
  if (format === 'csv') downloadBlob(exportFilename(state.user, state.kind, 'csv'), 'text/csv;charset=utf-8', buildCsvExport(rows));
  else downloadBlob(exportFilename(state.user, state.kind, 'json'), 'application/json;charset=utf-8', JSON.stringify(buildJsonExport(rows, state.user, state.kind), null, 2));
}

function exportDiagnostics() {
  const payload = {
    application: 'Reddit Reader',
    version: '3.0.1',
    retrievalMode: state.runReport?.mode || 'unknown',
    exportedAt: new Date().toISOString(),
    username: state.user,
    totals: { posts: state.posts.items.length, comments: state.comments.items.length, uniqueRecords: state.posts.items.length + state.comments.items.length },
    providerUserIndex: state.profileMetadata,
    report: state.runReport,
    checkpoint: state.checkpoint,
    streams: {
      posts: { records: state.posts.items.length, oldestUtc: Math.min(...state.posts.items.map(dateOf).filter(Boolean), Infinity), newestUtc: Math.max(...state.posts.items.map(dateOf).filter(Boolean), 0) },
      comments: { records: state.comments.items.length, oldestUtc: Math.min(...state.comments.items.map(dateOf).filter(Boolean), Infinity), newestUtc: Math.max(...state.comments.items.map(dateOf).filter(Boolean), 0) },
    },
    limitations: [
      'The archive sources are incomplete and their indexed counts may be stale.',
      'Arctic Shift search has timestamp filters but no documented unique continuation token.',
      'Subreddit fan-out only uses communities returned by the provider interactions endpoint.',
      'PullPush is supplementary, historical and may be unavailable or cross-origin blocked.',
      'Bulk dump extraction is a separate offline workflow; Reddit-wide dumps are not downloaded by the browser app.',
    ],
  };
  downloadBlob(`reddit-reader-${state.user}-diagnostics.json`, 'application/json;charset=utf-8', JSON.stringify(payload, null, 2));
}

async function importBulkFile(file) {
  if (!file) return;
  try {
    const text = await file.text();
    const json = JSON.parse(text);
    const posts = Array.isArray(json.posts) ? json.posts : [];
    const comments = Array.isArray(json.comments) ? json.comments : [];
    if (!posts.length && !comments.length && Array.isArray(json.records)) {
      for (const row of json.records) (row.type === 'comment' ? comments : posts).push(row);
    }
    const mark = (kind, rows) => rows.map((row) => ({ ...row, __kind: kind, __sources: [...new Set([...(row.__sources || []), 'arctic-shift-dump'])] }));
    const beforePosts = state.posts.items.length;
    const beforeComments = state.comments.items.length;
    const mergedPosts = mergeIntoStream('post', mark('post', posts));
    const mergedComments = mergeIntoStream('comment', mark('comment', comments));
    await persistBatch('post', mergedPosts.persisted);
    await persistBatch('comment', mergedComments.persisted);
    updateStatus(`Imported ${ (state.posts.items.length - beforePosts).toLocaleString()} new posts and ${(state.comments.items.length - beforeComments).toLocaleString()} new comments from the bulk archive file.`);
    render();
  } catch (error) {
    updateStatus(`Could not import bulk archive file: ${error.message}`);
  }
}

// Events: there is only one retrieval mode: the complete multi-route run.
$('searchForm').addEventListener('submit', (event) => {
  event.preventDefault();
  if (selectedRetrievalMode() === 'full') runFullRetrieval();
  else runFastSearch();
});
$('modeFast').addEventListener('change', updateModeControls);
$('modeFull').addEventListener('change', updateModeControls);
$('cancelBtn').addEventListener('click', cancelRetrieval);
$('exportJson').addEventListener('click', () => exportRecords('json'));
$('exportCsv').addEventListener('click', () => exportRecords('csv'));
$('exportDiagnostics').addEventListener('click', exportDiagnostics);
$('importBulk').addEventListener('click', () => $('bulkFile').click());
$('bulkFile').addEventListener('change', (event) => importBulkFile(event.target.files?.[0]));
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
$('filterText').addEventListener('input', render);
$('sort').addEventListener('change', render);

const initial = decodeURIComponent(location.hash.slice(1) || '');
if (initial) {
  $('username').value = initial;
  // Shared profile URLs use the default Fast mode unless Full is selected.
  if (selectedRetrievalMode() === 'full') runFullRetrieval();
  else runFastSearch();
}

const THEME_KEY = 'reddit-reader-theme';
function readStoredTheme() {
  try {
    const value = localStorage.getItem(THEME_KEY);
    if (value === 'light' || value === 'dark') return value;
  } catch (_) { /* storage disabled */ }
  return 'dark';
}
function applyTheme(theme) {
  const value = theme === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', value);
  try { localStorage.setItem(THEME_KEY, value); } catch (_) { /* storage disabled */ }
  const meta = $('metaThemeColor');
  if (meta) meta.setAttribute('content', value === 'light' ? '#f5f5f3' : '#121212');
  const button = $('themeToggle');
  if (button) {
    button.textContent = value === 'light' ? 'Dark mode' : 'Light mode';
    button.setAttribute('aria-label', value === 'light' ? 'Switch to dark mode' : 'Switch to light mode');
    button.setAttribute('aria-checked', value === 'light' ? 'true' : 'false');
  }
}
applyTheme(readStoredTheme());
$('themeToggle').addEventListener('click', () => {
  const current = document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
  applyTheme(current === 'dark' ? 'light' : 'dark');
});

render();
export { state, runFullRetrieval, mergedView, createCard };
