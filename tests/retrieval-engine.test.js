import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { collectFullHistory } from '../retrieval-engine.js';

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    text: async () => JSON.stringify(payload),
  };
}

function nowFloor() { return Math.floor(Date.now() / 1000); }

describe('full retrieval engine', () => {
  it('runs both chronological directions and merges records by ID', async () => {
    const sorts = new Set();
    const routes = [];
    const now = nowFloor();
    const fetchImpl = async (url) => {
      const u = new URL(url);
      routes.push(u.pathname);
      if (u.pathname.endsWith('/users/search')) {
        return jsonResponse({ data: [{ author: 'tester', _meta: { earliest_post_at: now - 1800, earliest_comment_at: now - 1800 } }] });
      }
      if (u.pathname.endsWith('/users/interactions/subreddits')) return jsonResponse({ data: [] });
      if (u.pathname.endsWith('/search/aggregate')) return jsonResponse({ data: [] });
      if (u.pathname.endsWith('/posts/search') || u.pathname.endsWith('/comments/search')) {
        sorts.add(u.searchParams.get('sort'));
        const kind = u.pathname.includes('/posts/') ? 'p' : 'c';
        return jsonResponse({ data: [{ id: `${kind}-one`, author: 'tester', created_utc: now - 600, title: 'A', body: 'B' }] });
      }
      if (u.hostname === 'api.pullpush.io') return jsonResponse({ data: [] });
      return jsonResponse({ error: 'unknown route' }, 404);
    };
    const batches = [];
    const result = await collectFullHistory({
      author: 'tester', fetchImpl, limits: { arcticPaceMs: 0, pullpushEnabled: false, maxRequests: 100 },
      onRecords: async (kind, rows, meta) => batches.push({ kind, rows, meta }),
    });
    assert.deepEqual([...sorts].sort(), ['asc', 'desc']);
    assert.equal(result.posts.length, 1);
    assert.equal(result.comments.length, 1);
    assert.equal(result.totals.uniqueRecords, 2);
    assert.ok(batches.length >= 2);
    assert.ok(routes.some((x) => x.endsWith('/users/interactions/subreddits')));
  });

  it('subdivides dense time windows instead of relying on a continuous cursor', async () => {
    const now = nowFloor();
    let boundedRequests = 0;
    const fetchImpl = async (url) => {
      const u = new URL(url);
      const path = u.pathname;
      if (path.endsWith('/users/search')) {
        return jsonResponse({ data: [{ author: 'tester', _meta: { earliest_post_at: now - 3600, earliest_comment_at: now - 3600 } }] });
      }
      if (path.endsWith('/users/interactions/subreddits')) return jsonResponse({ data: [] });
      if (path.endsWith('/search/aggregate')) return jsonResponse({ data: [] });
      if (path.endsWith('/posts/search') || path.endsWith('/comments/search')) {
        const low = Number(u.searchParams.get('after'));
        const high = Number(u.searchParams.get('before'));
        const activityLow = now - 3600;
        const activityHigh = now + 2;
        const overlapsActivity = high > activityLow && low < activityHigh;
        if (overlapsActivity && high - low < 3600) boundedRequests += 1;
        const span = high - low;
        const prefix = path.includes('/posts/') ? 'p' : 'c';
        const rows = !overlapsActivity ? [] : span > 900
          ? Array.from({ length: 100 }, (_, i) => ({ id: `${prefix}-${Math.floor(low)}-${i}`, author: 'tester', created_utc: Math.min(high - 1, Math.max(low + 1, activityLow + i)) }))
          : [{ id: `${prefix}-leaf-${Math.floor(low)}-${Math.ceil(high)}`, author: 'tester', created_utc: Math.floor((low + high) / 2) }];
        return jsonResponse({ data: rows });
      }
      return jsonResponse({ data: [] });
    };
    const result = await collectFullHistory({
      author: 'tester', fetchImpl,
      limits: { arcticPaceMs: 0, pullpushEnabled: false, maxRequests: 500, maxSubreddits: 0 },
    });
    assert.ok(boundedRequests > 0);
    assert.ok(result.posts.length > 0);
    assert.ok(result.comments.length > 0);
    assert.ok(result.requests > 4);
  });


  it('falls back to date-bounded yearly aggregates when a whole-range aggregate fails', async () => {
    const now = nowFloor();
    const aggregateCallsByPath = new Map();
    let boundedAggregateCalls = 0;
    const fetchImpl = async (url) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/users/search')) {
        return jsonResponse({ data: [{ author: 'tester', _meta: {
          earliest_post_at: now - 800 * 86400, earliest_comment_at: now - 800 * 86400,
        } }] });
      }
      if (u.pathname.endsWith('/users/interactions/subreddits')) return jsonResponse({ data: [] });
      if (u.pathname.endsWith('/search/aggregate')) {
        const calls = (aggregateCallsByPath.get(u.pathname) || 0) + 1;
        aggregateCallsByPath.set(u.pathname, calls);
        if (calls === 1) return jsonResponse({ error: 'whole-range aggregation unavailable' }, 400);
        const span = Number(u.searchParams.get('before')) - Number(u.searchParams.get('after'));
        if (span <= 370 * 86400) boundedAggregateCalls += 1;
        return jsonResponse({ data: [] });
      }
      if (u.pathname.endsWith('/posts/search') || u.pathname.endsWith('/comments/search')) return jsonResponse({ data: [] });
      return jsonResponse({ data: [] });
    };
    const result = await collectFullHistory({
      author: 'tester', fetchImpl,
      limits: { arcticPaceMs: 0, pullpushEnabled: false, maxRequests: 100 },
    });
    assert.ok(boundedAggregateCalls >= 4);
    assert.equal(result.sources['arctic-shift'].warnings.length, 2);
    assert.equal(result.sources['arctic-shift'].errors.length, 0);
    assert.equal(result.scanComplete, true);
  });


  it('uses PullPush exclude_ids to page through a crowded timestamp boundary', async () => {
    const archiveTime = Date.UTC(2025, 4, 19) / 1000;
    const pullPushRequests = [];
    const fetchImpl = async (url) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/users/search')) {
        return jsonResponse({ data: [{ author: 'tester', _meta: {
          earliest_post_at: archiveTime - 1800, earliest_comment_at: archiveTime - 1800,
        } }] });
      }
      if (u.pathname.endsWith('/users/interactions/subreddits')) return jsonResponse({ data: [] });
      if (u.pathname.endsWith('/search/aggregate')) return jsonResponse({ data: [] });
      if (u.pathname.endsWith('/posts/search') || u.pathname.endsWith('/comments/search')) return jsonResponse({ data: [] });
      if (u.hostname === 'api.pullpush.io') {
        pullPushRequests.push(u);
        const kind = u.pathname === '/topic' ? 'post' : 'comment';
        const sort = u.searchParams.get('sort');
        const excluded = u.searchParams.get('exclude_ids');
        if (kind === 'comment' || sort === 'asc') return jsonResponse({ data: [] });
        if (!excluded) {
          return jsonResponse({ data: Array.from({ length: 100 }, (_, i) => ({
            id: `tie-${i}`, author: 'tester', created_utc: archiveTime - 100, title: `Tie ${i}`,
          })) });
        }
        return jsonResponse({ data: Array.from({ length: 50 }, (_, i) => ({
          id: `older-${i}`, author: 'tester', created_utc: archiveTime - 101, title: `Older ${i}`,
        })) });
      }
      return jsonResponse({ error: 'unknown route' }, 404);
    };
    const result = await collectFullHistory({
      author: 'tester', fetchImpl,
      limits: { arcticPaceMs: 0, pullpushPaceMs: 0, maxRequests: 100, maxSubreddits: 0 },
    });
    const descPages = pullPushRequests.filter((u) => u.pathname === '/topic' && u.searchParams.get('sort') === 'desc');
    assert.equal(descPages.length, 2);
    assert.equal(descPages[0].searchParams.has('exclude_ids'), false);
    assert.equal(descPages[1].searchParams.get('before'), String(archiveTime - 100));
    assert.equal(descPages[1].searchParams.get('exclude_ids').split(',').length, 100);
    assert.equal(result.posts.length, 150);
  });

  it('keeps Arctic Shift results if PullPush is unavailable', async () => {
    const now = nowFloor();
    const fetchImpl = async (url) => {
      const u = new URL(url);
      if (u.hostname === 'api.pullpush.io') throw new TypeError('CORS blocked');
      if (u.pathname.endsWith('/users/search')) return jsonResponse({ data: [{ author: 'tester', _meta: { earliest_post_at: Date.UTC(2020, 0, 1) / 1000, earliest_comment_at: Date.UTC(2020, 0, 1) / 1000 } }] });
      if (u.pathname.endsWith('/users/interactions/subreddits')) return jsonResponse({ data: [] });
      if (u.pathname.endsWith('/search/aggregate')) return jsonResponse({ data: [] });
      if (u.pathname.endsWith('/posts/search')) return jsonResponse({ data: [{ id: 'p1', author: 'tester', created_utc: now - 5 }] });
      if (u.pathname.endsWith('/comments/search')) return jsonResponse({ data: [{ id: 'c1', author: 'tester', created_utc: now - 5 }] });
      return jsonResponse({ data: [] });
    };
    const result = await collectFullHistory({ author: 'tester', fetchImpl, limits: { arcticPaceMs: 0, pullpushPaceMs: 0, maxRequests: 100 } });
    assert.equal(result.totals.uniqueRecords, 2);
    assert.equal(result.sources.pullpush.enabled, false);
    assert.match(result.sources.pullpush.errors[0], /CORS blocked/);
  });
  it('resumes completed query shards from a checkpoint without replaying them', async () => {
    const now = nowFloor();
    const controller = new AbortController();
    let savedCheckpoint = null;
    let interrupted = false;
    const firstRunRows = { posts: [], comments: [] };
    const firstSorts = [];
    const secondSorts = [];
    const makeFetch = (sortLog) => async (url) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/users/search')) {
        return jsonResponse({ data: [{ author: 'tester', _meta: {
          earliest_post_at: now - 7200, earliest_comment_at: now - 7200,
        } }] });
      }
      if (u.pathname.endsWith('/users/interactions/subreddits')) return jsonResponse({ data: [] });
      if (u.pathname.endsWith('/search/aggregate')) return jsonResponse({ data: [] });
      if (u.pathname.endsWith('/posts/search') || u.pathname.endsWith('/comments/search')) {
        const sort = u.searchParams.get('sort');
        sortLog.push({ path: u.pathname, sort, limit: u.searchParams.get('limit'), after: u.searchParams.get('after'), before: u.searchParams.get('before') });
        const isPost = u.pathname.endsWith('/posts/search');
        const row = isPost
          ? { id: 'p-one', author: 'tester', created_utc: now - 100, title: 'Post' }
          : { id: 'c-one', author: 'tester', created_utc: now - 120, body: 'Comment' };
        return jsonResponse({ data: [row] });
      }
      return jsonResponse({ data: [] });
    };

    await assert.rejects(collectFullHistory({
      author: 'tester',
      signal: controller.signal,
      fetchImpl: makeFetch(firstSorts),
      limits: { arcticPaceMs: 0, pullpushEnabled: false, maxRequests: 100 },
      onRecords: async (kind, rows) => { firstRunRows[kind === 'post' ? 'posts' : 'comments'].push(...rows); },
      onCheckpoint: async (snapshot) => {
        savedCheckpoint = snapshot;
        if (!interrupted) {
          interrupted = true;
          controller.abort();
        }
      },
    }), /cancelled/i);

    assert.ok(savedCheckpoint);
    assert.equal(savedCheckpoint.completedQueries.length, 1);
    assert.ok(firstSorts.some((entry) => entry.sort === 'desc'));

    let finalCheckpoint = null;
    const resumed = await collectFullHistory({
      author: 'tester',
      checkpoint: savedCheckpoint,
      existingRecords: firstRunRows,
      fetchImpl: makeFetch(secondSorts),
      limits: { arcticPaceMs: 0, pullpushEnabled: false, maxRequests: 100 },
      onCheckpoint: async (snapshot) => { finalCheckpoint = snapshot; },
    });

    const postHistoryDescQueries = secondSorts.filter((entry) => entry.path.endsWith('/posts/search') && entry.sort === 'desc' && entry.limit !== '1');
    assert.equal(postHistoryDescQueries.length, 0, 'completed history shards should not be replayed');
    assert.ok(secondSorts.some((entry) => entry.path.endsWith('/posts/search') && entry.sort === 'desc' && entry.limit === '1'), 'a one-row source health probe is expected on resume');
    assert.ok(secondSorts.some((entry) => entry.path.endsWith('/posts/search') && entry.sort === 'asc' && entry.limit !== '1'));
    assert.equal(resumed.totals.posts, 1);
    assert.equal(resumed.totals.comments, 1);
    assert.equal(finalCheckpoint.complete, true);
  });

});
