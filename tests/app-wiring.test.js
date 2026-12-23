import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const appSource = await readFile(new URL('../app.js', import.meta.url), 'utf8');

describe('application wiring', () => {
  it('declares and consistently calls the automatic-backup function', () => {
    assert.match(appSource, /async function writeAutomaticBackup\s*\(/);
    assert.doesNotMatch(appSource, /\bwriteAutoBackup\s*\(/);
    const references = appSource.match(/\bwriteAutomaticBackup\s*\(/g) || [];
    // Definition plus Fast, Full, import, manual-export and folder-setup callers.
    assert.equal(references.length, 6);
  });
});
