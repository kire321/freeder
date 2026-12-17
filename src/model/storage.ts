// Storage persistence guard for freeder.
//
// Why this exists (2026-11-28 incident): feeds, articles AND cached images
// vanished together a day after first use. Nothing in the app wipes them —
// the browser did. Chrome on Android evicts ALL site data (IndexedDB, Cache
// API, localStorage) for origins that are not marked "persistent" when the
// device runs low on storage, and an origin visited only once is the first
// eviction candidate. navigator.storage.persist() opts out of that cleanup.
// Installed PWAs are granted persistence automatically on Chrome; tabs get
// it via a heuristic once the site holds real data.

export interface StorageStatus {
  supported: boolean;
  // null = not yet determined
  persisted: boolean | null;
  usage: number | null;
  quota: number | null;
}

let status: StorageStatus = { supported: false, persisted: null, usage: null, quota: null };

export function getStorageStatus(): StorageStatus {
  return status;
}

// Ask for persistent storage and snapshot usage. Safe to call repeatedly
// (e.g. after every successful sync); the persist() request is cheap when
// already granted. Never throws — storage APIs can be missing or blocked.
export async function initStorage(): Promise<StorageStatus> {
  try {
    if (!navigator.storage) return status;
    status.supported = true;
    let persisted: boolean;
    try {
      persisted = await navigator.storage.persisted();
    } catch {
      persisted = false;
    }
    if (!persisted) {
      try {
        persisted = await navigator.storage.persist();
      } catch {
        // Denied/blocked — keep whatever persisted() told us.
      }
    }
    status.persisted = persisted;
    try {
      const est = await navigator.storage.estimate();
      status.usage = est.usage ?? null;
      status.quota = est.quota ?? null;
    } catch {
      // estimate is optional; leave nulls
    }
  } catch {
    // no navigator.storage at all (old WebView, node tests) — defaults stand
  }
  return status;
}
