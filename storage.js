/** IndexedDB persistence for resumable profile scans. */

const DB_NAME = 'reddit-reader-v3';
const DB_VERSION = 3;
let dbPromise;

function openDb() {
  if (typeof indexedDB === 'undefined') return Promise.reject(new Error('IndexedDB is unavailable.'));
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('profiles')) db.createObjectStore('profiles', { keyPath: 'username' });
      if (!db.objectStoreNames.contains('records')) {
        const store = db.createObjectStore('records', { keyPath: ['username', 'kind', 'id'] });
        store.createIndex('byProfile', 'username', { unique: false });
      }
      if (!db.objectStoreNames.contains('settings')) db.createObjectStore('settings', { keyPath: 'key' });
      if (!db.objectStoreNames.contains('snapshots')) {
        const snapshots = db.createObjectStore('snapshots', { keyPath: 'id' });
        snapshots.createIndex('byUsername', 'username', { unique: false });
        snapshots.createIndex('byUsernameCreated', ['username', 'createdAt'], { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Could not open local archive storage.'));
    request.onblocked = () => reject(new Error('Local archive storage is blocked by another tab.'));
  }).catch((error) => { dbPromise = null; throw error; });
  return dbPromise;
}

export async function saveProfileState(username, profile) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('profiles', 'readwrite');
    tx.objectStore('profiles').put({ username, ...profile, savedAt: new Date().toISOString() });
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error || new Error('Could not save scan checkpoint.'));
    tx.onabort = () => reject(tx.error || new Error('Checkpoint save was aborted.'));
  });
}

export async function saveRecords(username, kind, records) {
  if (!records || !records.length) return true;
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('records', 'readwrite');
    const store = tx.objectStore('records');
    for (const record of records) {
      const rawId = record && (record.id || record.name || record.permalink);
      const id = rawId == null ? JSON.stringify([record && record.author, record && record.created_utc, record && (record.title || record.body)]) : String(rawId).replace(/^t[13]_/, '');
      store.put({ ...record, username, kind, id, __kind: undefined });
    }
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error || new Error('Could not save retrieved records.'));
    tx.onabort = () => reject(tx.error || new Error('Record save was aborted.'));
  });
}

export async function loadProfile(username) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['profiles', 'records'], 'readonly');
    const profileRequest = tx.objectStore('profiles').get(username);
    const recordsRequest = tx.objectStore('records').index('byProfile').getAll(username);
    tx.oncomplete = () => {
      const records = recordsRequest.result || [];
      resolve({
        profile: profileRequest.result || null,
        posts: records.filter((x) => x.kind === 'post').map(stripStorageFields),
        comments: records.filter((x) => x.kind === 'comment').map(stripStorageFields),
      });
    };
    tx.onerror = () => reject(tx.error || new Error('Could not restore saved profile.'));
  });
}

function stripStorageFields(record) {
  const { username, kind, id, __kind, ...data } = record;
  return data;
}

export async function clearProfile(username) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['profiles', 'records'], 'readwrite');
    tx.objectStore('profiles').delete(username);
    const index = tx.objectStore('records').index('byProfile');
    const request = index.openCursor(IDBKeyRange.only(username));
    request.onsuccess = () => {
      const cursor = request.result;
      if (cursor) { cursor.delete(); cursor.continue(); }
    };
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error || new Error('Could not clear saved profile.'));
  });
}


export async function setSetting(key, value) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('settings', 'readwrite');
    tx.objectStore('settings').put({ key, value, updatedAt: new Date().toISOString() });
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error || new Error(`Could not save setting ${key}.`));
    tx.onabort = () => reject(tx.error || new Error(`Saving setting ${key} was aborted.`));
  });
}

export async function getSetting(key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('settings', 'readonly');
    const request = tx.objectStore('settings').get(key);
    tx.oncomplete = () => resolve(request.result?.value ?? null);
    tx.onerror = () => reject(tx.error || new Error(`Could not read setting ${key}.`));
  });
}

export async function requestPersistentStorage() {
  const storage = globalThis.navigator?.storage;
  const result = { supported: !!storage, persisted: false, estimate: null, error: null };
  try {
    if (storage?.persisted) result.persisted = await storage.persisted();
    if (!result.persisted && storage?.persist) result.persisted = await storage.persist();
    if (storage?.estimate) {
      const estimate = await storage.estimate();
      result.estimate = {
        usage: Number(estimate.usage || 0),
        quota: Number(estimate.quota || 0),
        usageDetails: estimate.usageDetails || null,
      };
    }
  } catch (error) {
    result.error = error.message || String(error);
  }
  return result;
}

export async function listStoredProfiles() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('profiles', 'readonly');
    const request = tx.objectStore('profiles').getAll();
    tx.oncomplete = () => resolve(request.result || []);
    tx.onerror = () => reject(tx.error || new Error('Could not list local profiles.'));
  });
}


export async function saveSnapshot(snapshot) {
  if (!snapshot?.id || !snapshot?.username) throw new Error('Snapshot ID and username are required.');
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('snapshots', 'readwrite');
    tx.objectStore('snapshots').put(snapshot);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error || new Error('Could not save profile snapshot.'));
    tx.onabort = () => reject(tx.error || new Error('Snapshot save was aborted.'));
  });
}

export async function listSnapshots(username, limit = 50) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('snapshots', 'readonly');
    const request = tx.objectStore('snapshots').index('byUsernameCreated').getAll(
      IDBKeyRange.bound([username, ''], [username, '\uffff'])
    );
    tx.oncomplete = () => {
      const rows = request.result || [];
      rows.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      resolve(rows.slice(0, Math.max(1, Number(limit) || 50)));
    };
    tx.onerror = () => reject(tx.error || new Error('Could not list profile snapshots.'));
  });
}

export async function saveSnapshots(snapshots = []) {
  if (!snapshots.length) return true;
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('snapshots', 'readwrite');
    const store = tx.objectStore('snapshots');
    for (const snapshot of snapshots) if (snapshot?.id && snapshot?.username) store.put(snapshot);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error || new Error('Could not import snapshots.'));
    tx.onabort = () => reject(tx.error || new Error('Snapshot import was aborted.'));
  });
}
