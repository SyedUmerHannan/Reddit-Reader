import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { fetchArchivePage, fetchUserMetadata, parseMonthlyAggregate, parseUserMetadata, recoverSaturatedWindow, requestJson } from '../archive-client.js';

describe('Arctic Shift request construction', () => {
  it('uses limit=auto, explicit fields, and the timestamp cursor', async () => {
    let requested;
    const rows = await fetchArchivePage({
      kind: 'post', author: 'tester', before: 123,
      fetchImpl: async (url) => {
        requested = new URL(url);
        return { ok: true, json: async () => ({ data: [{ id: 'abc', created_utc: 100 }] }) };
      },
    });
    assert.equal(requested.searchParams.get('author'), 'tester');
    assert.equal(requested.searchParams.get('limit'), 'auto');
    assert.equal(requested.searchParams.get('sort'), 'desc');
    assert.equal(requested.searchParams.get('before'), '123');
    assert.match(requested.searchParams.get('fields'), /created_utc/);
    assert.equal(rows.length, 1);
  });

  it('reads best-effort user-index counts and earliest activity dates', async () => {
    const metadata = await fetchUserMetadata({
      author: 'tester',
      fetchImpl: async (url) => {
        const parsed = new URL(url);
        assert.equal(parsed.pathname, '/api/users/search');
        assert.equal(parsed.searchParams.get('author'), 'tester');
        return { ok: true, json: async () => ({ data: [{ author: 'tester', _meta: {
          num_posts: 1000, num_comments: 2500, earliest_post_at: 120, earliest_comment_at: 90,
        } }] }) };
      },
    });
    assert.equal(metadata.indexedPosts, 1000);
    assert.equal(metadata.indexedComments, 2500);
    assert.equal(metadata.earliestPostUtc, 120);
    assert.equal(parseUserMetadata({ data: [] }), null);
  });

  it('retries a 503 and succeeds', async () => {
    let calls = 0;
    const result = await requestJson('https://example.test', {
      maxRetries: 1,
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) return { ok: false, status: 503, headers: { get: () => null } };
        return { ok: true, json: async () => ({ ok: true }) };
      },
    });
    assert.equal(calls, 2);
    assert.deepEqual(result, { ok: true });
  });

  it('uses rate-limit reset header for 429 retry delay', async () => {
    let calls = 0;
    const started = Date.now();
    const result = await requestJson('https://example.test', {
      maxRetries: 1,
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) return {
          ok: false, status: 429,
          headers: { get: (name) => name === 'X-RateLimit-Reset' ? '0.01' : null },
        };
        return { ok: true, json: async () => 'ok' };
      },
    });
    assert.equal(result, 'ok');
    assert.equal(calls, 2);
    assert.ok(Date.now() - started >= 5);
  });
});

describe('recursive date-window recovery', () => {
  it('splits dense date windows and deduplicates overlapping IDs', async () => {
    const calls = [];
    const fetchImpl = async (url) => {
      const parsed = new URL(url);
      const after = Number(parsed.searchParams.get('after'));
      const before = Number(parsed.searchParams.get('before'));
      calls.push([after, before]);
      const data = before - after > 10
        ? Array.from({ length: 100 }, (_, i) => ({ id: `root-${i}`, created_utc: before - i - 1 }))
        : [{ id: `leaf-${after}-${before}`, created_utc: after + 1 }];
      return { ok: true, json: async () => ({ data }) };
    };
    const result = await recoverSaturatedWindow({
      kind: 'post', author: 'tester', after: 100, before: 120,
      fetchImpl, maxRequests: 20, requestPaceMs: 0,
    });
    assert.ok(result.requests > 1);
    assert.ok(calls.length > 1);
    assert.ok(result.rows.length >= 100);
    assert.equal(new Set(result.rows.map((x) => x.id)).size, result.rows.length);
  });

  it('parses monthly aggregate rows', () => {
    const rows = parseMonthlyAggregate({ data: [
      { created_utc: 1704067200, count: 10 },
      { date: '2024-02-01', value: 4 },
    ] });
    assert.deepEqual(rows, [{ month: '2024-01', count: 10 }, { month: '2024-02', count: 4 }]);
  });
});
