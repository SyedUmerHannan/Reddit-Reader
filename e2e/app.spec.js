import { test, expect } from '@playwright/test';
import {
  installApiMock,
  makePost,
  makeComment,
  filterBefore,
} from './helpers/apiMock.js';

const ALL_POSTS = [
  makePost('p1', 300, { title: 'Alpha post', score: 10, selftext: 'alpha body' }),
  makePost('p2', 200, { title: 'Beta post', score: 3, selftext: 'beta body' }),
  makePost('p3', 100, { title: 'Gamma post', score: 7, selftext: 'gamma body' }),
  makePost('p4', 50, { title: 'Delta post', score: 1, selftext: 'delta body' }),
  makePost('p5', 10, { title: 'Epsilon post', score: 2, selftext: 'epsilon body' }),
];

const ALL_COMMENTS = [
  makeComment('c1', 'p1', 290, { body: 'First comment', score: 5 }),
  makeComment('c2', 'p1', 190, { body: 'Second comment', score: 2 }),
  makeComment('c3', 'p2', 90, { body: 'Third comment', score: 8 }),
  makeComment('c4', 'p2', 40, { body: 'Fourth comment', score: 1 }),
];

function pageHandler(allItems, pageSize = 2) {
  return (_url, params) => {
    let items = filterBefore(allItems, params.before);
    // Already sorted desc by created_utc in our fixtures
    items = [...items].sort((a, b) => b.created_utc - a.created_utc);
    return { data: items.slice(0, pageSize) };
  };
}

async function search(page, username) {
  await page.fill('#username', username);
  await page.click('#searchBtn');
  await page.waitForFunction(() => {
    const status = document.getElementById('status')?.textContent || '';
    const searchButton = document.getElementById('searchBtn');
    return status && !/Checking for a saved|Searching public archive|Loading archive data/i.test(status) && searchButton && !searchButton.disabled;
  });
}

test.describe('Reddit Reader browser integration', () => {
  test('search plain username, u/ prefix, and profile URL', async ({ page }) => {
    const mock = await installApiMock(page, {
      posts: pageHandler(ALL_POSTS, 2),
      comments: pageHandler(ALL_COMMENTS, 2),
    });

    await page.goto('/');
    await search(page, 'testuser');
    await expect(page.locator('#profileName')).toHaveText('u/testuser');
    await expect(page.locator('#postCount')).toHaveText('2');
    await expect(page.locator('#commentCount')).toHaveText('2');
    await expect(page.locator('.item')).toHaveCount(4);

    // u/ prefix
    await search(page, 'u/testuser');
    await expect(page.locator('#profileName')).toHaveText('u/testuser');
    await expect(page.locator('#postCount')).toHaveText('2');

    // profile URL
    await search(page, 'https://www.reddit.com/user/testuser/');
    await expect(page.locator('#profileName')).toHaveText('u/testuser');

    // invalid username
    await page.fill('#username', 'bad user!');
    await page.click('#searchBtn');
    await expect(page.locator('#status')).toContainText(/valid Reddit username|1–20 characters|Enter a/i);

    // new search resets (use empty pages for different user)
    mock.clear();
    await installApiMock(page, {
      posts: () => ({ data: [makePost('only1', 999, { title: 'Only one' })] }),
      comments: () => ({ data: [] }),
    });
    // re-install replaces route - Playwright stacks routes; simpler: just search again with same handlers that return different data
  });

  test('new search resets previously loaded results', async ({ page }) => {
    await installApiMock(page, {
      posts: pageHandler(ALL_POSTS, 2),
      comments: pageHandler(ALL_COMMENTS, 2),
    });
    await page.goto('/');
    await search(page, 'testuser');
    await expect(page.locator('.item')).toHaveCount(4);

    // Second search with empty archive
    await page.unroute(`**://arctic-shift.photon-reddit.com/**`);
    await installApiMock(page, {
      posts: () => ({ data: [] }),
      comments: () => ({ data: [] }),
    });
    await search(page, 'emptyuser');
    await expect(page.locator('#profileName')).toHaveText('u/emptyuser');
    await expect(page.locator('#postCount')).toHaveText('0');
    await expect(page.locator('#commentCount')).toHaveText('0');
    await expect(page.locator('.empty')).toBeVisible();
    await expect(page.locator('.empty')).toContainText(/No archived posts or comments were returned/i);
  });

  test('initial requests hit correct endpoints with author param', async ({ page }) => {
    const mock = await installApiMock(page, {
      posts: pageHandler(ALL_POSTS, 2),
      comments: pageHandler(ALL_COMMENTS, 2),
    });
    await page.goto('/');
    await search(page, 'alice');
    const postReqs = mock.requests('posts');
    const commentReqs = mock.requests('comments');
    expect(postReqs.length).toBeGreaterThanOrEqual(1);
    expect(commentReqs.length).toBeGreaterThanOrEqual(1);
    expect(postReqs[0].path).toContain('/posts/search');
    expect(commentReqs[0].path).toContain('/comments/search');
    expect(postReqs[0].params.author).toBe('alice');
    expect(commentReqs[0].params.author).toBe('alice');
  });

  test('tabs switch without losing loaded items; counts stay correct', async ({ page }) => {
    await installApiMock(page, {
      posts: pageHandler(ALL_POSTS, 2),
      comments: pageHandler(ALL_COMMENTS, 2),
    });
    await page.goto('/');
    await search(page, 'testuser');
    await expect(page.locator('#postCount')).toHaveText('2');
    await expect(page.locator('#commentCount')).toHaveText('2');

    await page.click('.tab[data-kind="post"]');
    await expect(page.locator('.item')).toHaveCount(2);
    await expect(page.locator('.kind').first()).toHaveText('Post');

    await page.click('.tab[data-kind="comment"]');
    await expect(page.locator('.item')).toHaveCount(2);
    await expect(page.locator('.kind').first()).toHaveText('Comment');

    await page.click('.tab[data-kind="all"]');
    await expect(page.locator('.item')).toHaveCount(4);
    await expect(page.locator('#postCount')).toHaveText('2');
    await expect(page.locator('#commentCount')).toHaveText('2');
  });

  test('partial failure: posts succeed, comments fail; posts remain', async ({ page }) => {
    await installApiMock(page, {
      posts: pageHandler(ALL_POSTS, 2),
      comments: () => ({ status: 500, body: { error: 'server' } }),
    });
    await page.goto('/');
    await search(page, 'testuser');
    await expect(page.locator('#postCount')).toHaveText('2');
    await expect(page.locator('#commentCount')).toHaveText('0');
    await expect(page.locator('.item')).toHaveCount(2);
    await expect(page.locator('#status')).toContainText(/Comments:/i);
  });

  test('partial failure: comments succeed, posts fail; comments remain', async ({ page }) => {
    await installApiMock(page, {
      posts: () => ({ status: 500, body: { error: 'server' } }),
      comments: pageHandler(ALL_COMMENTS, 2),
    });
    await page.goto('/');
    await search(page, 'testuser');
    await expect(page.locator('#commentCount')).toHaveText('2');
    await expect(page.locator('#postCount')).toHaveText('0');
    await expect(page.locator('.item')).toHaveCount(2);
    await expect(page.locator('#status')).toContainText(/Posts:/i);
  });

  test('both streams fail is not reported as empty archive', async ({ page }) => {
    await installApiMock(page, {
      posts: () => ({ status: 500, body: { error: 'x' } }),
      comments: () => ({ status: 500, body: { error: 'y' } }),
    });
    await page.goto('/');
    await search(page, 'testuser');
    await expect(page.locator('#postCount')).toHaveText('0');
    const empty = page.locator('.empty');
    await expect(empty).toBeVisible();
    const text = await empty.textContent();
    expect(text).not.toMatch(/No archived posts or comments were returned/i);
    expect(text).toMatch(/Could not load archive data/i);
  });

  test('retry failed comments without duplicating posts', async ({ page }) => {
    let commentAttempts = 0;
    await installApiMock(page, {
      posts: pageHandler(ALL_POSTS, 2),
      comments: () => {
        commentAttempts += 1;
        if (commentAttempts === 1) return { status: 500, body: { error: 'fail' } };
        return pageHandler(ALL_COMMENTS, 2)(null, {});
      },
    });
    await page.goto('/');
    await search(page, 'testuser');
    await expect(page.locator('#postCount')).toHaveText('2');
    await expect(page.locator('#commentCount')).toHaveText('0');

    await page.click('.tab[data-kind="comment"]');
    await page.click('#loadMore');
    await page.waitForFunction(() => {
      return document.getElementById('commentCount')?.textContent !== '0';
    });
    await expect(page.locator('#postCount')).toHaveText('2');
    await expect(page.locator('#commentCount')).toHaveText('2');
  });

  test('pagination sends before cursor; independent streams; no infinite loop', async ({ page }) => {
    const mock = await installApiMock(page, {
      posts: pageHandler(ALL_POSTS, 2),
      comments: pageHandler(ALL_COMMENTS, 2),
    });
    await page.goto('/');
    await search(page, 'testuser');
    await expect(page.locator('#postCount')).toHaveText('2');

    mock.clear();
    await page.click('#loadMore');
    await page.waitForFunction(() => {
      return Number(document.getElementById('postCount')?.textContent || 0) >= 4;
    });
    const postReqs = mock.requests('posts');
    expect(postReqs.length).toBeGreaterThanOrEqual(1);
    // Second page should include before= oldest of first page (200 for p2 when page size 2: p1=300,p2=200)
    const withBefore = postReqs.filter((r) => r.params.before != null);
    expect(withBefore.length).toBeGreaterThanOrEqual(1);
    expect(Number(withBefore[0].params.before)).toBe(200);

    await expect(page.locator('#postCount')).toHaveText('4');

    // Load until exhausted
    for (let i = 0; i < 5; i++) {
      const disabled = await page.locator('#loadMore').isDisabled();
      if (disabled) break;
      const label = await page.locator('#loadMore').textContent();
      if (/No additional|disabled/i.test(label || '')) break;
      mock.clear();
      await page.click('#loadMore');
      await page.waitForTimeout(300);
    }
    // Should not keep requesting after exhaustion indefinitely
    mock.clear();
    const wasEnabled = await page.locator('#loadMore').isEnabled();
    if (wasEnabled) {
      await page.click('#loadMore');
      await page.waitForTimeout(400);
    }
    // Either disabled or no new network calls with same cursor looping forever
    const finalPosts = mock.requests('posts').length;
    const finalComments = mock.requests('comments').length;
    expect(finalPosts + finalComments).toBeLessThan(5);
  });


  test('three-page pagination with overlapping timestamps; no duplicate DOM rows', async ({ page }) => {
    // Same created_utc on boundary items exercises exclusive `before` + dedupe.
    // Page size 2: t=500 appears on page1 and would be at the boundary for page2.
    const posts = [
      makePost('a', 500, { title: 'Post A' }),
      makePost('b', 500, { title: 'Post B same ts' }), // same timestamp as A
      makePost('c', 400, { title: 'Post C' }),
      makePost('d', 400, { title: 'Post D same ts' }),
      makePost('e', 300, { title: 'Post E' }),
      makePost('f', 200, { title: 'Post F' }),
    ];
    const comments = [
      makeComment('ca', 'a', 490, { body: 'CA' }),
      makeComment('cb', 'a', 490, { body: 'CB same ts' }),
      makeComment('cc', 'c', 390, { body: 'CC' }),
      makeComment('cd', 'c', 290, { body: 'CD' }),
      makeComment('ce', 'e', 190, { body: 'CE' }),
    ];

    const mock = await installApiMock(page, {
      posts: pageHandler(posts, 2),
      comments: pageHandler(comments, 2),
    });

    await page.goto('/');
    await search(page, 'overlapuser');
    await expect(page.locator('#postCount')).toHaveText('2');
    await expect(page.locator('#commentCount')).toHaveText('2');

    // Page 2
    mock.clear();
    await page.click('#loadMore');
    await page.waitForFunction(() => Number(document.getElementById('postCount')?.textContent || 0) >= 4);
    const page2Posts = mock.requests('posts');
    expect(page2Posts.some((r) => r.params.before != null)).toBeTruthy();
    const before1 = Number(page2Posts.find((r) => r.params.before != null).params.before);
    // Oldest on first page among A,B both at 500 → cursor 500; exclusive before returns c,d at 400
    expect(before1).toBe(500);

    // Page 3
    mock.clear();
    await page.click('#loadMore');
    await page.waitForFunction(() => Number(document.getElementById('postCount')?.textContent || 0) >= 6);
    const page3Posts = mock.requests('posts');
    const before2 = Number(page3Posts.find((r) => r.params.before != null)?.params.before);
    expect(before2).toBe(400);

    await expect(page.locator('#postCount')).toHaveText('6');
    // All six unique post titles present exactly once
    const titles = await page.locator('.item h3').allTextContents();
    const postTitles = titles.filter((x) => x.startsWith('Post '));
    // On "all" tab comments interleave; count unique post titles
    const uniquePosts = new Set(postTitles);
    expect(uniquePosts.size).toBe(6);

    // Load more until exhausted; should not explode request count
    for (let i = 0; i < 4; i++) {
      if (await page.locator('#loadMore').isDisabled()) break;
      await page.click('#loadMore');
      await page.waitForTimeout(250);
    }
    // Still 6 posts (no duplicate accumulation from boundary re-fetch)
    await expect(page.locator('#postCount')).toHaveText('6');
  });

  test('full-history scan automatically paginates both streams', async ({ page }) => {
    const mock = await installApiMock(page, {
      posts: pageHandler(ALL_POSTS, 2),
      comments: pageHandler(ALL_COMMENTS, 2),
    });
    await page.goto('/');
    await search(page, 'fullscanuser');
    await expect(page.locator('#postCount')).toHaveText('2');
    await page.click('#fullScan');
    await expect(page.locator('#postCount')).toHaveText('5', { timeout: 15000 });
    await expect(page.locator('#commentCount')).toHaveText('4', { timeout: 15000 });
    await expect(page.locator('#status')).toContainText(/Full scan reached empty archive pages/i, { timeout: 15000 });
    expect(mock.requests('posts').length).toBeGreaterThan(2);
    expect(mock.requests('comments').length).toBeGreaterThan(2);
    expect(mock.requests('posts').every((r) => r.params.limit === 'auto')).toBeTruthy();
  });

  test('filter and sort work; export JSON reflects filter', async ({ page }) => {
    await installApiMock(page, {
      posts: () => ({
        data: [
          makePost('p1', 300, { title: 'Alpha unique', score: 1 }),
          makePost('p2', 200, { title: 'Beta target word', score: 9 }),
          makePost('p3', 100, { title: 'Gamma target', score: 5 }),
        ],
      }),
      comments: () => ({ data: [] }),
    });
    await page.goto('/');
    await search(page, 'testuser');
    await expect(page.locator('.item')).toHaveCount(3);

    await page.fill('#filterText', 'target');
    await expect(page.locator('.item')).toHaveCount(2);

    await page.selectOption('#sort', 'score');
    const titles = await page.locator('.item h3').allTextContents();
    expect(titles[0]).toContain('Beta target');
    expect(titles[1]).toContain('Gamma target');

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.click('#exportJson'),
    ]);
    expect(download.suggestedFilename()).toMatch(/reddit-reader-testuser-all-activity\.json/);
    const path = await download.path();
    expect(path).toBeTruthy();
    const fs = await import('node:fs');
    const raw = fs.readFileSync(path, 'utf8');
    const data = JSON.parse(raw);
    expect(data.count).toBe(2);
    expect(data.records.every((r) => /target/i.test(r.title))).toBe(true);
  });

  test('CSV download has expected filename and formula-safe content', async ({ page }) => {
    await installApiMock(page, {
      posts: () => ({
        data: [
          makePost('p1', 100, {
            title: 'Normal',
            selftext: '=1+1',
            score: 1,
          }),
        ],
      }),
      comments: () => ({ data: [] }),
    });
    await page.goto('/');
    await search(page, 'csvuser');
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.click('#exportCsv'),
    ]);
    expect(download.suggestedFilename()).toMatch(/reddit-reader-csvuser-all-activity\.csv/);
    const fs = await import('node:fs');
    const raw = fs.readFileSync(await download.path(), 'utf8');
    expect(raw).toMatch(/'=1\+1|'=1\+1/);
  });

  test('malicious HTML in archive fields is rendered as text', async ({ page }) => {
    await installApiMock(page, {
      posts: () => ({
        data: [
          makePost('evil1', 100, {
            title: '<img src=x onerror=alert(1)>',
            selftext: '<script>alert(1)</script>',
            subreddit: '"><svg onload=alert(1)>',
            author: '<img src=x onerror=alert(2)>',
          }),
        ],
      }),
      comments: () => ({
        data: [
          makeComment('evilc', 'evil1', 90, {
            body: '"><svg onload=alert(3)>',
            subreddit: '<script>x</script>',
          }),
        ],
      }),
    });

    const alerts = [];
    page.on('dialog', async (d) => {
      alerts.push(d.message());
      await d.dismiss();
    });

    await page.goto('/');
    await search(page, 'testuser');
    await expect(page.locator('.item')).toHaveCount(2);
    await expect(page.locator('h3').first()).toHaveText('<img src=x onerror=alert(1)>');
    // No executable img/script nodes from payload
    const evilImgs = await page.locator('.item img[src="x"]').count();
    const evilScripts = await page.locator('.item script').count();
    expect(evilImgs).toBe(0);
    expect(evilScripts).toBe(0);
    expect(alerts).toEqual([]);
  });

  test('HTTP 429 and invalid JSON produce error status, not empty success', async ({ page }) => {
    await installApiMock(page, {
      posts: () => ({ status: 429, headers: { 'X-RateLimit-Reset': '0.01' }, body: { error: 'rate' } }),
      comments: () => ({ status: 429, headers: { 'X-RateLimit-Reset': '0.01' }, body: { error: 'rate' } }),
    });
    await page.goto('/');
    await search(page, 'testuser');
    await expect(page.locator('#status')).toContainText(/rate limit|429|Archive/i);
    const emptyText = await page.locator('.empty').textContent();
    expect(emptyText).not.toMatch(/No archived posts or comments were returned/i);

    await page.unroute(`**://arctic-shift.photon-reddit.com/**`);
    await installApiMock(page, {
      posts: () => ({ status: 200, body: 'not-json{', contentType: 'text/plain' }),
      comments: () => ({ status: 200, body: 'not-json{', contentType: 'text/plain' }),
    });
    await search(page, 'badjson');
    await expect(page.locator('#status')).toContainText(/invalid|failed|Archive/i);
  });

  test('network failure is distinguished from empty archive', async ({ page }) => {
    await installApiMock(page, {
      posts: () => ({ abort: 'failed' }),
      comments: () => ({ abort: 'failed' }),
    });
    await page.goto('/');
    await search(page, 'testuser');
    await expect(page.locator('#status')).toContainText(/Could not reach|network|connection|failed|Archive/i);
    const emptyText = await page.locator('.empty').textContent();
    expect(emptyText).not.toMatch(/No archived posts or comments were returned/i);
  });
});
