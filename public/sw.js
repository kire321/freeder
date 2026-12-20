// Service Worker for freeder — offline article + image reading.
//
// LESSONS APPLIED (from kire321/thai-rpg, learned through trial and error):
// 1. BUMP CACHE_NAME ON EVERY DEPLOY. A static cache name means users never get
//    new JS. The version lives in localStorage too so the page can detect a
//    cache mismatch.
// 2. NEVER delete old caches on activate. Old caches serve as the offline
//    fallback until the new cache is populated; hits are migrated in background.
// 3. Strip Vary on write + ignoreVary on read. Vary: Origin makes entries
//    cached via one request kind (img, cache.match, SW Request) invisible to
//    the others — cached images still 503 offline.
// 4. ignoreSearch fallback on SERVING is IMAGE-ONLY (an image cached under
//    any ?v= stamp still renders). NEVER for fetch()/navigation requests:
//    the query string IS the identity of proxied feed/article fetches
//    (?url=...), and an ignoreSearch hit serves the first cached proxy
//    response for every feed — every feed shows the same articles.
//    2026-11-28: this bug made all 49 real feeds sync to jasmi's content.
// 5. Article images are fetched NO-CORS (no crossorigin attr on <img>): most
//    image hosts send no ACAO, so cors-mode fetches fail; opaque responses are
//    Cache-API-cacheable and display fine in <img>.
// 6. CACHE_URLS bulk prefetch: per-URL handling, one retry, progress report.
//    Never trust a prefetch log — the app verifies Cache API membership.
// 7. Navigations are NETWORK-FIRST (fresh app on every visit when online) with
//    cache fallback when offline. Hashed assets and images are cache-first.
//
// BUILD: 2026-12-08-02
const CACHE_NAME = 'freeder-2026-12-20-01';
const VERSION = '2026-12-08-02';
const CONTENT_CACHE_NAME = 'freeder-content-v1';

// Assets cached at install, each INDIVIDUALLY (Promise.allSettled semantics:
// one failure must not block the rest).
const STATIC_ASSETS = [
  './',
  'index.html',
  'app.html',
  'manifest.json',
  'icon-192x192.png',
  'icon-512x512.png',
  'all-caught-up.png',
];

const swStats = {
  startedAt: Date.now(),
  cacheHits: 0,
  cacheMisses: 0,
  networkFetches: 0,
  cacheWrites: 0,
  cacheWriteErrors: 0,
  fetchErrors: 0,
  lastError: null,
};

// Test hook: see FREEDER_TEST_BLOCK_REMOTE in the message handler.
let TEST_BLOCK_REMOTE = false;

self.addEventListener('install', (event) => {
  console.log('[SW] Install, cache:', CACHE_NAME);
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      await Promise.allSettled(STATIC_ASSETS.map(async (url) => {
        try {
          const resp = await fetch(url);
          if (resp.ok || resp.status === 0) await cache.put(url, resp);
        } catch (err) {
          console.warn('[SW] Install skip:', url, err.message);
        }
      }));
    })
  );
});

// Do NOT delete old caches here — they are the offline fallback until the new
// cache is populated, and they hold every previously cached article image.
self.addEventListener('activate', (event) => {
  console.log('[SW] Activate');
  event.waitUntil(self.clients.claim());
});

function stripVaryHeader(response) {
  if (!response || response.type === 'opaque' || response.status === 0) return response;
  if (!response.headers.get('vary')) return response;
  const headers = new Headers(response.headers);
  headers.delete('vary');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function freederCaches(names) {
  return names.filter((n) => n.startsWith('freeder'));
}

// SERVING lookup: current cache first (exact, then — for images only —
// ignoreSearch), then legacy caches. Any cached variant of an image satisfies
// the request; everything else must match the exact URL because the query
// string carries the request's identity (proxied fetches especially).
async function findInAnyCache(request) {
  // Images: ?v= stamp variants all mean the same picture.
  // Fetch()/navigation: the query IS the identity — never ignore it.
  const allowIgnoreSearch = request.destination === 'image';
  const names = freederCaches(await caches.keys()).filter((n) => n !== CONTENT_CACHE_NAME);
  const current = names.find((n) => n === CACHE_NAME);
  if (current) {
    const cache = await caches.open(current);
    const match = await cache.match(request, { ignoreVary: true })
      || (allowIgnoreSearch && await cache.match(request, { ignoreVary: true, ignoreSearch: true }));
    if (match) return { response: match, cacheName: current, isCurrent: true };
  }
  for (const name of names) {
    if (name === CACHE_NAME) continue;
    const cache = await caches.open(name);
    const match = await cache.match(request, { ignoreVary: true })
      || (allowIgnoreSearch && await cache.match(request, { ignoreVary: true, ignoreSearch: true }));
    if (match) return { response: match, cacheName: name, isCurrent: false };
  }
  return null;
}

// DECISION lookup: exact URL only (a ?v= change must re-fetch).
async function findExactInAnyCache(url) {
  const names = freederCaches(await caches.keys()).filter((n) => n !== CONTENT_CACHE_NAME);
  for (const name of names) {
    const cache = await caches.open(name);
    const match = await cache.match(url, { ignoreVary: true });
    if (match) return { response: match, cacheName: name };
  }
  return null;
}

async function migrateToCurrentCache(request, response) {
  try {
    const cache = await caches.open(CACHE_NAME);
    await cache.put(request, stripVaryHeader(response.clone()));
    swStats.cacheWrites++;
  } catch (err) {
    console.error('[SW] Migration failed:', request.url, err.message);
  }
}

async function tryCachePut(request, response) {
  try {
    const cache = await caches.open(CACHE_NAME);
    await cache.put(request, stripVaryHeader(response.clone()));
    swStats.cacheWrites++;
    return true;
  } catch (err) {
    swStats.cacheWriteErrors++;
    swStats.lastError = 'cachePut: ' + err.message;
    return false;
  }
}

function isCacheable(response) {
  return !!response && (response.status === 0 || response.status === 200);
}

function isNavigation(request) {
  return request.mode === 'navigate'
    || (request.method === 'GET' && request.headers.get('accept') || '').includes('text/html');
}

// Same-origin app shell assets ONLY. 2026-12-04 quota incident: the old
// blanket "cache every successful response" policy let list thumbnails,
// article-view images of NON-downloaded articles and 2.6MB proxied feed
// responses pile up invisibly — Chrome pads every OPAQUE CacheStorage entry
// with multiple MB of quota (measured 3.6–10.5MB per 200KB image), so ~95
// leaked opaque entries cost ~700MB and Chrome evicted the origin daily.
// Only these assets may be written outside the explicit CACHE_URLS path.
function isOwnAsset(u) {
  if (u.origin !== self.location.origin) return false;
  const scope = new URL(self.registration.scope).pathname;
  const p = u.pathname;
  return p.includes('/assets/')
    || p === scope || p === scope + 'index.html' || p === scope + 'app.html'
    || /\/(manifest\.json|icon-192x192\.png|icon-512x512\.png|all-caught-up\.png|favicon\.ico)$/.test(p);
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);

  // Navigations: NETWORK-FIRST so an online tablet always picks up a new
  // deploy immediately; cached shell when offline.
  if (isNavigation(request) && url.origin === self.location.origin) {
    event.respondWith((async () => {
      try {
        const resp = await fetch(request);
        swStats.networkFetches++;
        if (isCacheable(resp)) await tryCachePut('./', resp.clone());
        return resp;
      } catch (err) {
        const found = await findInAnyCache(request);
        if (found) { swStats.cacheHits++; return found.response; }
        const cache = await caches.open(CACHE_NAME);
        const idx = await cache.match('./', { ignoreVary: true })
          || await cache.match('index.html', { ignoreVary: true });
        if (idx) { swStats.cacheHits++; return idx; }
        swStats.fetchErrors++;
        return new Response('Offline', { status: 503 });
      }
    })());
    return;
  }

  // Own assets: cache-first across ALL freeder caches, background-migrate
  // legacy hits, then network with on-the-fly caching. (These are CORS/basic
  // responses — no opaque padding.)
  if (isOwnAsset(url)) {
    event.respondWith(
      findInAnyCache(request).then(async (found) => {
        if (found) {
          swStats.cacheHits++;
          if (!found.isCurrent) migrateToCurrentCache(request, found.response).catch(() => {});
          return found.response;
        }
        swStats.cacheMisses++;
        if (TEST_BLOCK_REMOTE && url.origin !== self.location.origin) {
          swStats.fetchErrors++;
          return new Response('Blocked by FREEDER_TEST_BLOCK_REMOTE', { status: 502 });
        }
        swStats.networkFetches++;
        try {
          const networkResponse = await fetch(request);
          if (isCacheable(networkResponse)) await tryCachePut(request, networkResponse.clone());
          return networkResponse;
        } catch (err) {
          swStats.fetchErrors++;
          return new Response('Offline', { status: 503, headers: { 'X-Freeder-Offline': '1' } });
        }
      })
    );
    return;
  }

  // Images: serve from cache (explicit CACHE_URLS prefetch only ever writes
  // here — browsing a list or an undownloaded article must NOT cache
  // anything), then network WITHOUT caching.
  if (request.destination === 'image') {
    event.respondWith((async () => {
      const found = await findInAnyCache(request);
      if (found) {
        swStats.cacheHits++;
        if (!found.isCurrent) migrateToCurrentCache(request, found.response).catch(() => {});
        const r = found.response;
        // A 'cors' response stored by CACHE_URLS cannot be handed verbatim to
        // a no-cors <img> request — rewrap its (readable) body as a basic
        // response with just the content type.
        if (r.type === 'cors') {
          const headers = new Headers();
          const ct = r.headers.get('content-type');
          if (ct) headers.set('content-type', ct);
          return new Response(r.body, { status: 200, headers });
        }
        return r;
      }
      swStats.cacheMisses++;
      if (TEST_BLOCK_REMOTE && url.origin !== self.location.origin) {
        swStats.fetchErrors++;
        return new Response('Blocked by FREEDER_TEST_BLOCK_REMOTE', { status: 502 });
      }
      swStats.networkFetches++;
      try {
        return await fetch(request);
      } catch (err) {
        swStats.fetchErrors++;
        return new Response('Offline', { status: 503, headers: { 'X-Freeder-Offline': '1' } });
      }
    })());
    return;
  }

  // Everything else (feed syncs, article backfills through the proxy):
  // NETWORK ONLY — never serve a cached feed (it would freeze syncs on stale
  // XML) and never cache one (2.6MB × 49 feeds of pure waste).
  event.respondWith((async () => {
    swStats.networkFetches++;
    try {
      return await fetch(request);
    } catch (err) {
      swStats.fetchErrors++;
      return new Response('Offline', { status: 503, headers: { 'X-Freeder-Offline': '1' } });
    }
  })());
});

// Bulk image prefetch. CORS-FIRST (2026-12-04): a 'cors'/'basic' entry costs
// its real bytes in quota, while an OPAQUE entry is padded by Chrome to
// multiple megabytes each (measured 3.6–10.5MB per 200KB image). Order per
// URL: direct CORS (hosts that send ACAO) → the configured proxy as CORS
// (it must send ACAO — feeds already rely on that) → last resort opaque
// no-cors (legacy behavior: display-only image beats no image, at padded
// quota cost). Small worker pool; per-URL retry; exact-version skip.
function viaTemplate(template, url) {
  return template.includes('{url}')
    ? template.replace('{url}', encodeURIComponent(url))
    : template + encodeURIComponent(url);
}

async function fetchImageForCache(url, proxyTemplate) {
  try {
    const r = await fetch(new Request(url, { mode: 'cors', credentials: 'omit' }));
    swStats.networkFetches++;
    if (r.ok) return { response: r, requestKey: url };
  } catch (err) {
    swStats.fetchErrors++;
  }
  if (proxyTemplate) {
    try {
      const r = await fetch(new Request(viaTemplate(proxyTemplate, url), { mode: 'cors', credentials: 'omit' }));
      swStats.networkFetches++;
      if (r.ok) return { response: r, requestKey: url };
    } catch (err) {
      swStats.fetchErrors++;
    }
  }
  try {
    const req = new Request(url, { mode: 'no-cors' });
    const r = await fetch(req);
    swStats.networkFetches++;
    if (r.ok || r.status === 0) return { response: r, requestKey: req };
  } catch (err) {
    swStats.fetchErrors++;
  }
  return null;
}

async function cacheUrls(urls, proxyTemplate, client, id) {
  const unique = [...new Set(urls)];
  const results = { total: unique.length, alreadyCached: 0, cached: [], failed: [], sizes: {} };
  const queue = [...unique];
  // Quota accounting, measured not estimated: navigator.storage.estimate()
  // does not reliably reflect CacheStorage DELETES (observed stuck at the
  // high-water mark in headless Chromium 2026-12-04), so the app budgets on
  // byte counts WE measured. Opaque fallbacks are charged a flat padded cost
  // (Chrome pads each opaque entry by multiple MB — measured 3.6–10.5MB per
  // 200KB image) even though their real bytes are smaller.
  const OPAQUE_PADDED_BYTES = 8 * 1024 * 1024;
  const measureResponse = async (resp) => {
    try {
      if (!resp) return 0;
      if (resp.type === 'opaque') return OPAQUE_PADDED_BYTES;
      const len = Number(resp.headers.get('content-length'));
      if (Number.isFinite(len) && len > 0) return len;
      return (await resp.blob()).size;
    } catch {
      return 0;
    }
  };
  const measureCached = async (url) => {
    for (const name of freederCaches(await caches.keys()).filter((n) => n !== CONTENT_CACHE_NAME)) {
      const cache = await caches.open(name);
      const hit = await cache.match(url, { ignoreVary: true });
      if (hit) return measureResponse(hit);
    }
    return 0;
  };
  const worker = async () => {
    while (queue.length > 0) {
      const url = queue.shift();
      if (url === undefined) break;
      try {
        const existing = await findExactInAnyCache(url);
        if (existing) {
          results.alreadyCached++;
          const size = await measureCached(url);
          if (size > 0) results.sizes[url] = size;
          continue;
        }
        let ok = false;
        let size = 0;
        for (let attempt = 0; attempt < 2 && !ok; attempt++) {
          try {
            const got = await fetchImageForCache(url, proxyTemplate);
            if (got && isCacheable(got.response)) {
              // Measure a CLONE — measuring may consume the body via blob().
              size = await measureResponse(got.response.clone());
              ok = await tryCachePut(got.requestKey, got.response);
            }
          } catch (err) {
            swStats.fetchErrors++;
          }
        }
        if (ok) {
          results.cached.push(url);
          if (size > 0) results.sizes[url] = size;
        } else {
          results.failed.push(url);
        }
      } catch {
        results.failed.push(url);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, unique.length) }, worker));
  console.log('[SW] CACHE_URLS done:', results.cached.length, 'cached,', results.alreadyCached, 'already,', results.failed.length, 'failed');
  if (client) client.postMessage({ type: 'CACHE_URLS_DONE', results, id });
}

// Decode-verify cached images (2026-12-08): Cache API membership says nothing
// about whether the stored bytes are a DECODABLE image. The feed proxy once
// round-tripped upstream bodies through JavaScript text(), which re-encodes
// non-UTF-8 bytes as U+FFFD — every binary image that went through it was
// cached as a 200 with the right content-type and garbage bytes (SMBC:
// no ACAO → always proxied → whole comic unreadable offline). The SW is the
// only context where OPAQUE entry bodies are readable, so the decode check
// happens here; undecodable entries are re-fetched by the app's repair pass.
async function verifyImages(urls, client, id) {
  const result = { verified: [], undecodable: [], sizes: {} };
  const queue = [...new Set(urls)];
  const OPAQUE_PADDED_BYTES = 8 * 1024 * 1024;
  const worker = async () => {
    while (queue.length > 0) {
      const url = queue.shift();
      if (url === undefined) break;
      try {
        const found = await findExactInAnyCache(url);
        if (!found) continue; // absent — the app's membership check handles those
        const resp = found.response;
        const ct = (resp.headers.get('content-type') || '').toLowerCase();
        if (ct.includes('svg') || /\.svg([?#]|$)/i.test(url)) {
          // Text formats survived the text() round-trip losslessly, and
          // createImageBitmap can't parse SVG anyway — trust them.
          result.verified.push(url);
          continue;
        }
        const buf = await resp.arrayBuffer();
        try {
          await createImageBitmap(new Blob([buf], { type: ct.startsWith('image/') ? ct : '' }));
          result.verified.push(url);
        } catch {
          result.undecodable.push(url);
        }
        result.sizes[url] = resp.type === 'opaque' ? OPAQUE_PADDED_BYTES : buf.byteLength;
      } catch (err) {
        // Body unreadable — treat as undecodable so the app re-fetches.
        result.undecodable.push(url);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, queue.length || 1) }, worker));
  if (client) client.postMessage({ type: 'VERIFY_IMAGES_DONE', result, id });
}

self.addEventListener('message', (event) => {
  const data = event.data;
  if (data === 'SKIP_WAITING') { self.skipWaiting(); return; }
  // Test hook (set only by the e2e tests): fail every cross-origin fetch
  // instantly. Makes replay hermetic — direct and public-fallback proxy routes
  // burn real wall-time on hosts the test sandbox cannot reach. Same-origin
  // fetches (the local feed/img proxy) are unaffected.
  if (data === 'FREEDER_TEST_BLOCK_REMOTE') { TEST_BLOCK_REMOTE = true; return; }
  if (data === 'GET_SW_VERSION') {
    event.source?.postMessage({ type: 'SW_VERSION', version: VERSION, cacheName: CACHE_NAME });
    return;
  }
  if (data === 'GET_SW_STATS') {
    event.source?.postMessage({ type: 'SW_STATS', stats: swStats });
    return;
  }
  if (data && data.type === 'CACHE_URLS' && Array.isArray(data.urls)) {
    event.waitUntil(cacheUrls(data.urls, data.proxyTemplate || '', event.source, data.id));
    return;
  }
  if (data && data.type === 'VERIFY_IMAGES' && Array.isArray(data.urls)) {
    event.waitUntil(verifyImages(data.urls, event.source, data.id));
    return;
  }
  // App-driven housekeeping (2026-12-04 quota fix): delete every cached entry
  // that is neither in the keep-list nor an app-shell asset — leaked preview
  // thumbnails, stale feed responses, pre-fix opaque junk — across ALL
  // freeder cache generations. Kept entries stay where they are (opaque
  // legacy bodies are unreadable, so the app re-fetches proper CORS copies on
  // the next sync rather than migrating them).
  if (data && data.type === 'PRUNE_IMAGES' && Array.isArray(data.keep)) {
    event.waitUntil((async () => {
      const keep = new Set(data.keep);
      let deleted = 0;
      for (const name of freederCaches(await caches.keys())) {
        const cache = await caches.open(name);
        for (const req of await cache.keys()) {
          if (keep.has(req.url)) continue;
          const u = new URL(req.url);
          if (u.origin === self.location.origin && isOwnAsset(u)) continue;
          await cache.delete(req);
          deleted++;
        }
      }
      event.source?.postMessage({ type: 'PRUNE_IMAGES_DONE', deleted, id: data.id });
    })());
    return;
  }
  // Exact-URL deletion across all freeder caches (quota eviction of
  // oldest-first image sets by the app).
  if (data && data.type === 'DELETE_URLS' && Array.isArray(data.urls)) {
    event.waitUntil((async () => {
      let deleted = 0;
      for (const name of freederCaches(await caches.keys())) {
        const cache = await caches.open(name);
        for (const u of data.urls) {
          if (await cache.delete(u)) deleted++;
        }
      }
      event.source?.postMessage({ type: 'DELETE_URLS_DONE', deleted, id: data.id });
    })());
    return;
  }
  if (data === 'GET_SW_CACHE_LIST') {
    caches.keys().then(async (names) => {
      const result = {};
      for (const name of freederCaches(names)) {
        const cache = await caches.open(name);
        result[name] = (await cache.keys()).map((r) => r.url);
      }
      event.source?.postMessage({ type: 'SW_CACHE_LIST', caches: result });
    });
    return;
  }
  if (data === 'PURGE_OLD_CACHES') {
    caches.keys().then((names) => Promise.all(
      freederCaches(names)
        .filter((n) => n !== CACHE_NAME && n !== CONTENT_CACHE_NAME)
        .map((n) => caches.delete(n))
    )).then(() => event.source?.postMessage({ type: 'PURGE_DONE' }));
    return;
  }
});
