/** Reddit Reader 3.1.2 — Fast and Full archive retrieval modes with source fallback and local backups. */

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
import { fetchFastArcticPage, fetchPullPushPage, classifySourceError } from './archive-client.js';
import { loadProfile, saveProfileState, saveRecords, getSetting, setSetting, requestPersistentStorage } from './storage.js';
import { buildProfileBackupZip, parseReaderBackupZip } from './backup.js';
import { SOURCE_CATALOG, sourceFamilies } from './source-catalog.js';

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
  storageInfo: null,
  backupFolderReady: false,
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

function simpleFingerprint(row) {
  const fields = ['id', 'author', 'subreddit', 'created_utc', 'title', 'selftext', 'body', 'url', 'permalink'];
  const payload = {};
  for (const field of fields) if (row?.[field] != null) payload[field] = row[field];
  const text = JSON.stringify(payload);
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) { hash ^= text.charCodeAt(i); hash = Math.imul(hash, 16777619); }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function tagSourceRows(rows, source, route) {
  const observedAt = new Date().toISOString();
  return (rows || []).map((row) => ({
    ...row,
    __sources: [...new Set([...(row.__sources || []), source])],
    __routes: [...new Set([...(row.__routes || []), route])],
    __sourceEvidence: {
      ...(row.__sourceEvidence || {}),
      [source]: {
        firstSeenAt: row.__sourceEvidence?.[source]?.firstSeenAt || observedAt,
        lastSeenAt: observedAt,
        routes: [...new Set([...(row.__sourceEvidence?.[source]?.routes || []), route])],
        fingerprints: [...new Set([...(row.__sourceEvidence?.[source]?.fingerprints || []), simpleFingerprint(row)])],
        lineage: SOURCE_CATALOG[source]?.family || `unknown:${source}`,
      },
    },
    __sourceFamilies: sourceFamilies([...(row.__sources || []), source]),
  }));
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
      normalized.__sourceFamilies ||= sourceFamilies(normalized.__sources || []);
      normalized.__conflicts ||= [];
      stream.items.push(normalized);
      index.set(key, stream.items.length - 1);
      stream.seen.add(key);
      added.push(normalized);
    } else {
      const previous = stream.items[existingIndex];
      const sources = new Set([...(previous.__sources || []), ...(raw.__sources || [])]);
      const routes = new Set([...(previous.__routes || []), ...(raw.__routes || [])]);
      const merged = { ...previous };
      const conflicts = [...(previous.__conflicts || [])];
      const conflictFields = new Set(['author', 'subreddit', 'created_utc', 'title', 'selftext', 'body', 'url', 'permalink']);
      const incomingFingerprint = simpleFingerprint(raw);
      for (const [field, value] of Object.entries(raw)) {
        if (field.startsWith('__')) continue;
        if ((merged[field] == null || merged[field] === '') && value != null && value !== '') {
          merged[field] = value;
        } else if (conflictFields.has(field) && value != null && merged[field] != null && String(value) !== String(merged[field])) {
          const incomingSource = (raw.__sources || []).join(',') || 'unknown';
          const signature = `${field}:${incomingSource}:${incomingFingerprint}`;
          if (!conflicts.some((entry) => entry.signature === signature)) conflicts.push({
            signature, field, incomingSource, incomingFingerprint,
            retainedFingerprint: simpleFingerprint(previous), observedAt: new Date().toISOString(),
          });
        }
      }
      merged.__sources = [...sources];
      merged.__routes = [...routes];
      merged.__sourceEvidence = { ...(previous.__sourceEvidence || {}), ...(raw.__sourceEvidence || {}) };
      merged.__sourceFamilies = sourceFamilies(merged.__sources);
      merged.__conflicts = conflicts.slice(-100);
      if (raw.__verification) merged.__verification = { ...(previous.__verification || {}), ...raw.__verification };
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
  $('backupZip').disabled = !state.user || (!state.posts.items.length && !state.comments.items.length) || state.scanRunning;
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

async function fetchFastWithFallback(kind, author, signal) {
  const report = {
    primary: { source: 'arctic-shift', status: 'not-checked', error: null, records: 0 },
    fallback: { source: 'pullpush', status: 'not-needed', error: null, records: 0 },
    rows: [],
    selectedSource: null,
  };
  try {
    const rows = await fetchFastArcticPage({ kind, author, signal });
    report.primary.status = 'reachable';
    report.primary.records = rows.length;
    if (rows.length) {
      report.rows = tagSourceRows(rows, 'arctic-shift', `fast:${kind}:desc`);
      report.selectedSource = 'arctic-shift';
      return report;
    }
    report.primary.status = 'reachable-empty';
  } catch (error) {
    if (error.name === 'AbortError') throw error;
    report.primary.status = classifySourceError(error);
    report.primary.error = error.message;
  }

  // PullPush is queried only when Arctic Shift failed or returned no rows.
  // It shares Pushshift-derived lineage, so this is a fallback route, not an
  // independent confirmation of the same record.
  try {
    const rows = await fetchPullPushPage({ kind, author, sort: 'desc', signal });
    const matching = rows.filter((row) => !row.author || String(row.author).toLowerCase() === author.toLowerCase());
    report.fallback.status = matching.length ? 'reachable-with-results' : 'reachable-empty';
    report.fallback.records = matching.length;
    report.rows = tagSourceRows(matching, 'pullpush', `fast-fallback:${kind}:desc`);
    report.selectedSource = matching.length ? 'pullpush' : null;
  } catch (error) {
    if (error.name === 'AbortError') throw error;
    report.fallback.status = classifySourceError(error);
    report.fallback.error = error.message;
  }
  return report;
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
  state.progress = { stage: 'fast', message: 'Checking primary archive and fallback routes', requests: 0, records: state.posts.items.length + state.comments.items.length };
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

    const results = await Promise.allSettled(['post', 'comment'].map((kind) => fetchFastWithFallback(kind, author, state.scanController.signal)));
    const byKind = {};
    const sourceReport = {
      'arctic-shift': { requests: 0, records: 0, errors: [], warnings: [] },
      pullpush: { requests: 0, records: 0, errors: [], warnings: [], enabled: false },
    };
    const sourceHealth = {
      'arctic-shift': { status: 'not-checked', checkedAt: new Date().toISOString(), errors: [] },
      pullpush: { status: 'not-checked', checkedAt: new Date().toISOString(), errors: [] },
    };

    for (let index = 0; index < results.length; index += 1) {
      const kind = index === 0 ? 'post' : 'comment';
      const result = results[index];
      state.progress.requests += 1;
      if (result.status === 'fulfilled') {
        const outcome = result.value;
        byKind[kind] = outcome;
        sourceReport['arctic-shift'].requests += 1;
        sourceReport['arctic-shift'].records += outcome.primary.records;
        sourceHealth['arctic-shift'].status = outcome.primary.status;
        if (outcome.primary.error) sourceHealth['arctic-shift'].errors.push(outcome.primary.error);
        if (outcome.primary.error) sourceReport['arctic-shift'].errors.push(`${kind}: ${outcome.primary.error}`);
        if (outcome.primary.status === 'reachable-empty') sourceReport['arctic-shift'].warnings.push(`${kind}: primary archive returned no rows; fallback queried.`);
        if (outcome.fallback.status !== 'not-needed') {
          sourceReport.pullpush.enabled = true;
          sourceReport.pullpush.requests += 1;
          sourceReport.pullpush.records += outcome.fallback.records;
          sourceHealth.pullpush.status = outcome.fallback.status;
          if (outcome.fallback.error) sourceHealth.pullpush.errors.push(outcome.fallback.error);
          if (outcome.fallback.error) sourceReport.pullpush.errors.push(`${kind}: ${outcome.fallback.error}`);
        }
        const merged = mergeIntoStream(kind, outcome.rows);
        await persistBatch(kind, merged.persisted);
      } else {
        const message = result.reason?.message || 'Archive request failed.';
        sourceHealth['arctic-shift'].status = classifySourceError(result.reason);
        sourceHealth['arctic-shift'].errors.push(message);
        sourceReport['arctic-shift'].errors.push(`${kind}: ${message}`);
        streamFor(kind).lastError = message;
      }
      state.progress.records = state.posts.items.length + state.comments.items.length;
      render();
    }

    const primaryErrors = sourceReport['arctic-shift'].errors.length;
    const fallbackErrors = sourceReport.pullpush.errors.length;
    state.runReport = {
      mode: 'fast',
      scanComplete: false,
      requests: state.progress.requests + sourceReport.pullpush.requests,
      unresolvedWindows: [],
      sourceHealth,
      sourceLineage: { arcticShiftAndPullPushSharePushshiftDerivedLineage: true },
      sources: sourceReport,
      totals: { posts: state.posts.items.length, comments: state.comments.items.length, uniqueRecords: state.posts.items.length + state.comments.items.length },
      warnings: [
        'Fast mode retrieves a bounded newest sample only.',
        'PullPush is a supplementary Pushshift-derived fallback, not an independent confirmation.',
        ...(primaryErrors ? ['Arctic Shift failed or returned no rows for at least one stream.'] : []),
        ...(fallbackErrors ? ['PullPush fallback was unavailable for at least one stream.'] : []),
      ],
    };
    await persistBatch('post', []);

    const freshCount = Object.values(byKind).reduce((sum, item) => sum + (item.rows?.length || 0), 0);
    const sourceNames = [...new Set(Object.values(byKind).map((item) => item.selectedSource).filter(Boolean))];
    let message = `Fast search retrieved ${state.posts.items.length.toLocaleString()} saved posts and ${state.comments.items.length.toLocaleString()} saved comments.`;
    if (!freshCount && (primaryErrors || fallbackErrors)) message += ' No online source responded; previously saved records were preserved.';
    else message += sourceNames.length ? ` Sources: ${sourceNames.map((x) => SOURCE_CATALOG[x].label).join(', ')}.` : '';
    updateStatus(message);
    await writeAutomaticBackup().catch((error) => console.warn('[Reddit Reader] Automatic backup failed', error));
  } catch (error) {
    if (error.name === 'AbortError') updateStatus('Fast search cancelled. Retrieved records have been kept.');
    else updateStatus(`Fast search stopped: ${error.message}`);
  } finally {
    state.scanRunning = false;
    state.scanController = null;
    state.progress = { ...state.progress, stage: 'complete', message: 'Fast search complete', records: state.posts.items.length + state.comments.items.length };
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
    await writeAutomaticBackup().catch((error) => console.warn('[Reddit Reader] Automatic backup failed', error));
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
    version: '3.1.2',
    retrievalMode: state.runReport?.mode || 'unknown',
    exportedAt: new Date().toISOString(),
    username: state.user,
    totals: { posts: state.posts.items.length, comments: state.comments.items.length, uniqueRecords: state.posts.items.length + state.comments.items.length },
    providerUserIndex: state.profileMetadata,
    report: state.runReport,
    checkpoint: state.checkpoint,
    sourceCatalog: SOURCE_CATALOG,
    sourceLineage: state.runReport?.sourceLineage || null,
    sourceHealth: state.runReport?.sourceHealth || null,
    storage: state.storageInfo,
    streams: {
      posts: { records: state.posts.items.length, oldestUtc: Math.min(...state.posts.items.map(dateOf).filter(Boolean), Infinity), newestUtc: Math.max(...state.posts.items.map(dateOf).filter(Boolean), 0) },
      comments: { records: state.comments.items.length, oldestUtc: Math.min(...state.comments.items.map(dateOf).filter(Boolean), Infinity), newestUtc: Math.max(...state.comments.items.map(dateOf).filter(Boolean), 0) },
    },
    limitations: [
      'The archive sources are incomplete and their indexed counts may be stale.',
      'Arctic Shift search has timestamp filters but no documented unique continuation token.',
      'Subreddit fan-out only uses communities returned by the provider interactions endpoint.',
      'Arctic Shift, PullPush and the Hugging Face Arctic Parquet mirror share Pushshift-derived lineage and do not constitute independent corroboration.',
      'Hugging Face Parquet data is a partial mirror; see its dataset stats before treating a missing month as no activity.',
      'The browser app cannot safely embed Reddit OAuth credentials; official Reddit verification is provided as an opt-in local script.',
      'Wayback checks establish that a URL snapshot was captured, not that the capture contains the exact same current record.',
      'IndexedDB is local to this browser origin. Configure a backup folder or export Backup ZIP to protect against browser-profile loss.',
    ],
  };
  downloadBlob(`reddit-reader-${state.user}-diagnostics.json`, 'application/json;charset=utf-8', JSON.stringify(payload, null, 2));
}

function normalizedRecordId(value) {
  return String(value || '').replace(/^t[13]_/, '').toLowerCase();
}

async function importVerificationPayload(json) {
  const entries = Array.isArray(json.records) ? json.records : [];
  let updated = 0;
  for (const entry of entries) {
    const kind = entry.kind === 'comment' ? 'comment' : 'post';
    const id = normalizedRecordId(entry.id);
    const stream = streamFor(kind);
    const index = stream.items.findIndex((row) => normalizedRecordId(row.id || row.name || row.permalink) === id);
    if (index < 0) continue;
    const row = { ...stream.items[index], __verification: { ...(stream.items[index].__verification || {}), [json.source]: {
      status: entry.status, checkedAt: json.checkedAt || new Date().toISOString(), details: entry.details || null,
      snapshots: entry.snapshots || undefined,
    } } };
    const existingSources = row.__sources || [];
    if (!existingSources.includes(json.source)) row.__sources = [...existingSources, json.source];
    row.__sourceFamilies = sourceFamilies(row.__sources);
    stream.items[index] = row;
    await saveRecords(state.user, kind, [row]);
    updated += 1;
  }
  updateStatus(`Imported ${updated.toLocaleString()} verification results. Verification metadata was attached to matching local records; no content was added from the verification source.`);
  render();
}

async function importBulkFile(file) {
  if (!file) return;
  try {
    let json;
    if (file.name.toLowerCase().endsWith('.zip')) {
      const backup = await parseReaderBackupZip(file);
      if (state.user && backup.username && backup.username.toLowerCase() !== state.user.toLowerCase()) {
        throw new Error(`Backup belongs to u/${backup.username}, but the current profile is u/${state.user}. Search that profile before restoring.`);
      }
      if (!state.user) {
        state.user = backup.username;
        $('username').value = backup.username;
        $('profile').classList.remove('hidden');
        $('toolbar').classList.remove('hidden');
      }
      json = backup;
      state.profileMetadata = backup.profile?.profileMetadata || state.profileMetadata;
      state.runReport = backup.profile?.runReport || state.runReport;
      state.checkpoint = backup.profile?.checkpoint || state.checkpoint;
    } else {
      json = JSON.parse(await file.text());
    }

    if (json.verificationType || ['reddit-official-api', 'wayback-machine'].includes(json.source)) {
      await importVerificationPayload(json);
      return;
    }

    const importedAuthor = json.username || json.manifest?.username;
    if (importedAuthor && state.user && importedAuthor.toLowerCase() !== state.user.toLowerCase()) {
      throw new Error(`File belongs to u/${importedAuthor}, not the current profile u/${state.user}.`);
    }
    if (!state.user && importedAuthor) {
      state.user = importedAuthor;
      $('username').value = importedAuthor;
      $('profile').classList.remove('hidden');
      $('toolbar').classList.remove('hidden');
    }

    const posts = Array.isArray(json.posts) ? json.posts : [];
    const comments = Array.isArray(json.comments) ? json.comments : [];
    if (!posts.length && !comments.length && Array.isArray(json.records)) {
      for (const row of json.records) (row.type === 'comment' || row.kind === 'comment' ? comments : posts).push(row);
    }
    const importSource = json.source === 'Hugging Face open-index/arctic Parquet mirror'
      ? 'hf-open-index-arctic'
      : json.source === 'Arctic Shift monthly dumps' || json.source === 'Arctic Shift public archive'
        ? 'arctic-shift-dump'
        : 'imported-backup';
    const mark = (kind, rows) => rows.map((row) => ({
      ...row,
      __kind: kind,
      __sources: row.__sources?.length ? row.__sources : [importSource],
      __sourceFamilies: row.__sourceFamilies?.length ? row.__sourceFamilies : sourceFamilies(row.__sources?.length ? row.__sources : [importSource]),
    }));
    const beforePosts = state.posts.items.length;
    const beforeComments = state.comments.items.length;
    const mergedPosts = mergeIntoStream('post', mark('post', posts));
    const mergedComments = mergeIntoStream('comment', mark('comment', comments));
    await persistBatch('post', mergedPosts.persisted);
    await persistBatch('comment', mergedComments.persisted);
    if (json.profile) {
      state.profileMetadata = json.profile.profileMetadata || state.profileMetadata;
      state.runReport = json.profile.runReport || state.runReport;
      state.checkpoint = json.profile.checkpoint || state.checkpoint;
      await persistBatch('post', []);
    }
    const newPosts = state.posts.items.length - beforePosts;
    const newComments = state.comments.items.length - beforeComments;
    updateStatus(`Imported ${newPosts.toLocaleString()} new posts and ${newComments.toLocaleString()} new comments. Existing records and provenance were retained.`);
    await writeAutomaticBackup().catch((error) => console.warn('[Reddit Reader] Automatic backup failed', error));
    render();
  } catch (error) {
    updateStatus(`Could not import archive or verification file: ${error.message}`);
  } finally {
    $('bulkFile').value = '';
  }
}

function backupFileName(username, suffix = 'latest') {
  const safe = String(username || 'profile').replace(/[^a-z0-9_-]/gi, '_').slice(0, 20) || 'profile';
  return `reddit-reader-${safe}-${suffix}.zip`;
}

async function buildCurrentBackupBytes() {
  if (!state.user) throw new Error('Search a profile before creating a backup.');
  let saved = null;
  try { saved = await loadProfile(state.user); } catch (_) { /* current in-memory copy remains available */ }
  const posts = state.posts.items.length ? state.posts.items : (saved?.posts || []).map((row) => ({ ...row, __kind: 'post' }));
  const comments = state.comments.items.length ? state.comments.items : (saved?.comments || []).map((row) => ({ ...row, __kind: 'comment' }));
  return buildProfileBackupZip({
    username: state.user,
    profile: saved?.profile || { profileMetadata: state.profileMetadata, runReport: state.runReport, checkpoint: state.checkpoint },
    posts,
    comments,
    diagnostics: { exportedAt: new Date().toISOString(), runReport: state.runReport, sourceCatalog: SOURCE_CATALOG, storage: state.storageInfo },
  });
}

async function writeAutomaticBackup({ allowPermissionPrompt = false } = {}) {
  if (!state.user || (!state.posts.items.length && !state.comments.items.length)) return false;
  let handle;
  try { handle = await getSetting('backupDirectory'); }
  catch (_) { return false; }
  if (!handle) return false;
  let permission = await handle.queryPermission?.({ mode: 'readwrite' });
  if (permission !== 'granted' && allowPermissionPrompt) permission = await handle.requestPermission?.({ mode: 'readwrite' });
  if (permission !== 'granted') {
    state.backupFolderReady = false;
    return false;
  }
  const bytes = await buildCurrentBackupBytes();
  const date = new Date().toISOString().slice(0, 10);
  const names = [backupFileName(state.user, 'latest'), backupFileName(state.user, date)];
  for (const name of names) {
    const fileHandle = await handle.getFileHandle(name, { create: true });
    const writable = await fileHandle.createWritable();
    await writable.write(new Blob([bytes], { type: 'application/zip' }));
    await writable.close();
  }
  state.backupFolderReady = true;
  await saveProfileState(state.user, { backupFolderLastWrite: new Date().toISOString(), backupFolderNames: names });
  return true;
}

async function exportBackupZip({ promptFolder = false, download = true } = {}) {
  if (!state.user) return;
  try {
    const bytes = await buildCurrentBackupBytes();
    if (download) downloadBlob(backupFileName(state.user, new Date().toISOString().replace(/[:.]/g, '-')), 'application/zip', bytes);
    const saved = await writeAutomaticBackup({ allowPermissionPrompt: promptFolder });
    updateStatus(saved ? 'Backup ZIP exported and written to your selected backup folder.' : 'Backup ZIP exported. Local IndexedDB remains the working archive; automatic folder backup is not currently authorized.');
  } catch (error) {
    updateStatus(`Could not create backup ZIP: ${error.message}`);
  }
}

async function configureBackupFolder() {
  if (typeof window.showDirectoryPicker !== 'function') {
    updateStatus('Automatic folder backups require a supported Chromium browser on HTTPS or localhost. Use Backup ZIP for manual backups.');
    return;
  }
  try {
    const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
    const permission = await handle.requestPermission({ mode: 'readwrite' });
    if (permission !== 'granted') throw new Error('Write permission was not granted.');
    await setSetting('backupDirectory', handle);
    state.backupFolderReady = true;
    const saved = await writeAutomaticBackup({ allowPermissionPrompt: true });
    updateStatus(saved ? 'Automatic backups enabled. A latest and dated ZIP were written to the selected folder.' : 'Backup folder saved, but the first backup could not be written.');
  } catch (error) {
    if (error.name === 'AbortError') return;
    updateStatus(`Could not set automatic backup folder: ${error.message}`);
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
$('backupZip').addEventListener('click', () => exportBackupZip({ promptFolder: true }));
$('setBackupFolder').addEventListener('click', configureBackupFolder);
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

requestPersistentStorage().then((info) => { state.storageInfo = info; }).catch((error) => { state.storageInfo = { error: error.message }; });
getSetting('backupDirectory').then((handle) => { state.backupFolderReady = !!handle; }).catch(() => {});
render();
export { state, runFullRetrieval, mergedView, createCard, fetchFastWithFallback, mergeIntoStream };
