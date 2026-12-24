/** Small, deterministic archive summaries and snapshot-diff helpers. */
import { dateOf, itemId } from './core.js';

const FINGERPRINT_FIELDS = [
  'author', 'subreddit', 'created_utc', 'title', 'selftext', 'body',
  'url', 'permalink', 'link_id', 'parent_id', 'score', 'num_comments',
  'edited', 'link_flair_text',
];

export function fingerprintRecord(row = {}) {
  const payload = {};
  for (const field of FINGERPRINT_FIELDS) {
    if (row[field] != null) payload[field] = row[field];
  }
  const text = JSON.stringify(payload);
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function reference(kind, row) {
  const fieldFingerprints = {};
  for (const field of FINGERPRINT_FIELDS) {
    if (row[field] != null) fieldFingerprints[field] = fingerprintRecord({ [field]: row[field] });
  }
  return {
    key: `${kind}:${itemId(row)}`,
    kind,
    id: itemId(row),
    fingerprint: fingerprintRecord(row),
    fieldFingerprints,
    createdUtc: dateOf(row) || null,
    subreddit: row.subreddit || null,
  };
}

export function createProfileSnapshot({ username, posts = [], comments = [], mode = 'unknown', runReport = null, createdAt = new Date().toISOString() }) {
  if (!username) throw new Error('A username is required for a snapshot.');
  const refs = [
    ...posts.map((row) => reference('post', row)),
    ...comments.map((row) => reference('comment', row)),
  ];
  const times = refs.map((row) => row.createdUtc).filter((value) => Number.isFinite(value) && value > 0);
  return {
    id: `${username.toLowerCase()}|${createdAt}|${Math.random().toString(36).slice(2, 8)}`,
    username,
    createdAt,
    mode,
    counts: { posts: posts.length, comments: comments.length, uniqueRecords: refs.length },
    oldestUtc: times.length ? Math.min(...times) : null,
    newestUtc: times.length ? Math.max(...times) : null,
    refs,
    runSummary: summarizeRun(runReport),
  };
}

function summarizeRun(report) {
  if (!report || typeof report !== 'object') return null;
  return {
    mode: report.mode || null,
    scanComplete: report.scanComplete === true,
    requests: Number(report.requests || 0),
    unresolvedWindows: Array.isArray(report.unresolvedWindows) ? report.unresolvedWindows.length : 0,
    sources: Object.fromEntries(Object.entries(report.sources || {}).map(([name, source]) => [name, {
      requests: Number(source.requests || 0),
      records: Number(source.records || 0),
      errors: Array.isArray(source.errors) ? source.errors.length : 0,
    }])),
  };
}

export function compareSnapshots(earlier, later) {
  if (!earlier || !later) throw new Error('Two snapshots are required.');
  if (String(earlier.username).toLowerCase() !== String(later.username).toLowerCase()) {
    throw new Error('Snapshots belong to different profiles.');
  }
  const before = new Map((earlier.refs || []).map((row) => [row.key, row]));
  const after = new Map((later.refs || []).map((row) => [row.key, row]));
  const added = [];
  const changed = [];
  const noLongerObserved = [];
  let unchanged = 0;
  for (const [key, row] of after) {
    const previous = before.get(key);
    if (!previous) added.push(row);
    else if (previous.fingerprint !== row.fingerprint) {
      const fields = new Set([...Object.keys(previous.fieldFingerprints || {}), ...Object.keys(row.fieldFingerprints || {})]);
      const changedFields = [...fields].filter((field) => previous.fieldFingerprints?.[field] !== row.fieldFingerprints?.[field]);
      changed.push({ before: previous, after: row, changedFields });
    }
    else unchanged += 1;
  }
  for (const [key, row] of before) if (!after.has(key)) noLongerObserved.push(row);
  return {
    username: later.username,
    earlierSnapshotId: earlier.id,
    laterSnapshotId: later.id,
    earlierCreatedAt: earlier.createdAt,
    laterCreatedAt: later.createdAt,
    counts: { added: added.length, changed: changed.length, unchanged, noLongerObserved: noLongerObserved.length },
    added,
    changed,
    // Absence in a later collection is not proof of deletion.
    noLongerObserved,
    note: 'No longer observed means absent from the later collection only. It does not prove the Reddit item was deleted.',
  };
}

export function summarizeArchive(posts = [], comments = []) {
  const records = [
    ...posts.map((row) => ({ ...row, __kind: 'post' })),
    ...comments.map((row) => ({ ...row, __kind: 'comment' })),
  ];
  const subredditCounts = new Map();
  const sourceCounts = new Map();
  const monthCounts = new Map();
  const times = [];
  let conflicts = 0;
  for (const row of records) {
    const subreddit = String(row.subreddit || '(unknown)');
    subredditCounts.set(subreddit, (subredditCounts.get(subreddit) || 0) + 1);
    for (const source of row.__sources || []) sourceCounts.set(source, (sourceCounts.get(source) || 0) + 1);
    const time = dateOf(row);
    if (time > 0) {
      times.push(time);
      const date = new Date(time * 1000);
      const month = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
      monthCounts.set(month, (monthCounts.get(month) || 0) + 1);
    }
    if (row.__conflicts?.length) conflicts += row.__conflicts.length;
  }
  const sorted = (map) => [...map.entries()].sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count }));
  const months = [...monthCounts.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([month, count]) => ({ month, count }));
  return {
    counts: { posts: posts.length, comments: comments.length, uniqueRecords: records.length },
    dateRange: times.length ? {
      oldestUtc: Math.min(...times), newestUtc: Math.max(...times),
    } : { oldestUtc: null, newestUtc: null },
    subredditCount: subredditCounts.size,
    topSubreddits: sorted(subredditCounts).slice(0, 20),
    sources: sorted(sourceCounts),
    months,
    conflictCount: conflicts,
  };
}

export function buildCollectionReceipt({ username, mode, runReport, posts = [], comments = [], createdAt = new Date().toISOString(), snapshot = null }) {
  const summary = summarizeArchive(posts, comments);
  const unresolved = Array.isArray(runReport?.unresolvedWindows) ? runReport.unresolvedWindows : [];
  const sources = Object.fromEntries(Object.entries(runReport?.sources || {}).map(([name, value]) => [name, {
    enabled: value.enabled !== false,
    requests: Number(value.requests || 0),
    records: Number(value.records || 0),
    errors: value.errors || [],
    warnings: value.warnings || [],
  }]));
  return {
    application: 'Reddit Reader',
    format: 'reddit-reader-collection-receipt-v1',
    username,
    mode: mode || runReport?.mode || 'unknown',
    createdAt,
    outcome: !runReport ? 'local-only-or-not-run'
      : runReport.scanComplete === true && unresolved.length === 0 ? 'provider-scan-finished'
        : mode === 'fast' ? 'bounded-sample' : 'partial-or-unresolved',
    counts: summary.counts,
    dateRange: summary.dateRange,
    sources,
    unresolvedWindows: unresolved,
    sourceHealth: runReport?.sourceHealth || {},
    snapshotId: snapshot?.id || null,
    limitations: [
      'A finished provider scan does not prove complete Reddit history.',
      'Missing records can reflect archive collection gaps, endpoint limits, deleted content, or failed requests.',
      'Records absent from a later snapshot are not automatically classified as deleted.',
    ],
  };
}
