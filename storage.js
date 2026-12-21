/** IndexedDB persistence for resumable profile scans. */

const DB_NAME = 'reddit-reader-v2';
const DB_VERSION = 1;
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
