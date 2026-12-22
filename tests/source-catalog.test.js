import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SOURCE_CATALOG, sourceFamilies, sourceLabels } from '../source-catalog.js';

describe('source provenance and independence', () => {
  it('does not mislabel Pushshift-derived mirrors as independent sources', () => {
    const family = sourceFamilies(['arctic-shift', 'pullpush', 'arctic-shift-dump', 'hf-open-index-arctic']);
    assert.deepEqual(family, ['pushshift-derived']);
  });
  it('separates Reddit and Wayback verification from archive mirrors', () => {
    const family = sourceFamilies(['arctic-shift', 'reddit-official-api', 'wayback-machine']);
    assert.deepEqual(family, ['pushshift-derived', 'reddit-primary', 'web-capture']);
    assert.equal(SOURCE_CATALOG['reddit-official-api'].independentFamily, true);
  });
  it('provides readable source labels', () => {
    assert.deepEqual(sourceLabels(['arctic-shift', 'pullpush']), ['Arctic Shift API', 'PullPush']);
  });
});
