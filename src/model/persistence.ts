// Persistence seam for freeder — one API, two backends.
//
// Why (Capacitor migration, 2026-12-10): the browser platform evicts the
// shared kire321.github.io origin roughly weekly, taking IndexedDB, Cache API
// and localStorage together, no matter what the app does. In the native
// (Capacitor APK) build, all state moves to app-private file storage that
// Android's storage cleaner cannot touch and that survives APK upgrades.
//
// Everything above this seam (Store, sync, controller) talks to
// loadPersisted/savePersisted only and does not know which backend is
// underneath.
//
// Backends:
//   - idb.ts         — IndexedDB (browser / PWA; also all current web tests)
//   - native-files.ts — @capacitor/filesystem app-private files (APK)

import { Capacitor } from '@capacitor/core';
import { normalizeLoadedState } from '../controller/controller.js';
import type { PersistedState } from './idb.js';
import * as idb from './idb.js';

export type { PersistedState };

// The contract every backend implements. readRaw is a PURE read (no
// self-heals); the heals below run above both backends so browser and
// native share one healing code path.
interface Backend {
  readRaw(): Promise<PersistedState>;
  savePersisted(state: PersistedState): Promise<void>;
  probeStorage?(): Promise<{ ok: boolean; detail: string }>;
}

// Load-time self-heals (previously inside idb.ts's loadPersisted — they ran
// ONLY on the browser path; the native backend must apply the identical
// sequence):
//  1. Legacy duplicate-id cleanup (2026-11-28 merge bug): collapse repeated
//     ids to the first record at load; the next save then drops extra rows.
//  2. Download-state migration (issue #4): old records get dlState 'none',
//     interrupted downloads become 'pending' again (normalizeLoadedState).
//  3. Orphan self-heal (2026-12-09): articles whose feed was deleted must NOT
//     resurrect — drop them at load.
export function healLoadedState(raw: PersistedState): PersistedState {
  // Defensive (2026-12-17): drop null/non-object records BEFORE the maps
  // below — normalizeLoadedState reads properties off each entry, and one
  // null in a legacy feeds.json would throw the whole load into Store's
  // persistDisabled path (banner + nothing ever saves).
  const cleanArticles = (raw.articles || []).filter((a) => a && typeof a === 'object');
  const cleanFeeds = (raw.feeds || []).filter((f) => f && typeof f === 'object');
  const seenArt = new Set<string>();
  const articlesDeduped = cleanArticles.filter((a) => (seenArt.has(a.id) ? false : (seenArt.add(a.id), true)));
  const seenFeed = new Set<string>();
  const feedsDeduped = cleanFeeds.filter((f) => (seenFeed.has(f.id) ? false : (seenFeed.add(f.id), true)));
  const migrated = normalizeLoadedState(feedsDeduped, articlesDeduped);
  const feedIds = new Set(migrated.feeds.map((f: any) => f.id));
  const articlesOrphanFiltered = migrated.articles.filter((a: any) => feedIds.has(a.feedId));
  return { feeds: migrated.feeds, articles: articlesOrphanFiltered, meta: raw.meta || {} };
}

let nativeBackend: Backend | null = null;
let nativeChecked = false;

async function resolveNativeBackend(): Promise<Backend | null> {
  if (nativeChecked) return nativeBackend;
  nativeChecked = true;
  try {
    nativeBackend = (await import('./native-files.js')) as unknown as Backend;
  } catch (e) {
    // Module missing (web build) or plugin unavailable — fall back to IDB.
    console.warn('[persistence] native backend unavailable, using IndexedDB:', e);
    nativeBackend = null;
  }
  return nativeBackend;
}

function useNative(): boolean {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
}

export async function loadPersisted(): Promise<PersistedState> {
  let raw: PersistedState;
  if (useNative()) {
    const native = await resolveNativeBackend();
    if (native) {
      raw = await native.readRaw();
      return healLoadedState(raw);
    }
  }
  raw = await idb.readRaw();
  return healLoadedState(raw);
}

export async function savePersisted(state: PersistedState): Promise<void> {
  if (useNative()) {
    const native = await resolveNativeBackend();
    if (native) return native.savePersisted(state);
  }
  return idb.savePersisted(state);
}

// Live storage health check for on-screen diagnostics (Settings → Storage
// diagnostics). Runs an actual write+read round-trip against the active
// backend and returns the exact error text when it fails.
export async function runStorageProbe(): Promise<{ backend: string; ok: boolean; detail: string } | null> {
  if (useNative()) {
    const native = await resolveNativeBackend();
    if (native && native.probeStorage) {
      const r = await native.probeStorage();
      return { backend: 'native files (Directory.Data)', ...r };
    }
  }
  return null; // browser/IDB backend has its own quota/error reporting
}
