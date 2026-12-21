import { test, expect } from '@playwright/test';
import { installApiMock, makePost, makeComment } from './helpers/apiMock.js';

const recent = Math.floor(Date.now() / 1000) - 600;
const currentYear = new Date(recent * 1000).getUTCFullYear();
const POSTS = [makePost('p1', recent, { title: 'Alpha post', score: 10 })];
const COMMENTS = [makeComment('c1', 'p1', recent - 10, { body: 'First comment' })];

function standardHandlers(overrides = {}) {
  return {
    users: () => ({ data: [{ author: 'testuser', _meta: {
      earliest_post_at: recent - 1800,
      earliest_comment_at: recent - 1800,
      num_posts: 1,
      num_comments: 1,
    } }] }),
    subreddits: () => ({ data: [{ subreddit: 'test', count: 2 }] }),
    postAggregate: () => ({ data: [{ created_utc: `${currentYear}-01-01T00:00:00.000Z`, count: 1 }] }),
    commentAggregate: () => ({ data: [{ created_utc: `${currentYear}-01-01T00:00:00.000Z`, count: 1 }] }),
    posts: () => ({ data: POSTS }),
    comments: () => ({ data: COMMENTS }),
    ...overrides,
  };
}

async function run(page, username = 'testuser', mode = 'fast') {
  await page.fill('#username', username);
  if (mode === 'full') await page.locator('#modeFull').check();
  else await page.locator('#modeFast').check();
  await page.click('#runBtn');
  await expect(page.locator('#status')).toContainText(mode === 'full' ? 'Retrieved' : 'Fast search retrieved', { timeout: 15000 });
}

test.describe('Reddit Reader 3.0.1 browser workflow', () => {
  test('shows exactly two retrieval modes, defaults to Fast and removes explanatory copy', async ({ page }) => {
    await installApiMock(page, standardHandlers());
    await page.goto('/');
    await expect(page.locator('#runBtn')).toHaveText('Run fast search');
    await expect(page.locator('.mode-option')).toHaveCount(2);
    await expect(page.locator('#modeFast')).toBeChecked();
    await expect(page.locator('#modeFull')).not.toBeChecked();
    await expect(page.locator('#loadMore')).toHaveCount(0);
    await expect(page.locator('#fullScan')).toHaveCount(0);
    await expect(page.locator('#coverageCheck')).toHaveCount(0);
    await expect(page.locator('.lead')).toHaveCount(0);
    await expect(page.locator('.note')).toHaveCount(0);
    await expect(page.locator('body')).not.toContainText('Look up archived posts and comments by username');
    await expect(page.locator('body')).not.toContainText('No Reddit login. Queries the public Arctic Shift archive');
  });

  test('Fast mode makes only two bounded newest-page requests', async ({ page }) => {
    const mock = await installApiMock(page, standardHandlers());
    await page.goto('/');
    await run(page, 'testuser', 'fast');
    expect(mock.requests('posts')).toHaveLength(1);
    expect(mock.requests('comments')).toHaveLength(1);
    expect(mock.requests('posts')[0].params.limit).toBe('100');
    expect(mock.requests('comments')[0].params.limit).toBe('100');
    expect(mock.requests('posts')[0].params.sort).toBe('desc');
    expect(mock.requests('comments')[0].params.sort).toBe('desc');
    expect(mock.requests('users')).toHaveLength(0);
    expect(mock.requests('subreddits')).toHaveLength(0);
    expect(mock.requests('postAggregate')).toHaveLength(0);
    expect(mock.requests('commentAggregate')).toHaveLength(0);
    await expect(page.locator('.item')).toHaveCount(2);
  });

  test('runs full multi-route retrieval and renders posts/comments', async ({ page }) => {
    const mock = await installApiMock(page, standardHandlers());
    await page.goto('/');
    await run(page, 'testuser', 'full');
    await expect(page.locator('#profileName')).toHaveText('u/testuser');
    await expect(page.locator('#postCount')).toHaveCount(0);
    await expect(page.locator('#commentCount')).toHaveCount(0);
    await expect(page.locator('.item')).toHaveCount(2);
    const postRequests = mock.requests('posts');
    const commentRequests = mock.requests('comments');
    expect(postRequests.some((entry) => entry.params.sort === 'asc')).toBeTruthy();
    expect(postRequests.some((entry) => entry.params.sort === 'desc')).toBeTruthy();
    expect(commentRequests.some((entry) => entry.params.sort === 'asc')).toBeTruthy();
    expect(commentRequests.some((entry) => entry.params.sort === 'desc')).toBeTruthy();
    expect(mock.requests('subreddits').length).toBe(1);
  });

  test('filters and switches record tabs without losing data', async ({ page }) => {
    await installApiMock(page, standardHandlers());
    await page.goto('/');
    await run(page);
    await page.click('.tab[data-kind="post"]');
    await expect(page.locator('.item')).toHaveCount(1);
    await page.click('.tab[data-kind="comment"]');
    await expect(page.locator('.item')).toHaveCount(1);
    await page.click('.tab[data-kind="all"]');
    await page.fill('#filterText', 'Alpha');
    await expect(page.locator('.item')).toHaveCount(1);
    await expect(page.locator('.item h3')).toHaveText('Alpha post');
  });

  test('surfaces the full response detail from a failed archive query', async ({ page }) => {
    await installApiMock(page, standardHandlers({
      posts: () => ({ status: 400, body: { error: 'invalid test query' } }),
    }));
    await page.goto('/');
    await page.fill('#username', 'testuser');
    await page.click('#runBtn');
    await expect(page.locator('#status')).toContainText(/invalid test query|Request failed/);
  });
});
