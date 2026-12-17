// IndexedDB persistence for freeder (browser/PWA backend).
// feeds and articles live here (too big for localStorage); small UI prefs too.
// Saves are diffed per-record so marking an article read doesn't rewrite 25MB.
//
// Capacitor migration: this is one of two backends behind persistence.ts.
// readRaw() performs ONLY the raw reads — the load-time self-heals (dedupe,
// dlState migration, orphan drop) moved to persistence.ts so the native
// file backend gets the exact same healing path.

const DB_NAME = 'freeder';
const DB_VERSION = 1;

let dbPromise: Promise<IDBDatabase> | null = null;

function openDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('feeds')) {
        db.createObjectStore('feeds', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('articles')) {
        const store = db.createObjectStore('articles', { keyPath: 'id' });
        store.createIndex('feedId', 'feedId', { unique: false });
      }
      if (!db.objectStoreNames.contains('meta')) {
        db.createObjectStore('meta', { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function txStore<T>(db: IDBDatabase, store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export interface PersistedState {
  feeds: any[];
  articles: any[];
  meta: Record<string, any>;
}

export async function readRaw(): Promise<PersistedState> {
  const db = await openDB();
  const [feeds, articles, metaRows] = await Promise.all([
    txStore<any[]>(db, 'feeds', 'readonly', (s) => s.getAll()),
    txStore<any[]>(db, 'articles', 'readonly', (s) => s.getAll()),
    txStore<any[]>(db, 'meta', 'readonly', (s) => s.getAll()),
  ]);
  const meta: Record<string, any> = {};
  for (const row of metaRows) meta[row.key] = row.value;
  return { feeds: feeds || [], articles: articles || [], meta };
}

// In-module snapshot of what we last wrote, so saves are incremental.
let lastFeedsJson = new Map<string, string>();
let lastArticlesJson = new Map<string, string>();
let lastMetaJson = '';

export async function savePersisted(state: PersistedState): Promise<void> {
  const db = await openDB();

  // Delete sweep FIRST (key-only read pass): rows in the DB that are absent
  // from the current state must actually leave IndexedDB. The old sweep was
  // driven by the in-session snapshot, which only knew rows written earlier
  // in the same session — anything deleted before the first save of a
  // session (e.g. a feed delete right after boot) stayed in IDB forever and
  // its articles resurrected on the next load (2026-12-09 user report). A
  // getAllKeys pass is cheap even with thousands of records. This must
  // complete BEFORE the readwrite transactions open: overlapping IDB
  // transactions on one store are serialized, and a delete queued on an
  // already-committed transaction throws TransactionInactiveError.
  const seenFeeds = new Set(state.feeds.map((f) => f.id));
  const seenArts = new Set(state.articles.map((a) => a.id));
  const [dbFeedKeys, dbArtKeys] = await Promise.all([
    txStore<IDBValidKey[]>(db, 'feeds', 'readonly', (s) => s.getAllKeys()),
    txStore<IDBValidKey[]>(db, 'articles', 'readonly', (s) => s.getAllKeys()),
  ]);
  const staleFeedKeys = (dbFeedKeys as string[]).filter((id) => !seenFeeds.has(id));
  const staleArtKeys = (dbArtKeys as string[]).filter((id) => !seenArts.has(id));

  const feedTx = db.transaction('feeds', 'readwrite');
  const artTx = db.transaction('articles', 'readwrite');
  const metaTx = db.transaction('meta', 'readwrite');

  const feedsStore = feedTx.objectStore('feeds');
  for (const feed of state.feeds) {
    const json = JSON.stringify(feed);
    if (lastFeedsJson.get(feed.id) !== json) {
      feedsStore.put(feed);
      lastFeedsJson.set(feed.id, json);
    }
  }
  for (const id of staleFeedKeys) { feedsStore.delete(id); lastFeedsJson.delete(id); }

  const artStore = artTx.objectStore('articles');
  for (const art of state.articles) {
    const json = JSON.stringify(art);
    if (lastArticlesJson.get(art.id) !== json) {
      artStore.put(art);
      lastArticlesJson.set(art.id, json);
    }
  }
  for (const id of staleArtKeys) { artStore.delete(id); lastArticlesJson.delete(id); }

  const metaStore = metaTx.objectStore('meta');
  const metaJson = JSON.stringify(state.meta);
  if (metaJson !== lastMetaJson) {
    for (const [key, value] of Object.entries(state.meta)) metaStore.put({ key, value });
    lastMetaJson = metaJson;
  }

  await Promise.all([
    new Promise((res, rej) => { feedTx.oncomplete = () => res(null); feedTx.onerror = () => rej(feedTx.error); }),
    new Promise((res, rej) => { artTx.oncomplete = () => res(null); artTx.onerror = () => rej(artTx.error); }),
    new Promise((res, rej) => { metaTx.oncomplete = () => res(null); metaTx.onerror = () => rej(metaTx.error); }),
  ]);
}
