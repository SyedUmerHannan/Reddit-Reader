/** Reddit Reader 3.2.0 — local archive, snapshots, collection receipts and import tools. */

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
import { fetchHistory } from './history.js';
import { loadProfile, saveProfileState, saveRecords, getSetting, setSetting, requestPersistentStorage, listStoredProfiles, saveSnapshot, listSnapshots, saveSnapshots } from './storage.js';
import { buildProfileBackupZip, parseReaderBackupZip } from './backup.js';
import { SOURCE_CATALOG, sourceFamilies } from './source-catalog.js';
import { createProfileSnapshot, compareSnapshots, summarizeArchive, buildCollectionReceipt } from './archive-history.js';
import { parseCsvRows, parseJsonLines, normalizeExternalExport } from './importers.js';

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
  snapshots: [],
  localProfiles: [],
  lastSnapshot: null,
  lastSnapshotDiff: null,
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
      engineVersion: 4,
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
  const sourceLabels = (row.__sources || []).map((source) => SOURCE_CATALOG[source]?.label || source);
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
  $('runBtn').textContent = state.scanRunning ? 'Searching…' : 'Search';
  $('cancelBtn').classList.toggle('hidden', !state.scanRunning);
  $('exportJson').disabled = !allItems.length || state.scanRunning;
  $('exportCsv').disabled = !allItems.length || state.scanRunning;
  $('exportDiagnostics').disabled = !state.user || state.scanRunning;
  $('backupZip').disabled = !state.user || (!state.posts.items.length && !state.comments.items.length) || state.scanRunning;
  $('importBulk').disabled = state.scanRunning;
  $('saveSnapshot').disabled = !state.user || (!state.posts.items.length && !state.comments.items.length) || state.scanRunning;
  $('compareSnapshots').disabled = !state.user || state.snapshots.length < 2 || state.scanRunning;
  $('exportReceipt').disabled = !state.user || state.scanRunning;
  $('exportSnapshotDiff').disabled = !state.lastSnapshotDiff || state.scanRunning;
  $('archiveSummary').disabled = !state.user || (!state.posts.items.length && !state.comments.items.length);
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

async function runSearch() {
  if (state.scanRunning) return;
  let author;
  try { author = normalizeUsername($('username').value); }
  catch (error) { updateStatus(error.message); return; }

  state.scanRunning = true;
  state.scanController = new AbortController();
  const { signal } = state.scanController;
  try {
    // Reuse a saved profile whatever capitalization was typed.
    const profiles = await listStoredProfiles().catch(() => []);
    author = profiles.find((p) => p.username.toLowerCase() === author.toLowerCase())?.username || author;
    if (author.toLowerCase() !== state.user.toLowerCase()) {
      Object.assign(state, { user: author, posts: createStream(), comments: createStream(), profileMetadata: null, runReport: null, checkpoint: null, snapshots: [], lastSnapshotDiff: null });
      try { restoreSaved(await loadProfile(author)); }
      catch (error) { state.storageAvailable = false; state.storageWarning = error.message; }
    }
    state.renderLimit = RENDER_PAGE_SIZE;
    state.progress = { stage: 'search', message: 'Searching', requests: 0, records: state.posts.items.length + state.comments.items.length };
    $('profile').classList.remove('hidden');
    $('toolbar').classList.remove('hidden');
    history.replaceState(null, '', `#${encodeURIComponent(author)}`);
    updateStatus('');
    render();

    let added = 0;
    const results = await Promise.allSettled(['post', 'comment'].map((kind) => fetchHistory({
      kind, author, signal,
      onWait: () => updateStatus('The archive asked us to slow down. Waiting, then continuing…'),
      onRows: async (rows, source) => {
        const merged = mergeIntoStream(kind, tagSourceRows(rows, source, `history:${kind}`));
        added += merged.added.length;
        await persistBatch(kind, merged.persisted);
        const all = [...state.posts.items, ...state.comments.items];
        const oldest = Math.min(...rows.map(dateOf).filter(Boolean));
        updateStatus('');
        updateProgress({ requests: state.progress.requests + 1, records: all.length, message: `${kind}s back to ${formatUtc(oldest)}` });
        render();
      },
    })));
    if (signal.aborted) {
      updateStatus(`Cancelled. ${added.toLocaleString()} new records were kept.`);
      return;
    }
    const failed = results.find((r) => r.status === 'rejected');
    if (failed) throw failed.reason;
    const complete = results.every((r) => r.value.complete);
    const errors = results.flatMap((r) => r.value.errors);
    const total = state.posts.items.length + state.comments.items.length;
    state.runReport = {
      mode: 'history', scanComplete: complete, requests: state.progress.requests, unresolvedWindows: [],
      sources: Object.fromEntries(['arctic-shift', 'pullpush'].map((name) => [name, { errors: errors.filter((e) => e.startsWith(`${name}:`)) }])),
      totals: { posts: state.posts.items.length, comments: state.comments.items.length, uniqueRecords: total },
    };
    await persistBatch('post', []);
    if (total) await saveCurrentSnapshot('history');
    const oldest = total ? ` Oldest: ${formatUtc(Math.min(...[...state.posts.items, ...state.comments.items].map(dateOf).filter(Boolean)))}.` : '';
    updateStatus(`${added.toLocaleString()} new, ${total.toLocaleString()} saved.${oldest}${complete ? ' Reached the end of Arctic Shift.' : ' Arctic Shift stopped early, search again to retry.'}${errors.length ? ` Problems: ${[...new Set(errors)].join('; ')}` : ''}`);
    await writeAutomaticBackup().catch((error) => console.warn('[Reddit Reader] Automatic backup failed', error));
  } catch (error) {
    updateStatus(`Search stopped: ${error.message}`);
  } finally {
    state.scanRunning = false;
    state.scanController = null;
    state.progress = { ...state.progress, stage: 'complete' };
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
    version: '3.2.0',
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
      if (backup.snapshots?.length) await saveSnapshots(backup.snapshots);
    } else if (/\.(jsonl|ndjson)$/i.test(file.name)) {
      const kind = /comment/i.test(file.name) ? 'comment' : 'post';
      const text = await file.text();
      const rows = parseJsonLines(text);
      const inferredAuthor = rows.find((row) => row.author)?.author || state.user;
      json = { username: inferredAuthor, source: 'external-jsonl-export', posts: kind === 'post' ? rows : [], comments: kind === 'comment' ? rows : [] };
    } else if (/\.csv$/i.test(file.name)) {
      const rows = parseCsvRows(await file.text()).map((row) => ({
        ...row,
        created_utc: Number(row.created_utc || row.created || 0) || row.created_utc || row.created,
        score: Number(row.score || 0),
      }));
      const isComment = (row) => /comment/i.test(String(row.type || row.kind)) || row.link_id != null || row.parent_id != null || (row.body != null && row.body !== '' && !row.title);
      const comments = rows.filter(isComment);
      const posts = rows.filter((row) => !isComment(row)).map((row) => ({ ...row, selftext: row.selftext ?? row.body ?? '' }));
      const inferredAuthor = rows.find((row) => row.author)?.author || state.user;
      json = { username: inferredAuthor, source: 'external-csv-export', posts, comments };
    } else {
      json = normalizeExternalExport(JSON.parse(await file.text()));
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
    const importSource = ['external-jsonl-export', 'external-csv-export'].includes(json.source) ? 'external-export'
      : json.source === 'Hugging Face open-index/arctic Parquet mirror'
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
    if (Array.isArray(json.snapshots) && json.snapshots.length) {
      const validSnapshots = json.snapshots.filter((snapshot) => String(snapshot.username || '').toLowerCase() === state.user.toLowerCase());
      await saveSnapshots(validSnapshots);
    }
    await saveCurrentSnapshot('import');
    await writeAutomaticBackup().catch((error) => console.warn('[Reddit Reader] Automatic backup failed', error));
    render();
    await refreshLocalArchiveTools();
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
  const snapshots = await listSnapshots(state.user, 100);
  const receipt = buildCollectionReceipt({ username: state.user, mode: state.runReport?.mode || 'local-archive', runReport: state.runReport, posts, comments, snapshot: snapshots[0] || null });
  return buildProfileBackupZip({
    username: state.user,
    profile: saved?.profile || { profileMetadata: state.profileMetadata, runReport: state.runReport, checkpoint: state.checkpoint },
    posts, comments, snapshots, receipt,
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


function formatUtc(value) {
  if (!value) return 'unknown';
  try { return new Date(value * 1000).toISOString().slice(0, 10); }
  catch { return 'unknown'; }
}

async function refreshLocalArchiveTools() {
  const profiles = await listStoredProfiles();
  state.localProfiles = profiles.sort((a, b) => String(a.username).localeCompare(String(b.username)));
  const select = $('localProfileSelect');
  if (select) {
    const previous = select.value;
    select.replaceChildren();
    const placeholder = el('option', null, 'Select a saved profile');
    placeholder.value = '';
    select.append(placeholder);
    for (const profile of state.localProfiles) {
      const option = el('option', null, `${profile.username} · ${Number(profile.posts?.records || 0)} posts · ${Number(profile.comments?.records || 0)} comments`);
      option.value = profile.username;
      select.append(option);
    }
    if (state.user && state.localProfiles.some((profile) => profile.username === state.user)) select.value = state.user;
    else if (previous && state.localProfiles.some((profile) => profile.username === previous)) select.value = previous;
  }
  if (state.user) state.snapshots = await listSnapshots(state.user, 50);
  else state.snapshots = [];
  render();
}

async function saveCurrentSnapshot(mode = state.runReport?.mode || 'manual') {
  if (!state.user || (!state.posts.items.length && !state.comments.items.length)) return null;
  try {
    const snapshot = createProfileSnapshot({
      username: state.user,
      posts: state.posts.items,
      comments: state.comments.items,
      mode,
      runReport: state.runReport,
    });
    await saveSnapshot(snapshot);
    state.lastSnapshot = snapshot;
    state.lastSnapshotDiff = null;
    state.snapshots = await listSnapshots(state.user, 50);
    await saveProfileState(state.user, {
      posts: { records: state.posts.items.length },
      comments: { records: state.comments.items.length },
      profileMetadata: state.profileMetadata,
      runReport: state.runReport,
      checkpoint: state.checkpoint,
      latestSnapshotId: snapshot.id,
      engineVersion: 4,
    });
    await refreshLocalArchiveTools();
    return snapshot;
  } catch (error) {
    updateStatus(`Records were saved, but the profile snapshot could not be saved: ${error.message}`);
    return null;
  }
}

function showArchiveToolOutput(text) {
  const output = $('archiveToolsOutput');
  if (output) output.textContent = text;
}

async function loadSelectedLocalArchive() {
  const username = $('localProfileSelect')?.value;
  if (!username) { showArchiveToolOutput('Select a saved profile first.'); return; }
  try {
    const saved = await loadProfile(username);
    state.user = username;
    state.posts = createStream();
    state.comments = createStream();
    state.profileMetadata = null;
    state.runReport = null;
    state.checkpoint = null;
    state.lastSnapshotDiff = null;
    restoreSaved(saved);
    $('username').value = username;
    $('profile').classList.remove('hidden');
    $('toolbar').classList.remove('hidden');
    history.replaceState(null, '', `#${encodeURIComponent(username)}`);
    state.renderLimit = RENDER_PAGE_SIZE;
    state.snapshots = await listSnapshots(username, 50);
    showArchiveToolOutput(`Loaded local archive for u/${username}: ${state.posts.items.length.toLocaleString()} posts and ${state.comments.items.length.toLocaleString()} comments. No network request was made.`);
    await refreshLocalArchiveTools();
    render();
  } catch (error) {
    showArchiveToolOutput(`Could not load local archive: ${error.message}`);
  }
}

function exportCollectionReceipt() {
  if (!state.user) return;
  const receipt = buildCollectionReceipt({
    username: state.user,
    mode: state.runReport?.mode || 'local-archive',
    runReport: state.runReport,
    posts: state.posts.items,
    comments: state.comments.items,
    snapshot: state.snapshots[0] || state.lastSnapshot,
  });
  downloadBlob(`reddit-reader-${state.user}-receipt.json`, 'application/json;charset=utf-8', JSON.stringify(receipt, null, 2));
  showArchiveToolOutput(`Collection receipt exported. Outcome: ${receipt.outcome}. Records: ${receipt.counts.uniqueRecords}. Unresolved windows: ${receipt.unresolvedWindows.length}.`);
}

function compareLatestSnapshots() {
  if (state.snapshots.length < 2) {
    showArchiveToolOutput('At least two saved snapshots are required. Save a snapshot after another collection to compare changes.');
    return;
  }
  const [latest, previous] = state.snapshots;
  try {
    const diff = compareSnapshots(previous, latest);
    state.lastSnapshotDiff = diff;
    $('exportSnapshotDiff').disabled = false;
    const changedLines = diff.changed.slice(0, 20).map((entry) => `  ${entry.after.kind} ${entry.after.id}: ${entry.changedFields.join(', ') || 'content changed'}`);
    const summary = [
      `Snapshot comparison for u/${diff.username}`,
      `Snapshot IDs: ${diff.earlierSnapshotId} -> ${diff.laterSnapshotId}`,
      `Earlier: ${diff.earlierCreatedAt}`,
      `Later:   ${diff.laterCreatedAt}`,
      '',
      `Newly observed: ${diff.counts.added}`,
      `Changed content: ${diff.counts.changed}`,
      `Unchanged: ${diff.counts.unchanged}`,
      `No longer observed: ${diff.counts.noLongerObserved}`,
      '',
      'Changed records (first 20):',
      ...(changedLines.length ? changedLines : ['  none']),
      '',
      diff.note,
      '',
      'This comparison measures what each collection observed. It does not prove deletion or a complete history.',
    ].join('\n');
    showArchiveToolOutput(summary);
  } catch (error) {
    showArchiveToolOutput(`Snapshot comparison failed: ${error.message}`);
  }
}

function exportSnapshotDiff() {
  if (!state.lastSnapshotDiff) { compareLatestSnapshots(); if (!state.lastSnapshotDiff) return; }
  downloadBlob(`reddit-reader-${state.user}-snapshot-diff.json`, 'application/json;charset=utf-8', JSON.stringify(state.lastSnapshotDiff, null, 2));
}

function showArchiveSummary() {
  const summary = summarizeArchive(state.posts.items, state.comments.items);
  const lines = [
    `Local archive: u/${state.user}`,
    `Posts: ${summary.counts.posts}`,
    `Comments: ${summary.counts.comments}`,
    `Unique records (posts + comments): ${summary.counts.uniqueRecords}`,
    `Date range: ${formatUtc(summary.dateRange.oldestUtc)} to ${formatUtc(summary.dateRange.newestUtc)}`,
    `Subreddits represented: ${summary.subredditCount}`,
    `Recorded content conflicts: ${summary.conflictCount}`,
    '', 'Top subreddits:',
    ...(summary.topSubreddits.length ? summary.topSubreddits.map((row) => `  r/${row.name}: ${row.count}`) : ['  none']),
    '', 'Source record counts:',
    ...(summary.sources.length ? summary.sources.map((row) => `  ${row.name}: ${row.count}`) : ['  no source metadata']),
    '', 'Monthly activity:',
    ...(summary.months.length ? summary.months.map((row) => `  ${row.month}: ${row.count}`) : ['  no dated records']),
  ];
  showArchiveToolOutput(lines.join('\n'));
}

// Events: Fast is the quick sample; Full runs multi-route historical retrieval.
$('searchForm').addEventListener('submit', (event) => {
  event.preventDefault();
  runSearch();
});
$('cancelBtn').addEventListener('click', cancelRetrieval);
$('exportJson').addEventListener('click', () => exportRecords('json'));
$('exportCsv').addEventListener('click', () => exportRecords('csv'));
$('exportDiagnostics').addEventListener('click', exportDiagnostics);
$('backupZip').addEventListener('click', () => exportBackupZip({ promptFolder: true }));
$('setBackupFolder').addEventListener('click', configureBackupFolder);
$('importBulk').addEventListener('click', () => $('bulkFile').click());
$('bulkFile').addEventListener('change', async (event) => { const files = [...(event.target.files || [])]; for (const file of files) await importBulkFile(file); });
$('loadLocalArchive').addEventListener('click', loadSelectedLocalArchive);
$('saveSnapshot').addEventListener('click', async () => { const snapshot = await saveCurrentSnapshot('manual'); if (snapshot) showArchiveToolOutput(`Snapshot saved: ${snapshot.counts.uniqueRecords} records at ${snapshot.createdAt}.`); });
$('compareSnapshots').addEventListener('click', compareLatestSnapshots);
$('exportSnapshotDiff').addEventListener('click', exportSnapshotDiff);
$('exportReceipt').addEventListener('click', exportCollectionReceipt);
$('archiveSummary').addEventListener('click', showArchiveSummary);
$('localProfileSelect').addEventListener('change', () => { if ($('localProfileSelect').value) $('username').value = $('localProfileSelect').value; });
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
  runSearch();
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
refreshLocalArchiveTools().catch(() => {});
render();
export { state, runSearch, mergedView, createCard, mergeIntoStream };
