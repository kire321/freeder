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

const msg = (e: any) => String(e?.message || e);

// Verify the articles directory exists and can be listed. mkdir in v9 throws
// when the dir already exists (even recursive:true) and older code swallowed
// every mkdir error — then a failing readdir aborted the whole save before
// feeds/meta were ever written. Now: create best-effort, then VERIFY by
// listing (with a short retry for directory-creation races), and never make
// feeds/meta durability depend on this listing.
async function ensureArticlesDir(): Promise<string[] | null> {
  await Filesystem.mkdir({ path: ARTICLES_DIR, directory: Directory.Data, recursive: true }).catch(() => {});
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const files: any[] = (await Filesystem.readdir({ path: ARTICLES_DIR, directory: Directory.Data })).files as any[];
      return files.map((f) => String(typeof f === 'string' ? f : f.name));
    } catch (e) {
      if (attempt < 2) await new Promise((r) => setTimeout(r, 80));
      else return null; // caller skips the sweep, never the essential writes
    }
  }
  return null;
}

export async function savePersisted(state: PersistedState): Promise<void> {
  const failures: string[] = [];

  // 1. ESSENTIAL SMALL STATE FIRST (proxy/settings in meta, feed list).
  // Never gated on article-dir operations. Last-known caches update ONLY
  // after a confirmed successful write — the old code marked metaJson written
  // BEFORE the write resolved, so a single transient failure suppressed every
  // future meta save for the rest of the session.
  const metaJson = JSON.stringify(state.meta);
  const metaChanged = metaJson !== lastMetaJson;
  const essential: Array<Promise<void>> = [];
  essential.push(
    Promise.resolve(Filesystem.writeFile({ path: FEEDS_PATH, data: JSON.stringify(state.feeds), directory: Directory.Data, encoding: Encoding.UTF8 }))
      .then(() => undefined)
      .catch((e) => { failures.push(`feeds: ${msg(e)}`); }),
  );
  if (metaChanged) {
    essential.push(
      Promise.resolve(Filesystem.writeFile({ path: META_PATH, data: metaJson, directory: Directory.Data, encoding: Encoding.UTF8 }))
        .then(() => { lastMetaJson = metaJson; })
        .catch((e) => { failures.push(`meta: ${msg(e)}`); }),
    );
  }
  await Promise.all(essential);

  // 2. Verify the articles directory (also needed before article writes).
  const listing = await ensureArticlesDir();

  // 3. Per-article incremental writes — isolated so one bad record cannot
  // starve the others. Cache marks update only on success.
  const idToHash = new Map<string, string>();
  for (const art of state.articles) idToHash.set(art.id, await sha256hex(art.id));
  const articleWrites: Array<Promise<void>> = [];
  for (const art of state.articles) {
    const json = JSON.stringify(art);
    if (lastArticlesJson.get(art.id) === json) continue;
    const path = `${ARTICLES_DIR}/${idToHash.get(art.id)}.json`;
    articleWrites.push(
      Promise.resolve(Filesystem.writeFile({ path, data: json, directory: Directory.Data, encoding: Encoding.UTF8 }))
        .then(() => { lastArticlesJson.set(art.id, json); })
        .catch((e) => { failures.push(`article ${String(art.id).slice(0, 24)}: ${msg(e)}`); }),
    );
  }
  await Promise.all(articleWrites);

  // 4. Stale-file sweep: best effort. If listing failed (see step 2) we skip
  // deletes for this save rather than failing it — orphan files are cheap,
  // losing settings/feeds is not. Never sweep when `listing` is unknown.
  if (listing !== null) {
    const currentFiles = new Set<string>();
    for (const art of state.articles) currentFiles.add(`${idToHash.get(art.id)}.json`);
    const deletes: Array<Promise<void>> = [];
    for (const name of listing) {
      if (!name.endsWith('.json') || currentFiles.has(name)) continue;
      deletes.push(Filesystem.deleteFile({ path: `${ARTICLES_DIR}/${name}`, directory: Directory.Data })
        .catch((e) => { failures.push(`delete ${name}: ${msg(e)}`); }));
    }
    await Promise.all(deletes);
  }

  for (const feed of state.feeds) lastFeedsJson.set(feed.id, JSON.stringify(feed));

  if (failures.length > 0) {
    throw new Error(failures.slice(0, 5).join('; ') + (failures.length > 5 ? ` (+${failures.length - 5} more)` : ''));
  }
}

// Live write/read round-trip probe for on-screen storage diagnostics.
// Surfaces the EXACT plugin error message when file storage is failing.
export async function probeStorage(): Promise<{ ok: boolean; detail: string }> {
  const probePath = `${STATE_DIR}/.write-probe.json`;
  try {
    await Filesystem.mkdir({ path: STATE_DIR, directory: Directory.Data, recursive: true }).catch(() => {});
    const payload = JSON.stringify({ t: Date.now(), v: 'ok' });
    await Filesystem.writeFile({ path: probePath, data: payload, directory: Directory.Data, encoding: Encoding.UTF8 });
    const res = await Filesystem.readFile({ path: probePath, directory: Directory.Data, encoding: Encoding.UTF8 });
    const text = typeof res.data === 'string' ? res.data : await res.data.text();
    await Filesystem.deleteFile({ path: probePath, directory: Directory.Data }).catch(() => {});
    if (text !== payload) return { ok: false, detail: `read-back mismatch (${text.slice(0, 40)})` };
    return { ok: true, detail: 'write + read verified' };
  } catch (e) {
    await Filesystem.deleteFile({ path: probePath, directory: Directory.Data }).catch(() => {});
    return { ok: false, detail: msg(e) };
  }
}
