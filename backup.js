import { createStoredZip, readStoredZip } from './zip.js';
import { buildOfflineViewerHtml } from './offline-viewer.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function jsonBytes(value) { return encoder.encode(JSON.stringify(value, null, 2)); }
function jsonLines(rows) { return (rows || []).map((row) => JSON.stringify(row)).join('\n') + ((rows || []).length ? '\n' : ''); }

async function sha256Hex(bytes) {
  if (!globalThis.crypto?.subtle) return null;
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

export async function buildProfileBackupZip({ username, profile = null, posts = [], comments = [], diagnostics = null, receipt = null, snapshots = [], createdAt = new Date().toISOString() }) {
  if (!username) throw new Error('A username is required to create a backup.');
  const postText = jsonLines(posts);
  const commentText = jsonLines(comments);
  const files = [
    { name: 'profile.json', data: jsonBytes(profile || {}) },
    { name: 'posts.jsonl', data: encoder.encode(postText) },
    { name: 'comments.jsonl', data: encoder.encode(commentText) },
    { name: 'diagnostics.json', data: jsonBytes(diagnostics || {}) },
    { name: 'receipt.json', data: jsonBytes(receipt || {}) },
    { name: 'snapshots.json', data: jsonBytes(snapshots || []) },
    { name: 'offline.html', data: encoder.encode(buildOfflineViewerHtml(username)) },
    { name: 'README.txt', data: encoder.encode([
      'Reddit Reader local archive backup',
      `Username: ${username}`,
      `Created: ${createdAt}`,
      'This archive contains records stored by this Reddit Reader browser profile.',
      'Records retain per-source provenance metadata where available.',
      'Open offline.html after extracting the ZIP, then select posts.jsonl and comments.jsonl to browse without a network connection.',
      'The ZIP uses the uncompressed STORE method so the built-in browser restore can validate it without third-party libraries.',
      'This backup is a local research copy, not a guarantee of complete Reddit history.',
      '',
    ].join('\n')) },
  ];
  const checksums = [];
  for (const file of files) {
    const hash = await sha256Hex(file.data);
    checksums.push({ path: file.name, bytes: file.data.length, sha256: hash });
  }
  files.push({ name: 'checksums.json', data: jsonBytes({ algorithm: 'SHA-256', files: checksums }) });
  files.push({ name: 'manifest.json', data: jsonBytes({
    application: 'Reddit Reader',
    format: 'reddit-reader-profile-backup-v1',
    username,
    createdAt,
    counts: { posts: posts.length, comments: comments.length, uniqueRecords: posts.length + comments.length },
    recordFiles: ['posts.jsonl', 'comments.jsonl'],
    auxiliaryFiles: ['receipt.json', 'snapshots.json', 'diagnostics.json', 'offline.html'],
    snapshotCount: snapshots.length,
    receiptOutcome: receipt?.outcome || 'not-recorded',
    sourceLineages: {
      'arctic-shift': 'pushshift-derived archive family',
      pullpush: 'pushshift-derived archive family; overlapping lineage with Arctic Shift',
      'hf-open-index-arctic': 'repackaged Arctic Shift/Pushshift data; not independent',
      'arctic-shift-dump': 'Arctic Shift/Pushshift data; same archive lineage',
      'reddit-official-api': 'Reddit primary source; separate access path, subject to approval and data policies',
      'wayback-machine': 'Internet Archive web snapshots',
      'external-export': 'User-supplied export; original upstream lineage may be unknown',
    },
  }) });
  return createStoredZip(files);
}


async function verifyChecksums(entries) {
  const checksumBytes = entries.get('checksums.json');
  if (!checksumBytes || !globalThis.crypto?.subtle) return { supported: false, verified: 0 };
  let manifest;
  try { manifest = JSON.parse(decoder.decode(checksumBytes)); }
  catch { throw new Error('Backup checksums.json is malformed.'); }
  let verified = 0;
  for (const item of manifest.files || []) {
    const bytes = entries.get(item.path);
    if (!bytes) throw new Error(`Backup is missing ${item.path}.`);
    if (Number.isFinite(item.bytes) && bytes.length !== item.bytes) throw new Error(`Backup size check failed for ${item.path}.`);
    if (item.sha256) {
      const actual = await sha256Hex(bytes);
      if (actual && actual.toLowerCase() !== String(item.sha256).toLowerCase()) throw new Error(`Backup SHA-256 check failed for ${item.path}.`);
      if (actual) verified += 1;
    }
  }
  return { supported: true, verified };
}

function parseJsonLines(bytes) {
  const text = decoder.decode(bytes).trim();
  if (!text) return [];
  return text.split(/\r?\n/).filter(Boolean).map((line, index) => {
    try { return JSON.parse(line); }
    catch { throw new Error(`Invalid JSONL record at line ${index + 1}.`); }
  });
}

export async function parseReaderBackupZip(file) {
  const entries = await readStoredZip(file);
  await verifyChecksums(entries);
  const manifestBytes = entries.get('manifest.json');
  if (!manifestBytes) throw new Error('ZIP does not contain a Reddit Reader manifest.');
  const manifest = JSON.parse(decoder.decode(manifestBytes));
  if (manifest.format !== 'reddit-reader-profile-backup-v1') throw new Error('Unsupported Reddit Reader backup format.');
  const profileBytes = entries.get('profile.json');
  const diagnosticsBytes = entries.get('diagnostics.json');
  return {
    username: manifest.username,
    manifest,
    profile: profileBytes ? JSON.parse(decoder.decode(profileBytes)) : {},
    diagnostics: diagnosticsBytes ? JSON.parse(decoder.decode(diagnosticsBytes)) : {},
    receipt: entries.get('receipt.json') ? JSON.parse(decoder.decode(entries.get('receipt.json'))) : {},
    snapshots: entries.get('snapshots.json') ? JSON.parse(decoder.decode(entries.get('snapshots.json'))) : [],
    posts: parseJsonLines(entries.get('posts.jsonl') || new Uint8Array()),
    comments: parseJsonLines(entries.get('comments.jsonl') || new Uint8Array()),
  };
}
