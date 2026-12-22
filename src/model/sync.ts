// Sync engine: fetches feeds, parses, backfills article content, prefetches
// images THROUGH the service worker, then verifies cache membership and
// repairs gaps (thai-rpg lesson #2: without this loop, one transient failure
// leaves a permanently broken image).

import {
  Handlers, parseFeed, extractArticleHTML,
  MAX_IMAGES_PER_ARTICLE, DOWNLOAD_TTL_MS, isHttpFailureMessage,
  clearFeedInlineContent, peekFeedInlineContent, consumeFeedInlineContent,
} from '../controller/controller.js';
import { collectPrimaryFirstImageUrls } from '../shared/article-extract.js';
import { cacheImagesViaSW, deleteImagesViaSW, findImagesInCache, pruneImagesViaSW, verifyImagesInSW, waitForSWController } from './sw-client';

export interface SyncHost {
  getState(): any;
  apply(updates: Record<string, any>): void;
  setImageStats(stats: { total: number; cached: number; failed: string[] }): void;
  env: any;
}

let syncing = false;
// Requests that arrived while a sync was running. full=true means a whole
// sync was requested (no id filter); otherwise the specific feed ids.
let resyncQueue: { full: boolean; ids: string[] } | null = null;
let resyncDepth = 0;

function mergeQueue(existing: { full: boolean; ids: string[] } | null, ids?: string[]): { full: boolean; ids: string[] } {
  if (!existing) return { full: !ids, ids: ids ? [...ids] : [] };
  if (!ids) return { full: true, ids: existing.ids };
  return { full: existing.full, ids: [...new Set([...existing.ids, ...ids])] };
}

export function isSyncing(): boolean {
  return syncing;
}

// Per-attempt ceiling: a hung proxy must not stall the whole sync. Chrome 103+
// supports AbortSignal.timeout; freeder targets modern WebView on the Tab A7.
const ATTEMPT_TIMEOUT_MS = 15000;

function viaTemplate(template: string, url: string): string {
  return template.includes('{url}')
    ? template.replace('{url}', encodeURIComponent(url))
    : template + encodeURIComponent(url);
}

async function attemptText(url: string): Promise<string> {
  const r = await fetch(url, {
    credentials: 'omit',
    redirect: 'follow',
    signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
  });
  // 2026-12-11: the service worker cannot reject past respondWith, so it
  // reports a dead network as a SYNTHESIZED 503 + X-Freeder-Offline header
  // (see sw.js "Everything else" fetch handler). That is a network fault,
  // not a server answer — rethrow it as a rejection so fetchTextViaProxyChain
  // marks it .networkFault and the sync engine can tell "device offline"
  // (Wi-Fi associated, no uplink — navigator.onLine lies) from "the proxy or
  // upstream answered with an error". Without this, a dead network produced
  // "HTTP 503" and every feed got a permanent-looking error notice.
  if (r.status === 503 && r.headers.get('X-Freeder-Offline') === '1') {
    throw new Error('Network is unreachable (offline)');
  }
  if (r.ok) return await r.text();
  throw new Error(`HTTP ${r.status}`);
}

// ONE strategy only (user decision, 2026-11-29): when a proxy is configured,
// every feed/article fetch goes through it — no direct attempt first, no
// built-in public fallbacks. A failed fetch errors immediately with a clear
// message instead of burning 4 × 15s across routes that mostly fail the same
// way; the user picks a working proxy in Settings. With no proxy configured,
// direct is the only option anyway.
export async function fetchTextViaProxyChain(url: string, proxyUrl: string): Promise<string> {
  // 2026-12-11: mark every thrown error with .networkFault so the sync
  // engine can tell a dead network (no HTTP response — the device is
  // offline even if navigator.onLine disagrees) from a live network whose
  // proxy/upstream answered with an error. The MESSAGE stays unchanged —
  // it is user-visible in the per-feed error notices.
  const wrap = (prefix: string, hint: string, e: any): Error => {
    const inner = String(e?.message || e);
    const err: any = new Error(`${prefix} (${inner}). ${hint}`);
    err.networkFault = !isHttpFailureMessage(inner);
    return err;
  };
  if (proxyUrl) {
    try {
      return await attemptText(viaTemplate(proxyUrl, url));
    } catch (e: any) {
      throw wrap('Proxy fetch failed', 'Your proxy may be down or blocked — try another proxy in Settings.', e);
    }
  }
  try {
    return await attemptText(url);
  } catch (e: any) {
    throw wrap('Direct fetch failed', 'The feed may block direct browser access — set a feed proxy in Settings.', e);
  }
}

const POOL = 4;

// Storage-pressure guard (user request, 2026-11-28): never ingest more than
// 100 NEW articles in one sync run. A first OPML import of dozens of feeds
// would otherwise pull ~25 articles/feed — thousands of images — in a single
// burst, the exact load that gets a low-end device evicted under Chrome
// storage pressure. Articles beyond the limit arrive on later syncs; already
// stored articles are never dropped or re-counted against the budget.
const MAX_NEW_ARTICLES_PER_SYNC = 100;
let newArticlesThisSync = 0;

// Image-cache quota budget (2026-12-04 incident): Chrome pads every OPAQUE
// CacheStorage entry with multiple MB of quota (measured 3.6–10.5MB per 200KB
// image), so the pre-fix leak put a 7-unread-article device at ~700MB and
// Chrome evicted the whole origin daily. Post-fix entries are CORS-first and
// cost real bytes, but a week of downloads could still outgrow the device —
// so prefetch is newest-first and stops at this budget, and over-budget
// devices evict their OLDEST downloaded article sets until under it.
// The user-facing target is <100MB total origin usage; 80MB of images leaves
// headroom for articles/feed metadata in IndexedDB.
export const IMAGE_CACHE_BUDGET_BYTES = 80 * 1024 * 1024;
// Overall wall-clock cap for one prefetch pass (2026-12-22): every individual
// cache/verify call is timeout-bounded, but a slow network could still stack
// several bounded passes into many minutes of "Caching images" banner. After
// the deadline the pass stops; the next sync resumes cheaply (cached URLs are
// skipped).
export const PREFETCH_DEADLINE_MS = 90000;

// Test hook: absolute-usage override (bytes) for deterministic cutoff/eviction
// tests — same semantics as the budget, set via localStorage.
async function imageBudgetBytes(): Promise<number> {
  const raw = (globalThis as any).localStorage?.getItem?.('freeder-test-img-budget');
  const testBudget = raw == null || raw === '' ? 0 : Number(raw);
  // Any non-zero value wins, including negatives ("evict everything").
  return Number.isFinite(testBudget) && testBudget !== 0 ? testBudget : IMAGE_CACHE_BUDGET_BYTES;
}

// The image URLs an article deserves cached — derived from CURRENT html only
// (art.imageUrls may hold stale pre-rewrite URLs), same derivation the
// prefetch uses, so keep-sets and prefetched sets always agree. Primary
// `src` URLs come first so the per-article cap can never starve a later
// image's default URL in favor of an earlier image's srcset variants
// (2026-12-21 bug #1: some images downloaded, others random/missing).
export function computeArticleImageUrls(art: any, env: any): string[] {
  const html = art.contentHTML || art.summaryHTML || '';
  return collectPrimaryFirstImageUrls(html, art.link || '', env.DOMParser).slice(0, MAX_IMAGES_PER_ARTICLE);
}

function applyTestImgPrefix(u: string, prefix: string): string {
  if (!prefix || u.startsWith(prefix)) return u;
  return prefix + encodeURIComponent(u);
}

// Every image URL that deserves caching right now: all download-intended
// articles. Used for the boot-time prune and offline intent-removal prune so
// non-downloaded articles NEVER keep cached images (2026-12-21 bug #3).
// Applies the e2e img-prefix hook so the keep-set matches the URLs actually
// written into CacheStorage in hermetic replay tests.
export function computeKeepUrls(state: any, env: any): string[] {
  const testPrefix = (globalThis as any).localStorage?.getItem?.('freeder-test-img-prefix') || '';
  const urls = new Set<string>();
  for (const art of state.articles || []) {
    if (art.dlState !== 'offline') continue;
    for (const u of computeArticleImageUrls(art, env)) urls.add(applyTestImgPrefix(u, testPrefix));
  }
  return [...urls];
}

async function runPool<T>(items: T[], worker: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  const workers = Array.from({ length: Math.min(POOL, queue.length) }, async () => {
    while (queue.length > 0) {
      const item = queue.shift();
      if (item !== undefined) await worker(item);
    }
  });
  await Promise.all(workers);
}

export async function syncAll(host: SyncHost, onlyFeedIds?: string[], opts?: { notify?: boolean }): Promise<void> {
  // 2026-12-07: NEVER start a sync while offline. Every feed would fail and
  // pile error notices in front of the article list (user: offline with one
  // unread article, boot/visibility auto-sync failed all feeds, had to scroll
  // past the notices). Pending feeds sync when the 'online' event fires
  // (Store.maybeAutoSync). The proxy-replay offline suites are unaffected:
  // they keep navigator.onLine true and kill the proxy instead.
  //
  // 2026-12-11 layer 2 (the Samsung Internet regression): navigator.onLine
  // alone is NOT a trustworthy offline detector. A device whose Wi-Fi is
  // associated but has no working uplink reports onLine === true (on Android
  // browsers generally — the user reproduced it on Samsung Internet, and the
  // v3.15 tests never caught it because they faked onLine via localStorage
  // instead of emulating a lying browser). So a run where EVERY attempted
  // feed fails with a browser-level network fault (no HTTP response — see
  // fetchTextViaProxyChain's .networkFault marking) is treated as
  // network-down: pre-run feed statuses are restored (no error notices),
  // the run is otherwise silent, and one silent retry is scheduled in case
  // connectivity returns while the app stays open (the 'online' event never
  // fires in the lying scenario).
  if (!host.env.isOnline || !host.env.isOnline()) return;
  if (syncing) {
    // Queue instead of dropping: feeds added mid-sync must still be fetched
    resyncQueue = mergeQueue(resyncQueue, onlyFeedIds);
    return;
  }
  syncing = true;
  resyncDepth++;
  if (resyncDepth > 4) {
    // Deterministic failure loop guard: give up this burst, leave feeds pending
    syncing = false;
    resyncDepth = 0;
    resyncQueue = null;
    newArticlesThisSync = 0;
    return;
  }
  // Pre-run snapshot for the network-down restore: per-feed status, error
  // and lastSync exactly as the run found them.
  const preRunFeeds = host.getState().feeds.map((f: any) => ({
    id: f.id, status: f.status, error: f.error ?? null, lastSync: f.lastSync ?? null,
  }));
  let networkDown = false;
  const { env } = host;
  try {
    const state = host.getState();
    host.apply(Handlers.onSyncStart(state, env));
    // Fresh sync run: the transient feed-inline stash is re-filled by the
    // merges below; drop whatever the previous run left so removed feeds'
    // articles cannot linger.
    clearFeedInlineContent();

    const feeds = host.getState().feeds.filter((f: any) => !onlyFeedIds || onlyFeedIds.includes(f.id));
    const total = Math.max(1, feeds.length);
    let errors = 0;
    let netFails = 0;   // failures with NO HTTP response — the network itself is at fault
    let respFails = 0;  // failures where a server answered — network works, proxy/upstream/feed at fault
    let done = 0;

    // Phase 1: fetch + parse every feed; apply feed metadata only
    // (maxNewItems: 0 defers all article merging) so the recency selection
    // below sees every feed before deciding what the budget buys.
    const storedIds = new Set(host.getState().articles.map((a: any) => a.id));
    const parsedFeeds: { feed: any; parsed: any }[] = [];
    for (const feed of feeds) {
      host.apply(Handlers.onSyncProgress(host.getState(), env, { done, total, label: `Fetching ${feed.title}…` }));
      try {
        const xml = await fetchTextViaProxyChain(feed.url, host.getState().proxyUrl || '');
        const parsed = parseFeed(xml, feed.url, env.DOMParser);
        parsedFeeds.push({ feed, parsed });
        host.apply(Handlers.onFeedSynced(host.getState(), env, feed.id, { ok: true, feed: parsed, maxNewItems: 0 }));
      } catch (e: any) {
        errors++;
        // Only EXPLICITLY MARKED browser-level faults count toward
        // network-down: parse errors and unknown failures default to
        // respFails (conservative — they may be real feed problems that
        // deserve their error notice).
        if (e && e.networkFault === true) netFails++; else respFails++;
        host.apply(Handlers.onFeedSynced(host.getState(), env, feed.id, { ok: false, error: String(e?.message || e) }));
      }
      done++;
      host.apply(Handlers.onSyncProgress(host.getState(), env, { done, total }));
    }

    // Network-down run: every attempted feed failed with a browser-level
    // fault and not one got an HTTP response. Syncing further (article
    // backfill, image prefetch) would only burn 15s timeouts per item, and
    // leaving the 'error' stamps would pile notices in the article list —
    // undo the stamps and end the run silently.
    networkDown = errors > 0 && errors === feeds.length && netFails > 0 && respFails === 0;
    if (networkDown) {
      host.apply(Handlers.onNetworkDownRun(host.getState(), env, preRunFeeds));
      host.apply(Handlers.onSyncDone(host.getState(), env, { errors: 0, networkDown: true }));
      // A manual tap gets the explanation auto paths deliberately omit.
      if (opts?.notify) {
        host.apply(Handlers.onToast(host.getState(), env,
          "You're offline — sync will resume when you're back online"));
      }
      scheduleNetdownRetry(host);
      return; // finally still runs: clears syncing, resets burst counters
    }

    // Phase 2: spend the new-article budget on the GLOBALLY most recent
    // articles, not the first feeds in list order — feed-order spending
    // starved later feeds (the badge showed 100 while newer posts from feeds
    // late in the OPML never downloaded until much later syncs).
    const budget = Math.max(0, MAX_NEW_ARTICLES_PER_SYNC - newArticlesThisSync);
    const candidates: { feedId: string; item: any }[] = [];
    for (const { feed, parsed } of parsedFeeds) {
      for (const item of parsed.items) {
        if (!storedIds.has(`${feed.id}::${item.id}`)) candidates.push({ feedId: feed.id, item });
      }
    }
    candidates.sort((x, y) => (y.item.publishedAt || 0) - (x.item.publishedAt || 0));
    const selected = candidates.slice(0, budget);
    const selectedByFeed = new Map<string, any[]>();
    for (const c of selected) {
      const list = selectedByFeed.get(c.feedId) || [];
      list.push(c.item);
      selectedByFeed.set(c.feedId, list);
    }
    const capHit = candidates.length > selected.length;
    for (const { feed, parsed } of parsedFeeds) {
      const fresh = selectedByFeed.get(feed.id) || [];
      // Re-merge already-stored items too (they refresh in place), then the
      // selected new ones.
      const mergeItems = [
        ...parsed.items.filter((it: any) => storedIds.has(`${feed.id}::${it.id}`)),
        ...fresh,
      ];
      if (mergeItems.length > 0) {
        host.apply(Handlers.onFeedSynced(host.getState(), env, feed.id, { ok: true, feed: parsed, mergeItems }));
      }
    }
    newArticlesThisSync += selected.length;

    // Retention/legacy-strip pruning BEFORE image prefetch (2026-12-21):
    // previously onPruneReadArticles ran only inside onSyncDone AFTER
    // prefetch, so week-old downloads got images cached and then moved to
    // 'none', leaving orphans until the next sync. Moving them to 'none'
    // first keeps prefetch + keep-set + prune consistent within one run.
    host.apply(Handlers.onPruneReadArticles(host.getState(), env));
    host.apply(Handlers.onHealDownloadState(host.getState(), env));

    await backfillContent(host, onlyFeedIds);
    await prefetchImages(host);

    host.apply(Handlers.onSyncDone(host.getState(), env, { errors }));
    if (capHit) {
      // The cap hit — override the generic toast so the user knows the rest
      // arrives on later syncs instead of feeds silently losing articles.
      host.apply(Handlers.onToast(host.getState(), env,
        `${MAX_NEW_ARTICLES_PER_SYNC} most recent articles downloaded — sync again for the next batch`));
    }

    // Pick up any feed still pending (added mid-sync, or unreachable earlier)
    const pending = host.getState().feeds.filter((f: any) => f.status === 'pending').map((f: any) => f.id);
    if (pending.length > 0) resyncQueue = mergeQueue(resyncQueue, pending);
  } catch (e) {
    // 2026-12-21 bug #2: previously ANY throw from prefetch/backfill escaped
    // syncAll without calling onSyncDone, leaving state.isSyncing === true and
    // the "Caching images for …" banner stuck on screen FOREVER (module-level
    // `syncing` reset in finally, UI flag never did). Contain + clean up here.
    console.error('[sync] syncAll aborted by unexpected error:', e);
  } finally {
    if (host.getState().isSyncing) {
      host.apply({ isSyncing: false, syncProgress: { done: 0, total: 0, label: '' } });
    }
    syncing = false;
    const next = resyncQueue;
    resyncQueue = null;
    // The offline gate above returns early, so a chained re-run must not be
    // attempted while offline — and the burst counters must reset here rather
    // than leak into the next real sync. A network-down run also ends its
    // burst here: re-running immediately would just fail again (the retry
    // timer or the next user action covers it).
    if (next && !networkDown && (next.ids.length > 0 || next.full) && (!host.env.isOnline || host.env.isOnline())) {
      // Chained run is part of the SAME burst — the new-article budget keeps
      // counting from where it stood (quick successive feed adds must not each
      // get a fresh 100).
      await syncAll(host, next.full ? undefined : next.ids);
    } else {
      // Burst over — the next sync (later, after user action or reconnect)
      // starts a fresh budget.
      resyncDepth = 0;
      newArticlesThisSync = 0;
    }
  }
}

// 2026-12-11: one silent retry after a network-down run. In the lying-
// navigator.onLine scenario no 'online' event EVER fires when connectivity
// returns (onLine stayed true throughout), so without this timer the app
// could sit for up to an hour before noticing the network is back. One timer
// at a time; the timer fires into syncAll's own gates, and a dead-again
// network just reschedules (silently — network-down runs never stamp
// errors). Delay is a test hook (localStorage, ms) so the e2e suite can
// observe the retry without waiting two minutes.
const NETDOWN_RETRY_MS = 120000;
let netdownRetryTimer: any = null;

function scheduleNetdownRetry(host: SyncHost): void {
  // (Re)arm: each successive dead run pushes the retry out by the delay
  // again — during a long outage, retries keep pace with the LAST detected
  // dead run instead of stacking timers.
  let delay = NETDOWN_RETRY_MS;
  const raw = (globalThis as any).localStorage?.getItem?.('freeder-test-netdown-retry-ms');
  const n = Number(raw);
  if (raw != null && Number.isFinite(n) && n >= 0) delay = n;
  if (netdownRetryTimer) clearTimeout(netdownRetryTimer);
  netdownRetryTimer = setTimeout(() => {
    netdownRetryTimer = null;
    if (syncing) return; // a sync started meanwhile covers it
    try {
      if (!host.env.isOnline || host.env.isOnline()) syncAll(host);
    } catch {
      // Never let a background retry crash the app.
    }
  }, delay);
}

// Work JUST the download queue (2026-12-09 user report): changing one
// article's download status used to trigger syncAll — a FULL re-sync of every
// feed — so organizing articles meant the app sync'd constantly and slowly.
// This runs only the end-of-sync passes (backfill + image prefetch/verify/
// prune): no feed fetches, no merges, no baseline flips. Guarded like
// syncAll: re-entrant calls queue exactly one re-run so a burst of intent
// changes still converges.
let processingQueue = false;
let queueAgain = false;

export async function processDownloadQueue(host: SyncHost): Promise<void> {
  if (!host.env.isOnline || !host.env.isOnline()) return;
  if (processingQueue) {
    queueAgain = true;
    return;
  }
  processingQueue = true;
  try {
    await backfillContent(host);
    await prefetchImages(host);
  } catch (e) {
    console.error('[sync] processDownloadQueue error:', e);
  } finally {
    processingQueue = false;
    if (queueAgain) {
      queueAgain = false;
      await processDownloadQueue(host);
    }
  }
}

// Work the download queue: fetch full article HTML for every article the
// user has scheduled (dlState 'pending', issue #4 — AntennaPod-style).
// There is deliberately NO per-feed or per-run cap here: the queue is
// intent-gated, so its size is exactly what the user asked for. 'failed'
// is sticky — a failed article only re-enters the queue when the user
// re-intends it from the long-press menu.
async function backfillContent(host: SyncHost, onlyFeedIds?: string[]): Promise<void> {
  const { env } = host;
  const state = host.getState();
  const candidates: any[] = [];
  for (const feed of state.feeds) {
    if (onlyFeedIds && !onlyFeedIds.includes(feed.id)) continue;
    const arts = state.articles
      .filter((a: any) => a.feedId === feed.id && a.dlState === 'pending')
      .sort((a: any, b: any) => (b.publishedAt || 0) - (a.publishedAt || 0));
    for (const art of arts) {
      if (!art.link) {
        // Nothing to fetch — the download can never succeed.
        host.apply(Handlers.onDownloadStart(host.getState(), env, art.id));
        host.apply(Handlers.onArticleContent(host.getState(), env, art.id, { status: 'failed' }));
        continue;
      }
      // Past the one-week retention window — never download it at all.
      // An explicit user request (intentAt) overrides the gate; otherwise
      // transition to 'none' WITHOUT stripping content: the article may
      // hold feed-provided content that 'Remove download' would erase.
      if (art.publishedAt && !art.intentAt && env.now() - art.publishedAt > DOWNLOAD_TTL_MS) {
        host.apply(Handlers.onRetentionRefuse(host.getState(), env, art.id));
        continue;
      }
      candidates.push(art);
    }
  }
  candidates.sort((a: any, b: any) => (b.publishedAt || 0) - (a.publishedAt || 0));
  let done = 0;
  let backfillSucceeded = 0;
  let backfillNetFaults = 0;
  let backfillOtherFails = 0;
  const backfillFailedIds: string[] = [];
  await runPool(candidates, async (art) => {
    host.apply(Handlers.onSyncProgress(host.getState(), env, { label: `Fetching article ${Math.min(done + 1, candidates.length)}/${candidates.length}: ${art.title.slice(0, 40)}…` }));
    host.apply(Handlers.onDownloadStart(host.getState(), env, art.id));
    try {
      // Feed-provided inline content (full-text feeds): an explicit download
      // is satisfied from the feed copy the article arrived with — no page
      // fetch. The stash is transient; after a restart it is empty and the
      // fetch path below runs instead.
      const inline = peekFeedInlineContent(art.id);
      if (inline) {
        const inlineText = inline.replace(/<[^>]*>/g, '').trim();
        const inlineUrls = computeArticleImageUrls({ ...art, contentHTML: inline }, env);
        if (inlineText.length >= 100 || inlineUrls.length > 0) {
          consumeFeedInlineContent(art.id);
          backfillSucceeded++;
          host.apply(Handlers.onArticleContent(host.getState(), env, art.id, {
            html: inline,
            imageUrls: inlineUrls.slice(0, MAX_IMAGES_PER_ARTICLE),
            status: 'full',
          }));
          done++;
          return;
        }
      }
      const html = await fetchTextViaProxyChain(art.link, host.getState().proxyUrl || '');
      const extracted = extractArticleHTML(html, art.link, env.DOMParser);
      if (extracted.html.replace(/<[^>]*>/g, '').trim().length < 100 && !extracted.imageUrls.length) {
        throw new Error('Could not find article content on the page');
      }
      backfillSucceeded++;
      host.apply(Handlers.onArticleContent(host.getState(), env, art.id, {
        html: extracted.html,
        imageUrls: extracted.imageUrls.slice(0, MAX_IMAGES_PER_ARTICLE),
        status: 'full',
      }));
    } catch (e: any) {
      // Same network-down logic as syncAll: only browser-level faults count.
      if (e && e.networkFault === true) backfillNetFaults++; else backfillOtherFails++;
      backfillFailedIds.push(art.id);
      host.apply(Handlers.onArticleContent(host.getState(), env, art.id, {
        status: art.contentHTML ? 'full' : 'failed',
      }));
    }
    done++;
  });
  // Network-down backfill: EVERY fetch died at browser level (and none
  // succeeded), so the 'failed' stamps are the network's fault, not the
  // articles' — restore 'pending' so the queue retries when the network
  // actually returns. A single success or any non-network failure proves
  // the network works and the sticky 'failed' states stand.
  if (backfillFailedIds.length > 0 && backfillSucceeded === 0 && backfillOtherFails === 0) {
    host.apply(Handlers.onNetworkDownDownloads(host.getState(), env, backfillFailedIds));
  }
}

// TEST-ONLY (set by the e2e harness via localStorage): rewrite every image URL
// in stored content to the same-origin /img-proxy/. This makes __control__?offline=1
// a faithful airplane mode for images — Playwright cannot intercept SW fetches,
// so external image hosts would stay reachable otherwise.
function rewriteImagesForTest(html: string, urls: string[], prefix: string, DOMParserImpl: any) {
  const doc = new DOMParserImpl().parseFromString(`<div id="freeder-rw">${html || ''}</div>`, 'text/html');
  const root = doc.getElementById('freeder-rw');
  const rw = (u: string) => prefix + encodeURIComponent(u);
  for (const el of root.querySelectorAll('img, source, video, audio')) {
    const src = el.getAttribute('src');
    if (src && !src.startsWith('data:') && src.startsWith('http')) el.setAttribute('src', rw(src));
    const srcset = el.getAttribute('srcset');
    if (srcset) {
      el.setAttribute('srcset', srcset.split(',').map((entry: string) => {
        const parts = entry.trim().split(/\s+/);
        if (parts[0] && parts[0].startsWith('http')) parts[0] = rw(parts[0]);
        return parts.join(' ');
      }).join(', '));
    }
    const poster = el.getAttribute('poster');
    if (poster && poster.startsWith('http')) el.setAttribute('poster', rw(poster));
  }
  return { html: root.innerHTML, imageUrls: urls.map(rw) };
}

// Prefetch images for download-intended articles THROUGH the service worker,
// newest article first, stopping at the quota budget; verify membership and
// repair once; evict oldest sets when still over budget; then prune every
// cached entry that is not in the final keep-set (leaked preview thumbnails,
// stale feed responses, pre-fix opaque junk) and persist the keep-set.
async function prefetchImages(host: SyncHost): Promise<void> {
  try {
    await prefetchImagesInner(host);
  } catch (e) {
    // Never let an unexpected cache/bridge error abort syncAll before
    // onSyncDone (bug #2 stuck banner). Still try to refresh stats.
    console.error('[sync] prefetchImages error (contained):', e);
    try {
      const { keepUrls } = host.getState();
      const { present } = await findImagesInCache(keepUrls || []);
      host.setImageStats({
        total: (keepUrls || []).length,
        cached: present.size,
        failed: (keepUrls || []).filter((u: string) => !present.has(u)),
      });
    } catch { /* best-effort stats */ }
  }
}

async function prefetchImagesInner(host: SyncHost): Promise<void> {
  const { env } = host;
  const state = host.getState();
  const testPrefix = (globalThis as any).localStorage?.getItem?.('freeder-test-img-prefix') || '';
  // Per-article candidate sets, GLOBAL pass deliberately NOT scoped to
  // onlyFeedIds (a trailing per-feed resync would clobber cumulative stats
  // with subset totals — flaky e2e STEP-3 timeouts 2026-11-28). Already-
  // cached URLs are skipped cheaply by findExactInAnyCache in the SW.
  const candidates: { art: any; urls: string[] }[] = [];
  for (const art of state.articles) {
    // Issue #4: only download-intended articles get their images cached.
    // 'none' articles are list metadata only — caching their summary images
    // is exactly the mass-download this state machine exists to prevent.
    if (art.dlState !== 'offline') continue;
    let html = art.contentHTML || art.summaryHTML || '';
    let fromHtml = computeArticleImageUrls(art, env);
    if (testPrefix && html.includes('<img') && !html.includes(testPrefix)) {
      const rw = rewriteImagesForTest(html, fromHtml, testPrefix, env.DOMParser);
      html = rw.html;
      host.apply(Handlers.onArticleContent(host.getState(), env, art.id, {
        html, imageUrls: rw.imageUrls.slice(0, MAX_IMAGES_PER_ARTICLE), status: 'full',
      }));
    }
    const freshArt = host.getState().articles.find((a: any) => a.id === art.id) || art;
    candidates.push({ art: freshArt, urls: computeArticleImageUrls(freshArt, env).map((u) => applyTestImgPrefix(u, testPrefix)) });
  }
  // Newest first: the budget buys the freshest downloads.
  candidates.sort((a, b) => (b.art.publishedAt || 0) - (a.art.publishedAt || 0));

  await waitForSWController();
  const budget = await imageBudgetBytes();
  // Keep-set: every image a download-intended article deserves — whether or
  // not THIS run cached it (the cutoff below may skip caching while over
  // budget; already-cached sets stay keepable until eviction trims them).
  const keep = new Set<string>();
  for (const { urls } of candidates) for (const u of urls) keep.add(u);
  // Quota accounting in MEASURED bytes (state.imageSizes, reported by the SW)
  // — navigator.storage.estimate() does not reliably reflect CacheStorage
  // deletes (observed stuck at the high-water mark), so it cannot drive an
  // eviction loop. Sizes carry over between syncs via persisted meta.
  const sizes: Record<string, number> = { ...(state.imageSizes || {}) };
  const keepBytes = () => {
    let t = 0;
    for (const u of keep) t += sizes[u] || 0;
    return t;
  };
  const attempted: string[] = [];
  const prefetchDeadline = Date.now() + PREFETCH_DEADLINE_MS;
  const remainingMs = () => prefetchDeadline - Date.now();
  for (const { art, urls } of candidates) {
    if (urls.length === 0) continue;
    if (keepBytes() >= budget || remainingMs() < 5000) break;
    host.apply(Handlers.onSyncProgress(host.getState(), env, { label: `Caching images for ${art.title.slice(0, 40)}…` }));
    const res = await cacheImagesViaSW(urls, state.proxyUrl || '', Math.max(5000, Math.min(60000, remainingMs())));
    for (const [u, s] of Object.entries(res.sizes || {})) sizes[u] = s;
    attempted.push(...urls);
  }

  // VERIFY, then REPAIR gaps once (thai-rpg lesson #2/#12) — over the
  // attempted set only; sets the budget skipped must not be re-cached.
  let missing: string[] = [];
  if (attempted.length > 0 && remainingMs() >= 5000) {
    ({ missing } = await findImagesInCache(attempted));
    if (missing.length > 0 && remainingMs() >= 5000) {
      host.apply(Handlers.onSyncProgress(host.getState(), env, { label: `Retrying ${missing.length} images…` }));
      const res = await cacheImagesViaSW(missing, state.proxyUrl || '', Math.max(5000, Math.min(60000, remainingMs())));
      for (const [u, s] of Object.entries(res.sizes || {})) sizes[u] = s;
      ({ missing } = await findImagesInCache(attempted));
    }
  }

  // DECODE-VERIFY every unverified keep entry (2026-12-08 corruption
  // self-heal). Membership above is NOT decodability: the feed proxy once
  // text()-round-tripped binary bodies, leaving 200-but-garbage images in
  // the cache that every check stamped "cached" (the SMBC incident — hosts
  // without ACAO always took the proxy route). Stamps persist, so steady-
  // state syncs only decode NEW URLs; the first sync after this fix decodes
  // the whole keep-set once.
  const verified: Record<string, 1> = { ...(state.verifiedImages || {}) };
  {
    const unverified = [...keep].filter((u) => !verified[u]);
    // Chunked so a large keep-set cannot exceed one message's timeout and
    // silently drop decode stamps for thousands of images.
    for (let i = 0; i < unverified.length && remainingMs() >= 5000; i += 60) {
      const chunk = unverified.slice(i, i + 60);
      host.apply(Handlers.onSyncProgress(host.getState(), env, { label: `Verifying ${unverified.length} cached images…` }));
      const res = await verifyImagesInSW(chunk, Math.max(5000, Math.min(45000, remainingMs())));
      for (const u of res.verified) verified[u] = 1;
      for (const [u, s] of Object.entries(res.sizes || {})) sizes[u] = s;
      const bad = res.undecodable;
      if (bad.length > 0) {
        host.apply(Handlers.onSyncProgress(host.getState(), env, { label: `Re-fetching ${bad.length} corrupted images…` }));
        // Drop the corrupt copies from EVERY cache generation first —
        // cache.put would only overwrite the current one, leaving the stale
        // body in a legacy cache to be found and served again.
        await deleteImagesViaSW(bad, Math.max(2000, Math.min(30000, remainingMs())));
        for (const u of bad) delete sizes[u];
        const rr = await cacheImagesViaSW(bad, state.proxyUrl || '', Math.max(5000, Math.min(60000, remainingMs())));
        for (const [u, s] of Object.entries(rr.sizes || {})) sizes[u] = s;
        const res2 = await verifyImagesInSW(bad, Math.max(5000, Math.min(45000, remainingMs())));
        for (const u of res2.verified) verified[u] = 1;
        for (const [u, s] of Object.entries(res2.sizes || {})) sizes[u] = s;
      }
    }
  }

  // Re-sync keep-set against CURRENT intent (2026-12-21 cache-leak race
  // guard): if the user removed a download while prefetch/verify was in
  // flight, never re-persist or keep-cache that article's URLs at the end.
  {
    const currentDeserved = new Set(computeKeepUrls(host.getState(), env));
    for (const u of [...keep]) {
      if (!currentDeserved.has(u)) {
        keep.delete(u);
        delete sizes[u];
        delete verified[u];
      }
    }
  }

  // Evict OLDEST-first whole-article sets until back under budget. Evicted
  // URLs leave the keep-set: the prune below then removes every other trace.
  if (keepBytes() > budget) {
    for (let i = candidates.length - 1; i >= 0 && keepBytes() > budget; i--) {
      const urls = candidates[i].urls;
      if (urls.length === 0) continue;
      await deleteImagesViaSW(urls);
      for (const u of urls) {
        keep.delete(u);
        delete sizes[u];
        delete verified[u];
      }
    }
  }
  for (const u of Object.keys(sizes)) if (!keep.has(u)) delete sizes[u];
  for (const u of Object.keys(verified)) if (!keep.has(u)) delete verified[u];

  // Keep-set = what deserves caching now. Persist it (the boot-time prune
  // trusts this list) with its measured sizes and decode-verified stamps,
  // and prune everything else from every cache generation.
  const keepUrls = [...keep];
  host.apply({ keepUrls, imageSizes: sizes, verifiedImages: verified });
  const deleted = await pruneImagesViaSW(keepUrls);
  if (deleted > 0) {
    console.log(`[sync] image cache pruned: ${deleted} stale entries removed`);
  }

  // Stats describe the final keep-set, not the transient attempts.
  const { present } = await findImagesInCache(keepUrls);
  host.setImageStats({
    total: keepUrls.length,
    cached: present.size,
    failed: keepUrls.filter((u) => !present.has(u)),
  });
}
