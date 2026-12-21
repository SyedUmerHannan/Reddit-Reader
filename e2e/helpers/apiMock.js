/** Deterministic Arctic Shift mocks for the 3.0 full-retrieval workflow. */

const API_HOST = 'arctic-shift.photon-reddit.com';

export function makePost(id, created_utc, extra = {}) {
  return {
    id,
    name: 't3_' + id,
    author: extra.author || 'testuser',
    title: extra.title ?? `Title ${id}`,
    selftext: extra.selftext ?? `Body of ${id}`,
    subreddit: extra.subreddit || 'test',
    score: extra.score ?? 1,
    created_utc,
    permalink: extra.permalink || `/r/test/comments/${id}/title_${id}/`,
    url: extra.url || `https://www.reddit.com/r/test/comments/${id}/`,
    ...extra,
  };
}

export function makeComment(id, link_id, created_utc, extra = {}) {
  return {
    id,
    name: 't1_' + id,
    author: extra.author || 'testuser',
    body: extra.body ?? `Comment ${id}`,
    subreddit: extra.subreddit || 'test',
    score: extra.score ?? 1,
    created_utc,
    link_id: link_id.startsWith('t3_') ? link_id : `t3_${link_id}`,
    permalink: extra.permalink || `/r/test/comments/${String(link_id).replace(/^t3_/, '')}/_/${id}/`,
    ...extra,
  };
}

export async function installApiMock(page, handlers = {}) {
  const log = [];
  await page.route('**://api.pullpush.io/**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ data: [] }),
    });
  });
  await page.route(`**://${API_HOST}/**`, async (route) => {
    const url = new URL(route.request().url());
    const params = Object.fromEntries(url.searchParams.entries());
    const path = url.pathname;
    let kind = 'other';
    if (path === '/api/posts/search') kind = 'posts';
    else if (path === '/api/comments/search') kind = 'comments';
    else if (path === '/api/users/search') kind = 'users';
    else if (path === '/api/users/interactions/subreddits') kind = 'subreddits';
    else if (path === '/api/posts/search/aggregate') kind = 'postAggregate';
    else if (path === '/api/comments/search/aggregate') kind = 'commentAggregate';
    log.push({ kind, path, params });

    const handler = handlers[kind];
    if (!handler) {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data: [] }) });
      return;
    }
    let result;
    try { result = await handler(url, params); }
    catch { await route.abort('failed'); return; }
    if (result?.abort) { await route.abort(result.abort === true ? 'failed' : result.abort); return; }
    const status = result?.status || 200;
    const body = Object.prototype.hasOwnProperty.call(result || {}, 'body') ? result.body : result;
    await route.fulfill({
      status,
      contentType: result?.contentType || 'application/json',
      headers: result?.headers || {},
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  });
  return {
    log,
    requests(kind) { return log.filter((entry) => entry.kind === kind); },
    clear() { log.length = 0; },
  };
}
