// Native (Capacitor) persistence backend — app-private file storage.
//
// Replaces IndexedDB in the APK build. Files live in the Capacitor Filesystem
// plugin's app-private directory (/data/data/<package>/files on Android),
// which the system storage cleaner cannot evict and which survives APK
// upgrades. Implements the same Backend contract as idb.ts (see
// persistence.ts); the per-record diff/sweep semantics from idb.ts map onto
// write/unlink/readdir one-to-one.
//
// Layout (under Directory.Data):
//   freeder-state/feeds.json             — the whole feed list (small)
//   freeder-state/meta.json              — settings + image accounting
//   freeder-state/articles/<sha256(id)>  — one file per article record
//
// Self-heals (dedupe / dlState migration / orphan drop) live in
// persistence.ts and run above both backends, so native gets them unchanged.

import { Filesystem, Directory, Encoding } from '@capacitor/filesystem';
import type { PersistedState } from './idb.js';

const STATE_DIR = 'freeder-state';
const ARTICLES_DIR = `${STATE_DIR}/articles`;
const FEEDS_PATH = `${STATE_DIR}/feeds.json`;
const META_PATH = `${STATE_DIR}/meta.json`;

async function sha256hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

// Read a JSON file; missing file (first launch / nothing saved yet) = null.
//
// Anything else — corrupt JSON (interrupted write), a legacy file where a
// directory belongs, or a missing-file error whose text this plugin version
// phrases differently — is QUARANTINED (renamed aside, data recoverable from
// app-private storage) and treated as absent for this boot. 2026-12-17:
// previously ANY such error rethrew, and Store.tsx's loadPersisted catch
// then disabled persistence for the whole session — the user saw the
// "Couldn't read saved data" banner on EVERY boot and every change (feeds,
// proxy URL) was silently discarded. Quarantine keeps persistence alive.
//
// Safety: we only continue when the quarantine RENAME succeeded — a failed
// rename means the fault may be a transient I/O error, in which case we
// rethrow after all (Store disables persistence rather than risk a
// save-over-real-data wipe).
async function quarantineAndContinue(path: string, cause: any): Promise<null> {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  await Filesystem.rename({ from: path, to: `${path}.corrupt-${stamp}`, directory: Directory.Data });
  console.warn(`[native-files] quarantined unreadable state file ${path}:`, cause?.message || cause);
  return null;
}

async function readJsonFile(path: string): Promise<any | null> {
  let text: string;
  try {
    // Filesystem v9: string reads are base64 by default — always UTF8 for JSON text.
    const res = await Filesystem.readFile({ path, directory: Directory.Data, encoding: Encoding.UTF8 });
    text = typeof res.data === 'string' ? res.data : await res.data.text();
  } catch (readErr: any) {
    if (readErr && /does not exist/i.test(readErr.message || '')) return null;
    // Missing under an unexpected error text vs. exists-but-unreadable:
    // only the latter is safe to quarantine.
    const exists = await Filesystem.stat({ path, directory: Directory.Data }).then(() => true).catch(() => false);
    if (!exists) return null;
    return quarantineAndContinue(path, readErr);
  }
  try {
    return JSON.parse(text);
  } catch (parseErr) {
    // The file read fine but isn't JSON — definitely corrupt, never transient.
    return quarantineAndContinue(path, parseErr);
  }
}

// Raw read — no self-heals here; persistence.ts applies them above both
// backends so the browser and native paths share one healing code path.
export async function readRaw(): Promise<PersistedState> {
  const [feeds, meta, listing] = await Promise.all([
    readJsonFile(FEEDS_PATH),
    readJsonFile(META_PATH),
    (async () => {
      try {
        const res = await Filesystem.readdir({ path: ARTICLES_DIR, directory: Directory.Data });
        return res.files.map((f: any) => (typeof f === 'string' ? { name: f } : f));
      } catch (e: any) {
        if (e && /does not exist/i.test(e.message || '')) return [];
        // Same quarantine philosophy as readJsonFile: a FILE squatting at the
        // articles path (legacy layout) is renamed aside and we continue with
        // no articles; anything unproven is rethrown (persistence disabled)
        // rather than risk a wipe.
        const st: any = await Filesystem.stat({ path: ARTICLES_DIR, directory: Directory.Data }).catch(() => null);
        if (st && st.type === 'file') {
          await quarantineAndContinue(ARTICLES_DIR, e);
          return [];
        }
        if (!st) return [];
        throw e;
      }
    })(),
  ]);
  const articles: any[] = [];
  for (const f of listing) {
    if (!f.name.endsWith('.json')) continue;
    const art = await readJsonFile(`${ARTICLES_DIR}/${f.name}`);
    if (art) articles.push(art);
  }
  return {
    feeds: Array.isArray(feeds) ? feeds : [],
    articles,
    meta: meta && typeof meta === 'object' ? meta : {},
  };
}

// In-module snapshot of what we last wrote, so saves are incremental
// (identical semantics to idb.ts — a mark-read writes one small file).
let lastFeedsJson = new Map<string, string>();
let lastArticlesJson = new Map<string, string>();
let lastMetaJson = '';

export async function savePersisted(state: PersistedState): Promise<void> {
  // Filesystem v9 mkdir THROWS if the directory already exists (even with
  // recursive:true — ionfilesystemlib refuses to overwrite). Without the
  // catch, the second and every later save dies here and nothing persists.
  await Filesystem.mkdir({ path: ARTICLES_DIR, directory: Directory.Data, recursive: true }).catch(() => {});

  // Delete sweep FIRST, mirroring idb.ts's key-only getAllKeys pass: article
  // files on disk that are absent from the current state must actually leave
  // app-private storage (feed deletion must be permanent).
  const idToHash = new Map<string, string>();
  for (const art of state.articles) idToHash.set(art.id, await sha256hex(art.id));

  const writeQueue: Array<Promise<any>> = [];
  for (const art of state.articles) {
    const json = JSON.stringify(art);
    if (lastArticlesJson.get(art.id) === json) continue;
    writeQueue.push(
      Filesystem.writeFile({ path: `${ARTICLES_DIR}/${idToHash.get(art.id)}.json`, data: json, directory: Directory.Data, encoding: Encoding.UTF8 })
        .then(() => { lastArticlesJson.set(art.id, json); }),
    );
  }

  const listing = await Filesystem.readdir({ path: ARTICLES_DIR, directory: Directory.Data });
  const staleDeletes: Array<Promise<any>> = [];
  const currentFiles = new Set<string>();
  for (const art of state.articles) currentFiles.add(`${idToHash.get(art.id)}.json`);
  for (const raw of listing.files) {
    const f = typeof raw === 'string' ? { name: raw } : raw;
    if (!f.name.endsWith('.json')) continue;
    if (!currentFiles.has(f.name)) {
      staleDeletes.push(Filesystem.deleteFile({ path: `${ARTICLES_DIR}/${f.name}`, directory: Directory.Data }));
    }
  }

  for (const feed of state.feeds) lastFeedsJson.set(feed.id, JSON.stringify(feed));

  const metaJson = JSON.stringify(state.meta);
  const writes: Array<Promise<any>> = [
    ...writeQueue,
    ...staleDeletes,
    Filesystem.writeFile({ path: FEEDS_PATH, data: JSON.stringify(state.feeds), directory: Directory.Data, encoding: Encoding.UTF8 }),
  ];
  if (metaJson !== lastMetaJson) {
    writes.push(Filesystem.writeFile({ path: META_PATH, data: metaJson, directory: Directory.Data, encoding: Encoding.UTF8 }));
    lastMetaJson = metaJson;
  }
  await Promise.all(writes);
}
