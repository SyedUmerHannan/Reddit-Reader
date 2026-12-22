import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  fetchArcticPage,
  fetchFastArcticPage,
  fetchPullPushPage,
  fetchUserMetadata,
  fetchUserSubreddits,
  fetchYearlyAggregate,
  parseSubredditInteractions,
  parseYearlyAggregate,
  requestJson,
} from '../archive-client.js';

function response(body, status = 200, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[name] ?? null },
    text: async () => typeof body === 'string' ? body : JSON.stringify(body),
  };
}

describe('legacy-compatible Fast mode transport', () => {
  it('uses the original plain GET request without fields or timeout middleware', async () => {
    let requested;
    let options;
    const rows = await fetchFastArcticPage({
      kind: 'post',
      author: 'CornBreadEarL84',
      fetchImpl: async (url, init) => {
        requested = new URL(url);
        options = init;
        return response({ data: [{ id: 'fast-one', author: 'CornBreadEarL84', created_utc: 123 }] });
      },
    });
    assert.equal(requested.origin, 'https://arctic-shift.photon-reddit.com');
    assert.equal(requested.pathname, '/api/posts/search');
    assert.equal(requested.searchParams.get('author'), 'CornBreadEarL84');
    assert.equal(requested.searchParams.get('limit'), '100');
    assert.equal(requested.searchParams.get('sort'), 'desc');
    assert.equal(requested.searchParams.has('fields'), false);
    assert.deepEqual(options, { headers: { Accept: 'application/json' } });
    assert.equal(rows[0].id, 'fast-one');
  });

  it('uses the original comment endpoint', async () => {
    let requested;
    const rows = await fetchFastArcticPage({
      kind: 'comment', author: 'tester',
      fetchImpl: async (url) => {
        requested = new URL(url);
        return response({ data: [{ id: 'fast-comment', author: 'tester', created_utc: 123 }] });
      },
    });
    assert.equal(requested.pathname, '/api/comments/search');
    assert.equal(rows[0].id, 'fast-comment');
  });

  it('turns browser-level network failures into actionable errors', async () => {
    await assert.rejects(
      fetchFastArcticPage({
        kind: 'post', author: 'tester',
        fetchImpl: async () => { throw new TypeError('Failed to fetch'); },
      }),
      /network\/CORS failure.*https:\/\/arctic-shift\.photon-reddit\.com\/api\/posts\/search/
    );
  });

  it('preserves HTTP status and server error details', async () => {
    await assert.rejects(
      fetchFastArcticPage({
        kind: 'comment', author: 'tester',
        fetchImpl: async () => response({ error: 'temporarily unavailable' }, 503),
      }),
      /request failed \(HTTP 503\): temporarily unavailable/
    );
  });
});

describe('Arctic Shift request construction', () => {
  it('uses time bounds, sort direction, subreddit filter and auto limit', async () => {
    let requested;
    const rows = await fetchArcticPage({
      kind: 'post', author: 'tester', after: 100, before: 200,
      sort: 'asc', subreddit: 'science',
      fetchImpl: async (url) => {
        requested = new URL(url);
        return response({ data: [{ id: 'abc', author: 'tester', created_utc: 150 }] });
      },
    });
    assert.equal(requested.searchParams.get('author'), 'tester');
    assert.equal(requested.searchParams.get('limit'), 'auto');
    assert.equal(requested.searchParams.get('sort'), 'asc');
    assert.equal(requested.searchParams.get('after'), '100');
    assert.equal(requested.searchParams.get('before'), '200');
    assert.equal(requested.searchParams.get('subreddit'), 'science');
    assert.match(requested.searchParams.get('fields'), /created_utc/);
    assert.equal(rows.length, 1);
  });

  it('supports the bounded 100-record request used by Fast mode', async () => {
    let requested;
    const rows = await fetchArcticPage({
      kind: 'comment', author: 'tester', limit: '100', sort: 'desc',
      fetchImpl: async (url) => {
        requested = new URL(url);
        return response({ data: [{ id: 'c-fast', author: 'tester', created_utc: 150 }] });
      },
    });
    assert.equal(requested.searchParams.get('limit'), '100');
    assert.equal(requested.searchParams.get('sort'), 'desc');
    assert.equal(rows[0].id, 'c-fast');
  });

  it('uses the documented yearly aggregate endpoint', async () => {
    let requested;
    await fetchYearlyAggregate({
      kind: 'comment', author: 'tester', after: 100, before: 200,
      fetchImpl: async (url) => {
        requested = new URL(url);
        return response({ data: [{ created_utc: 1704067200, count: 14 }] });
      },
    });
    assert.match(requested.pathname, /comments\/search\/aggregate$/);
    assert.equal(requested.searchParams.get('aggregate'), 'created_utc');
    assert.equal(requested.searchParams.get('frequency'), 'year');
    assert.equal(requested.searchParams.get('author'), 'tester');
    assert.equal(requested.searchParams.get('after'), '100');
    assert.equal(requested.searchParams.get('before'), '200');
  });

  it('reads exact provider metadata fields', async () => {
    const metadata = await fetchUserMetadata({
      author: 'tester',
      fetchImpl: async (url) => {
        assert.equal(new URL(url).pathname, '/api/users/search');
        return response({ data: [{ author: 'tester', _meta: {
          num_posts: 1000, num_comments: 2500,
          earliest_post_at: 120, earliest_comment_at: 90,
        } }] });
      },
    });
    assert.equal(metadata.indexedPosts, 1000);
    assert.equal(metadata.indexedComments, 2500);
    assert.equal(metadata.earliestPostUtc, 120);
  });

  it('discovers user subreddit interactions', async () => {
    let requested;
    const rows = await fetchUserSubreddits({
      author: 'tester', after: 10, before: 20,
      fetchImpl: async (url) => {
        requested = new URL(url);
        return response({ data: [
          { subreddit: 'science', count: 15 },
          { subreddit: 'medicine', count: 6 },
        ] });
      },
    });
    assert.match(requested.pathname, /users\/interactions\/subreddits$/);
    assert.equal(requested.searchParams.get('after'), '10');
    assert.equal(requested.searchParams.get('before'), '20');
    assert.deepEqual(rows.map((x) => x.subreddit), ['science', 'medicine']);
  });

  it('parses object-map subreddit responses and yearly aggregates', () => {
    assert.deepEqual(parseSubredditInteractions({ data: { science: 12, medicine: { count: 4 } } }), [
      { subreddit: 'science', count: 12 },
      { subreddit: 'medicine', count: 4 },
    ]);
    assert.deepEqual(parseYearlyAggregate({ data: [
      { created_utc: 1704067200, count: 10 },
      { date: '2025-01-01', value: 3 },
    ] }), [
      { year: 2024, count: 10 },
      { year: 2025, count: 3 },
    ]);
    // Actual Arctic Shift example: a 2006 yearly bucket is keyed at local
    // midnight, represented as 23:00 UTC on the previous calendar day.
    assert.deepEqual(parseYearlyAggregate({ data: [
      { created_utc: '2005-12-31T23:00:00.000Z', count: '280' },
      { created_utc: '2025-12-31T23:00:00.000Z', count: '70' },
    ] }), [
      { year: 2006, count: 280 },
      { year: 2026, count: 70 },
    ]);
    assert.deepEqual(parseYearlyAggregate({ data: { aggregations: { created_utc: { buckets: [
      { key: 1704067200000, key_as_string: '2024-01-01T00:00:00.000Z', doc_count: 10 },
      { key: 1735689600000, key_as_string: '2025-01-01T00:00:00.000Z', doc_count: 3 },
    ] } } } }), [
      { year: 2024, count: 10 },
      { year: 2025, count: 3 },
    ]);
    assert.deepEqual(parseSubredditInteractions({ data: { aggregations: { subreddit: { buckets: [
      { key: 'science', doc_count: 12 }, { key: 'medicine', doc_count: 4 },
    ] } } } }), [
      { subreddit: 'science', count: 12 }, { subreddit: 'medicine', count: 4 },
    ]);
  });

  it('uses PullPush legacy search routes as a separate source', async () => {
    let requested;
    const rows = await fetchPullPushPage({
      kind: 'comment', author: 'tester', after: 100, before: 200, sort: 'asc', subreddit: 'science',
      fetchImpl: async (url) => {
        requested = new URL(url);
        return response({ data: [{ id: 'c1', author: 'tester', created_utc: 150 }] });
      },
    });
    assert.equal(requested.origin, 'https://api.pullpush.io');
    assert.equal(requested.pathname, '/comment');
    assert.equal(requested.searchParams.get('size'), '100');
    assert.equal(requested.searchParams.get('sort'), 'asc');
    assert.equal(requested.searchParams.get('subreddit'), 'science');
    assert.equal(rows[0].id, 'c1');
  });

  it('uses PullPush /topic for post submissions', async () => {
    let requested;
    const rows = await fetchPullPushPage({
      kind: 'post', author: 'tester', after: 100, before: 200, sort: 'desc',
      fetchImpl: async (url) => {
        requested = new URL(url);
        return response({ data: [{ id: 'p1', author: 'tester', created_utc: 150 }] });
      },
    });
    assert.equal(requested.pathname, '/topic');
    assert.equal(requested.searchParams.get('sort_type'), 'created_utc');
    assert.equal(rows[0].id, 'p1');
  });

  it('passes boundary IDs to PullPush exclude_ids pagination', async () => {
    let requested;
    await fetchPullPushPage({
      kind: 'comment', author: 'tester', after: 100, before: 200,
      sort: 'desc', excludeIds: ['abc123', 'def456', 'abc123'],
      fetchImpl: async (url) => {
        requested = new URL(url);
        return response({ data: [] });
      },
    });
    assert.equal(requested.searchParams.get('before'), '200');
    assert.equal(requested.searchParams.get('exclude_ids'), 'abc123,def456');
  });

  it('preserves the actual HTTP error response body for debugging', async () => {
    await assert.rejects(
      requestJson('https://example.test', { fetchImpl: async () => response({ error: 'unsupported interval' }, 400) }),
      /Request failed \(400\): unsupported interval/
    );
  });

  it('retries a 503 and then succeeds', async () => {
    let calls = 0;
    const result = await requestJson('https://example.test', {
      maxRetries: 1,
      fetchImpl: async () => {
        calls += 1;
        return calls === 1 ? response({ error: 'temporary' }, 503) : response({ ok: true });
      },
    });
    assert.equal(calls, 2);
    assert.deepEqual(result, { ok: true });
  });
});
