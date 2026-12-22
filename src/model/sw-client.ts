// Page-side client for the freeder service worker:
// bulk image caching with verification, cache stats, and the update flow.
// LESSON (thai-rpg #12): never trust a prefetch log — every claim of "cached"
// is backed by a Cache API membership check here.
//
// Capacitor migration: in the native build there is NO service worker and NO
// Cache API tier. Every public image function below delegates to the
// app-private file cache (native-image-cache.ts) instead — same names, same
// call sites, same quota discipline.

import { Capacitor } from '@capacitor/core';

function isNative(): boolean {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
}

// Lazy import so the browser bundle never loads the file-cache code.
let nativeMod: typeof import('./native-image-cache.js') | null = null;
async function nativeImages(): Promise<typeof import('./native-image-cache.js')> {
  if (!nativeMod) nativeMod = await import('./native-image-cache.js');
  return nativeMod;
}

let messageId = 0;

export function waitForSWController(timeoutMs = 15000): Promise<boolean> {
  if (isNative()) return Promise.resolve(false); // no SW in the APK
  return new Promise((resolve) => {
    if (!('serviceWorker' in navigator)) return resolve(false);
    if (navigator.serviceWorker.controller) return resolve(true);
    let done = false;
    const finish = (v: boolean) => { if (!done) { done = true; resolve(v); } };
    navigator.serviceWorker.addEventListener('controllerchange', () => finish(true), { once: true });
    setTimeout(() => finish(false), timeoutMs);
  });
}

async function swReady(): Promise<ServiceWorker | null> {
  if (!('serviceWorker' in navigator)) return null;
  const reg = await navigator.serviceWorker.ready;
  return reg.active;
}

function postAndWait<T>(payload: Record<string, any>, match: (data: any) => T | null, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const id = ++messageId;
    let settled = false;
    // Arm the timeout BEFORE awaiting navigator.serviceWorker.ready — a
    // browser where SW startup never settles must still time out cleanly.
    const timer = setTimeout(() => finish(new Error('SW message timeout')), timeoutMs);
    const finish = (err: Error | null, val?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      navigator.serviceWorker.removeEventListener('message', onMsg);
      if (err) reject(err); else resolve(val as T);
    };
    const onMsg = (event: MessageEvent) => {
      if (!event.data || typeof event.data !== 'object' || event.data.id !== id) return;
      const matched = match({ ...event.data, __id: id });
      if (matched != null) finish(null, matched);
    };
    navigator.serviceWorker.addEventListener('message', onMsg);
    swReady().then((sw) => {
      if (settled) return;
      if (!sw) return finish(new Error('No service worker'));
      try {
        sw.postMessage({ ...payload, id });
      } catch (e) {
        finish(e instanceof Error ? e : new Error(String(e)));
      }
    }, (e) => finish(e instanceof Error ? e : new Error(String(e))));
  });
}

export interface CacheImagesResult {
  cached: string[];
  failed: string[];
  alreadyCached: number;
  // Measured byte sizes per URL the SW has cached (opaque entries charged a
  // flat padded cost) — the app's quota accounting (estimate() does not
  // reliably reflect CacheStorage deletes).
  sizes: Record<string, number>;
}

function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const t = setTimeout(() => resolve(fallback), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, () => { clearTimeout(t); resolve(fallback); });
  });
}

export async function cacheImagesViaSW(urls: string[], proxyTemplate = '', timeoutMs = 60000): Promise<CacheImagesResult> {
  if (urls.length === 0) return { cached: [], failed: [], alreadyCached: 0, sizes: {} };
  const unique = [...new Set(urls)];
  const fallback = { cached: [], failed: unique, alreadyCached: 0, sizes: {} };
  if (isNative()) {
    // Wrap native too: a bridge stall must never hold prefetchImages past the
    // per-batch timeout. Also pass an internal budget so the native worker
    // pool stops dequeuing new URLs before the outer race fires.
    return withTimeout(
      (async () => {
        const { sizes, cached, failed } = await (await nativeImages()).cacheImagesNative(unique, proxyTemplate, Math.max(5000, timeoutMs - 4000));
        return { cached, failed, alreadyCached: 0, sizes };
      })(),
      timeoutMs,
      fallback,
    );
  }
  try {
    const results = await postAndWait(
      { type: 'CACHE_URLS', urls: unique, proxyTemplate, budgetMs: Math.max(3000, timeoutMs - 8000) },
      (data) => (data && data.type === 'CACHE_URLS_DONE' && data.id === data.__id ? data.results : null),
      timeoutMs,
    );
    return { sizes: {}, ...results };
  } catch {
    return fallback;
  }
}

// App-driven housekeeping (2026-12-04 quota fix): delete every cached entry
// that is neither in keep nor an app-shell asset (leaked preview thumbnails,
// stale feed responses, pre-fix opaque junk). Returns the deleted count.
export async function pruneImagesViaSW(keep: string[], timeoutMs = 60000): Promise<number> {
  if (isNative()) {
    return withTimeout(
      (async () => (await nativeImages()).pruneImagesNative([...new Set(keep)]))(),
      Math.min(timeoutMs, 45000),
      0,
    );
  }
  try {
    const deleted = await postAndWait(
      { type: 'PRUNE_IMAGES', keep: [...new Set(keep)] },
      (data) => (data && data.type === 'PRUNE_IMAGES_DONE' && data.id === data.__id ? data.deleted : null),
      timeoutMs,
    );
    return deleted || 0;
  } catch {
    return 0;
  }
}

// Decode-verify cached images in the SW (2026-12-08 corruption self-heal):
// returns which of the given URLs hold DECODABLE images plus refreshed byte
// sizes. Absent URLs are neither verified nor undecodable — membership is the
// app's separate concern.
export async function verifyImagesInSW(urls: string[], timeoutMs = 60000): Promise<{ verified: string[]; undecodable: string[]; sizes: Record<string, number> }> {
  if (urls.length === 0) return { verified: [], undecodable: [], sizes: {} };
  if (isNative()) {
    return withTimeout(
      (async () => {
        const { verified, bad, sizes } = await (await nativeImages()).verifyImagesNative([...new Set(urls)]);
        return { verified, undecodable: bad, sizes: sizes || {} };
      })(),
      timeoutMs,
      { verified: [], undecodable: [], sizes: {} },
    );
  }
  try {
    const result = await postAndWait(
      { type: 'VERIFY_IMAGES', urls: [...new Set(urls)], budgetMs: Math.max(3000, timeoutMs - 8000) },
      (data) => (data && data.type === 'VERIFY_IMAGES_DONE' && data.id === data.__id ? data.result : null),
      timeoutMs,
    );
    return { verified: [], undecodable: [], sizes: {}, ...result };
  } catch {
    return { verified: [], undecodable: [], sizes: {} };
  }
}

// Exact-URL deletion across all freeder caches (oldest-first quota eviction).
export async function deleteImagesViaSW(urls: string[], timeoutMs = 30000): Promise<number> {
  if (urls.length === 0) return 0;
  if (isNative()) {
    return withTimeout(
      (async () => (await nativeImages()).deleteImagesNative([...new Set(urls)]))(),
      timeoutMs,
      0,
    );
  }
  try {
    const deleted = await postAndWait(
      { type: 'DELETE_URLS', urls: [...new Set(urls)] },
      (data) => (data && data.type === 'DELETE_URLS_DONE' && data.id === data.__id ? data.deleted : null),
      timeoutMs,
    );
    return deleted || 0;
  } catch {
    return 0;
  }
}

// Cache API membership check across ALL freeder caches (thai-rpg lesson:
// a resolved fetch is NOT evidence of caching — check the cache).
export async function findImagesInCache(urls: string[]): Promise<{ present: Set<string>; missing: string[] }> {
  const fallback = { present: new Set<string>(), missing: urls };
  if (isNative()) {
    return withTimeout(
      (async () => {
        const { present, missing } = await (await nativeImages()).findImagesNative(urls);
        return { present: new Set<string>(present), missing };
      })(),
      30000,
      fallback,
    );
  }
  return withTimeout((async () => {
    const present = new Set<string>();
    const names = (await caches.keys()).filter((n) => n.startsWith('freeder'));
    for (const name of names) {
      const cache = await caches.open(name);
      for (const url of urls) {
        if (present.has(url)) continue;
        // EXACT match only — ignoreSearch fallback is for SERVING, not for
        // verification (proxied URLs share one path; ignoring the query would
        // "verify" the wrong image).
        const hit = await cache.match(url, { ignoreVary: true });
        if (hit) present.add(url);
      }
    }
    return { present, missing: urls.filter((u) => !present.has(u)) };
  })(), 30000, fallback);
}

export async function countCachedImages(): Promise<number> {
  if (isNative()) return withTimeout((async () => (await nativeImages()).countImagesNative())(), 20000, 0);
  try {
    const names = (await caches.keys()).filter((n) => n.startsWith('freeder') && !n.includes('content'));
    let count = 0;
    for (const name of names) {
      const cache = await caches.open(name);
      const keys = await cache.keys();
      count += keys.filter((r) => /\.(png|jpe?g|gif|webp|avif|svg)(\?|$)/i.test(new URL(r.url).pathname)).length;
    }
    return count;
  } catch {
    return 0;
  }
}

// The settings-drawer update button flow (thai-rpg lesson: cancel the
// "no update" timeout as soon as updatefound fires; skipWaiting in the SW's
// install handler makes activation immediate; reload + toast flags survive).
export async function checkForSWUpdates(): Promise<void> {
  // Native: updates ship as APKs via Obtainium — a WebView page reload would
  // accomplish nothing. No-op (the view hides the update button).
  if (isNative()) return;
  try {
    localStorage.setItem('freeder-checking-updates', 'true');
    const reg = await navigator.serviceWorker.ready;
    const hadUpdate = await new Promise<boolean>((resolve) => {
      let resolved = false;
      let timeoutId: ReturnType<typeof setTimeout>;
      const doResolve = (v: boolean) => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timeoutId);
        resolve(v);
      };
      const onUpdateFound = () => {
        const worker = reg.installing;
        if (!worker) { doResolve(false); return; }
        const onState = () => { if (worker.state === 'activated') doResolve(true); };
        worker.addEventListener('statechange', onState);
        onState();
        // If the SW was waiting (older tab), kick it — install() skips waiting,
        // so a waiting worker means it is ready to activate.
        if (reg.waiting) reg.waiting.postMessage('SKIP_WAITING');
      };
      reg.addEventListener('updatefound', onUpdateFound);
      if (reg.waiting) { doResolve(true); return; }
      timeoutId = setTimeout(() => doResolve(false), 10000);
      reg.update();
    });
    localStorage.setItem('freeder-update-result', hadUpdate ? 'updated' : 'no-update');
  } catch {
    localStorage.setItem('freeder-update-result', 'error');
  }
  window.location.reload();
}

export function getUpdateToast(version: string): string | null {
  try {
    if (!localStorage.getItem('freeder-checking-updates')) return null;
    localStorage.removeItem('freeder-checking-updates');
    const result = localStorage.getItem('freeder-update-result') || 'unknown';
    localStorage.removeItem('freeder-update-result');
    if (result === 'updated') return `Updated to ${version}`;
    if (result === 'no-update') return `No new version available (using ${version})`;
    return `Update check failed (using ${version})`;
  } catch {
    return null;
  }
}
