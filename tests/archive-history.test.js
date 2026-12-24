import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  createProfileSnapshot,
  compareSnapshots,
  summarizeArchive,
  buildCollectionReceipt,
} from '../archive-history.js';

const posts = [
  { id: 'p1', author: 'tester', subreddit: 'science', created_utc: 1704067200, title: 'Original', selftext: 'body', __sources: ['arctic-shift'] },
  { id: 'p2', author: 'tester', subreddit: 'askscience', created_utc: 1706745600, title: 'Second', __sources: ['pullpush'] },
];
const comments = [
  { id: 'c1', author: 'tester', subreddit: 'science', created_utc: 1704153600, body: 'comment' },
];

describe('profile history', () => {
  it('creates a lightweight snapshot with stable record references', () => {
    const snapshot = createProfileSnapshot({ username: 'tester', posts, comments, mode: 'full', createdAt: '2026-12-23T10:00:00.000Z' });
    assert.equal(snapshot.counts.posts, 2);
    assert.equal(snapshot.counts.comments, 1);
    assert.equal(snapshot.refs.length, 3);
    assert.equal(snapshot.refs[0].key, 'post:p1');
    assert.equal(snapshot.runSummary, null);
  });

  it('compares snapshots without treating absent rows as deleted', () => {
    const oldSnapshot = createProfileSnapshot({ username: 'tester', posts, comments, createdAt: '2026-12-22T10:00:00.000Z' });
    const newSnapshot = createProfileSnapshot({
      username: 'tester',
      posts: [{ ...posts[0], title: 'Edited' }, { id: 'p3', author: 'tester', created_utc: 1709251200, title: 'New' }],
      comments: [],
      createdAt: '2026-12-23T10:00:00.000Z',
    });
    const diff = compareSnapshots(oldSnapshot, newSnapshot);
    assert.equal(diff.counts.added, 1);
    assert.equal(diff.counts.changed, 1);
    assert.equal(diff.counts.noLongerObserved, 2);
    assert.match(diff.note, /does not prove/);
  });

  it('rejects comparison between different users', () => {
    const a = createProfileSnapshot({ username: 'a', posts });
    const b = createProfileSnapshot({ username: 'b', posts });
    assert.throws(() => compareSnapshots(a, b), /different profiles/);
  });

  it('summarizes date, subreddit, source and monthly counts', () => {
    const summary = summarizeArchive(posts, comments);
    assert.equal(summary.counts.uniqueRecords, 3);
    assert.equal(summary.subredditCount, 2);
    assert.equal(summary.topSubreddits[0].name, 'science');
    assert.equal(summary.sources.find((x) => x.name === 'arctic-shift').count, 1);
    assert.equal(summary.months.length, 2);
  });

  it('labels fast receipts as bounded samples rather than complete archives', () => {
    const receipt = buildCollectionReceipt({
      username: 'tester', mode: 'fast', runReport: { mode: 'fast', scanComplete: false, sources: {} }, posts, comments,
    });
    assert.equal(receipt.outcome, 'bounded-sample');
    assert.equal(receipt.counts.uniqueRecords, 3);
  });
});
