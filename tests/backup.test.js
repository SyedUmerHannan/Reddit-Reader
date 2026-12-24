import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { buildProfileBackupZip, parseReaderBackupZip } from '../backup.js';
import { crc32, createStoredZip, readStoredZip } from '../zip.js';

function deflatedZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const plain = Buffer.from(entry.data, 'utf8');
    const compressed = deflateRawSync(plain);
    const crc = crc32(plain);
    const local = Buffer.alloc(30 + name.length + compressed.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(plain.length, 22);
    local.writeUInt16LE(name.length, 26);
    name.copy(local, 30);
    compressed.copy(local, 30 + name.length);
    locals.push(local);

    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(plain.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    centrals.push(central);
    offset += local.length;
  }
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

describe('local archive backup', () => {
  it('creates and restores a Reddit Reader backup ZIP with source provenance', async () => {
    const bytes = await buildProfileBackupZip({
      username: 'archive_tester',
      posts: [{ id: 'p1', title: 'Post', __kind: 'post', __sources: ['arctic-shift'] }],
      comments: [{ id: 'c1', body: 'Comment', __kind: 'comment', __sources: ['pullpush'] }],
      diagnostics: { count: 2 },
    });
    const restored = await parseReaderBackupZip(new Blob([bytes]));
    assert.equal(restored.username, 'archive_tester');
    assert.equal(restored.posts.length, 1);
    assert.equal(restored.comments.length, 1);
    assert.deepEqual(restored.posts[0].__sources, ['arctic-shift']);
    assert.equal(restored.diagnostics.count, 2);
  });

  it('reads normal DEFLATE-compressed ZIP files from the Python bulk extractor', async () => {
    const bytes = deflatedZip([
      { name: 'manifest.json', data: JSON.stringify({ format: 'reddit-reader-profile-backup-v1', username: 'zip_user' }) },
      { name: 'posts.jsonl', data: JSON.stringify({ id: 'p1', title: 'compressed' }) + '\n' },
      { name: 'comments.jsonl', data: '' },
    ]);
    const restored = await parseReaderBackupZip(new Blob([bytes]));
    assert.equal(restored.username, 'zip_user');
    assert.equal(restored.posts[0].id, 'p1');
  });

  it('includes a collection receipt, snapshots and a usable offline reader', async () => {
    const bytes = await buildProfileBackupZip({
      username: 'snapshot_user',
      posts: [{ id: 'p1', title: 'A post' }],
      comments: [],
      receipt: { outcome: 'bounded-sample', counts: { uniqueRecords: 1 } },
      snapshots: [{ id: 'snap-1', username: 'snapshot_user', refs: [] }],
    });
    const entries = await readStoredZip(bytes);
    assert.ok(entries.has('offline.html'));
    assert.match(new TextDecoder().decode(entries.get('offline.html')), /posts\.jsonl/);
    const restored = await parseReaderBackupZip(new Blob([bytes]));
    assert.equal(restored.receipt.outcome, 'bounded-sample');
    assert.equal(restored.snapshots.length, 1);
  });

  it('reads ZIP entries written with the no-compression STORE method', async () => {
    const zip = createStoredZip([{ name: 'note.txt', data: 'recovery ok' }]);
    const entries = await readStoredZip(zip);
    assert.equal(new TextDecoder().decode(entries.get('note.txt')), 'recovery ok');
  });
});

describe('offline reader safety', () => {
  it('embeds profile names as escaped JavaScript values and uses DOM text nodes', async () => {
    const { buildOfflineViewerHtml } = await import('../offline-viewer.js');
    const html = buildOfflineViewerHtml('</script><img src=x>');
    assert.ok(!html.includes('const username="</script>'));
    assert.match(html, /textContent/);
    assert.doesNotMatch(html, /<script[^>]+src=/i);
    assert.match(html, /No network connection is used/);
  });
});
