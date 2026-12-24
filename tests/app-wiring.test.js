import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const appSource = await readFile(new URL('../app.js', import.meta.url), 'utf8');

describe('application wiring', () => {
  it('declares and consistently calls the automatic-backup function', () => {
    assert.match(appSource, /async function writeAutomaticBackup\s*\(/);
    assert.doesNotMatch(appSource, /\bwriteAutoBackup\s*\(/);
    const references = appSource.match(/\bwriteAutomaticBackup\s*\(/g) || [];
    // Definition plus search, import, manual-export and folder-setup callers.
    assert.equal(references.length, 5);
  });
});

import { readFile as readHtml } from 'node:fs/promises';
const indexSource = await readHtml(new URL('../index.html', import.meta.url), 'utf8');
const storageSource = await readFile(new URL('../storage.js', import.meta.url), 'utf8');

describe('practical local archive wiring', () => {
  it('provides local archive controls in the existing compact interface', () => {
    for (const id of ['localProfileSelect', 'loadLocalArchive', 'archiveSummary', 'saveSnapshot', 'compareSnapshots', 'exportSnapshotDiff', 'exportReceipt', 'archiveToolsOutput']) {
      assert.match(indexSource, new RegExp(`id="${id}"`));
      assert.match(appSource, new RegExp(`\\$\\('${id}'\\)`));
    }
  });

  it('upgrades the existing IndexedDB schema with a profile snapshot store', () => {
    assert.match(storageSource, /const DB_VERSION = 3/);
    assert.match(storageSource, /createObjectStore\('snapshots'/);
    assert.match(storageSource, /createIndex\('byUsernameCreated'/);
    assert.match(storageSource, /export async function saveSnapshot/);
    assert.match(storageSource, /export async function listSnapshots/);
  });
});
