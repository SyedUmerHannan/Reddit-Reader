import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseCsvRows, parseJsonLines, normalizeExternalExport } from '../importers.js';

describe('external import formats', () => {
  it('parses quoted CSV commas, escaped quotes and embedded newlines', () => {
    const rows = parseCsvRows('type,id,title,body\r\npost,p1,"Title, with comma","line one\nline two"\r\ncomment,c1,"Say ""hello""",reply');
    assert.equal(rows.length, 2);
    assert.equal(rows[0].title, 'Title, with comma');
    assert.equal(rows[0].body, 'line one\nline two');
    assert.equal(rows[1].title, 'Say "hello"');
  });

  it('rejects malformed CSV rather than silently shifting columns', () => {
    assert.throws(() => parseCsvRows('type,id\npost,p1,unexpected'), /more columns/);
    assert.throws(() => parseCsvRows('type,id\npost,"unterminated'), /unterminated/);
  });

  it('parses newline-delimited JSON with line-specific errors', () => {
    assert.deepEqual(parseJsonLines('{"id":"p1"}\n{"id":"p2"}\n'), [{ id: 'p1' }, { id: 'p2' }]);
    assert.throws(() => parseJsonLines('{"id":"p1"}\nnot-json'), /line 2/);
  });

  it('normalizes common post/comment export shapes', () => {
    const normalized = normalizeExternalExport({ records: [
      { id: 'p1', type: 'post', title: 'Post' },
      { id: 'c1', type: 'comment', body: 'Comment' },
    ] });
    assert.equal(normalized.posts[0].id, 'p1');
    assert.equal(normalized.comments[0].id, 'c1');
  });
});
