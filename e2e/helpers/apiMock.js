/**
 * Deterministic Arctic Shift API interception for Playwright e2e.
 */

const API_HOST = 'arctic-shift.photon-reddit.com';

export function makePost(id, created_utc, extra = {}) {
  return {
    id,
    name: 't3_' + id,
    author: extra.author || 'testuser',
    title: extra.title != null ? extra.title : 'Title ' + id,
    selftext: extra.selftext != null ? extra.selftext : 'Body of ' + id,
    subreddit: extra.subreddit || 'test',
    score: extra.score != null ? extra.score : 1,
    created_utc,
    created: created_utc,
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
    body: extra.body != null ? extra.body : 'Comment ' + id,
    subreddit: extra.subreddit || 'test',
    score: extra.score != null ? extra.score : 1,
    created_utc,
    created: created_utc,
    link_id: link_id.startsWith('t3_') ? link_id : 't3_' + link_id,
    permalink:
      extra.permalink ||
      `/r/test/comments/${String(link_id).replace(/^t3_/, '')}/_/${id}/`,
    ...extra,
  };
}

/**
 * Install route handlers.
 * handlers: {
 *   posts?: (url, params) => { status?, body } | body
 *   comments?: (url, params) => { status?, body } | body
 * }
 */
export async function installApiMock(page, handlers = {}) {
  const log = [];

  await page.route(`**://${API_HOST}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const params = Object.fromEntries(url.searchParams.entries());
    const isPosts = url.pathname.includes('/posts/search');
    const isComments = url.pathname.includes('/comments/search');
    const isUsers = url.pathname.includes('/users/search');
    const kind = isPosts ? 'posts' : isComments ? 'comments' : isUsers ? 'users' : 'other';

    log.push({
      kind,
      method: request.method(),
      path: url.pathname,
      params: { ...params },
    });

    const handler = isPosts
      ? handlers.posts
      : isComments
        ? handlers.comments
        : isUsers
          ? handlers.users || (() => ({ data: [] }))
          : null;

    if (!handler) {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'unmocked ' + url.pathname }),
      });
      return;
    }

    let result;
    try {
      result = await handler(url, params);
    } catch (err) {
      await route.abort('failed');
      return;
    }

    if (result && result.abort) {
      await route.abort(result.abort === true ? 'failed' : result.abort);
      return;
    }

    const status = (result && result.status) || 200;
    let body = result && Object.prototype.hasOwnProperty.call(result, 'body')
      ? result.body
      : result;
    if (typeof body !== 'string') {
      body = JSON.stringify(body);
    }
    const headers = {
      'content-type':
        (result && result.contentType) || 'application/json; charset=utf-8',
      ...(result && result.headers ? result.headers : {}),
    };
    await route.fulfill({ status, headers, body });
  });

  return {
    log,
    requests(kind) {
      return log.filter((e) => e.kind === kind);
    },
    clear() {
      log.length = 0;
    },
  };
}

/**
 * Mock pagination helper: returns items with created_utc < before (exclusive).
 *
 * Semantics sources (keep distinct):
 * - Arctic Shift docs: `before` / `after` filter by post time; sort by created_utc.
 *   No unique secondary cursor is documented.
 * - Live probes (controlled, single-author): successive pages with
 *   before=<oldest created_utc from previous page> returned no ID overlap and
 *   all times strictly older → consistent with exclusive comparison in those runs.
 * - This mock implements exclusive filtering for deterministic e2e only.
 *   It does not prove the provider never returns boundary ties under load.
 * - Same-second items can still be skipped at real page boundaries; dedupe
 *   prevents double-display but cannot recover records the API never returns.
 */
export function filterBefore(items, before) {
  if (before == null || before === '') return items;
  const b = Number(before);
  return items.filter((x) => Number(x.created_utc) < b);
}
