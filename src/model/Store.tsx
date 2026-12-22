// Store — wires the pure controller to React, IndexedDB, the service worker,
// the sync engine, and hash routing. Boilerplate pattern from thai-rpg:
// user action -> Handlers[event] -> state updates -> getProps -> View.

import { Component } from 'react';
import { Capacitor } from '@capacitor/core';
import { getProps, Handlers, makeInitialState } from '../controller/controller.js';
import { View } from '../view/View';
import { loadPersisted, savePersisted, runStorageProbe } from './persistence';
import { initStorage, getStorageStatus } from './storage';
import { syncAll, computeKeepUrls, fetchTextViaProxyChain, isSyncing, processDownloadQueue } from './sync';
import { cacheImagesViaSW, checkForSWUpdates, getUpdateToast, pruneImagesViaSW } from './sw-client';
import { confirmOtaBoot, otaBootCheck, checkForOtaUpdate } from '../ota/client';

declare const __APP_VERSION__: string;
const APP_VERSION = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : 'dev';

const Splash = () => (
  <div className="min-h-dvh flex items-center justify-center bg-[#f7f3ec] dark:bg-[#14100c]">
    <div className="flex flex-col items-center gap-4">
      <img src="./icon-192x192.png" alt="freeder" className="w-20 h-20 rounded-2xl" />
      <p className="text-[#8a7f6f] dark:text-[#9a8f7f] font-serif italic text-lg">freeder</p>
    </div>
  </div>
);

export class Store extends Component<{}, any> {
  env: any;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  // Set when loadPersisted fails: saving this session would overwrite real
  // data with the empty fallback state — never persist until a reload
  // produces a successful load.
  private persistDisabled = false;
  private mqlLandscape: MediaQueryList;
  private removeOnlineListener: (() => void) | null = null;

  constructor(props: {}) {
    super(props);
    this.state = { ...makeInitialState(), isLoading: true, imageStats: null, isLandscape: false };

    const store = this;
    this.env = {
      // Test hook: probes/pinned fixtures set 'freeder-test-now-offset'
      // (ms) in localStorage so time-based gates (download retention) are
      // deterministic regardless of when the recording was made.
      now: () =>
        Date.now() +
        Number((globalThis as any).localStorage?.getItem?.('freeder-test-now-offset') || 0),
      // navigator.onLine lies in some Android WebViews — it can stay false
      // for the whole session despite a working connection (seen on a
      // physical-network emulator: ping fine, sync permanently gated off).
      // The Capacitor Network plugin reads ConnectivityManager directly;
      // keep a cached status fed by its events, falling back to
      // navigator.onLine when the plugin is unavailable (browser build).
      isOnline: (() => {
        // Browser: read live navigator.onLine each call (it updates on
        // online/offline transitions and honors test overrides). Previously
        // web also used a cached closure initialized once at boot that never
        // updated — so env.isOnline() could stay false (or true) forever.
        if (!Capacitor.isNativePlatform()) return () => navigator.onLine;
        let online = navigator.onLine;
        import('@capacitor/network')
          .then(({ Network }) => {
            Network.getStatus().then((s) => { online = s.connected; }).catch(() => {});
            Network.addListener('networkStatusChange', (s) => { online = s.connected; });
          })
          .catch(() => {});
        return () => online;
      })(),
      // Capacitor migration: tells getProps/view the app runs inside the APK.
      isNative: () => {
        try {
          return Capacitor.isNativePlatform();
        } catch {
          return false;
        }
      },
      DOMParser: window.DOMParser,
      fetchFeedText: (url: string) => fetchTextViaProxyChain(url, store.state.proxyUrl || ''),
      fetchArticleText: (url: string) => fetchTextViaProxyChain(url, store.state.proxyUrl || ''),
      cacheImages: (urls: string[]) => cacheImagesViaSW(urls),
      downloadFile: async (filename: string, content: string) => {
        // Capacitor migration: WebViews handle anchor downloads poorly, so in
        // the native build the file goes to app-private storage and out
        // through the system share sheet (Save to Downloads / Drive / …).
        try {
          if (Capacitor.isNativePlatform()) {
            const { Filesystem, Directory } = await import('@capacitor/filesystem');
            const { Share } = await import('@capacitor/share');
            const written = await Filesystem.writeFile({
              path: `exports/${filename}`,
              data: content,
              directory: Directory.Cache,
              recursive: true,
            });
            await Share.share({ title: filename, url: written.uri });
            return;
          }
        } catch (e) {
          console.warn('[Store] native share export failed, falling back to download:', e);
        }
        const blob = new Blob([content], { type: 'text/x-opml' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
      },
      checkForUpdates: () => {
        if (Capacitor.isNativePlatform()) {
          checkForOtaUpdate(true).then((result) => {
            if (result.kind === 'up-to-date') {
              this.setState({ toast: 'freeder is up to date' });
              this.scheduleToastClear();
            } else if (result.kind === 'error') {
              this.setState({ toast: result.message });
              this.scheduleToastClear();
            } else if (result.kind === 'installed') {
              this.setState({ toast: `freeder updated to ${result.version} — restarting…` });
              this.scheduleToastClear();
              setTimeout(() => { window.location.href = '/'; }, 1500);
            }
          });
          return;
        }
        checkForSWUpdates();
      },
    };

    this.mqlLandscape = window.matchMedia('(orientation: landscape)');
    // Debug/e2e introspection handle
    (window as any).__freeder = this;
  }

  async componentDidMount() {
    // Orientation for gesture axes + layout (tablet-first: landscape is a real mode)
    const setLand = () => this.setState({ isLandscape: this.mqlLandscape.matches });
    setLand();
    this.mqlLandscape.addEventListener('change', setLand);

    // Hash routing -> state (system back button support)
    const applyRoute = () => {
      const m = window.location.hash.match(/^#\/article\/(.+)$/);
      const articleId = m ? decodeURIComponent(m[1]) : null;
      if (articleId !== this.state.currentArticleId) {
        this.setState({ currentArticleId: articleId });
      }
    };
    window.addEventListener('hashchange', applyRoute);

    // Native hardware back button (bug fix 2026-12-22): Capacitor ONLY
    // forwards the hardware back key to the web layer via @capacitor/app —
    // without a registered listener, BridgeActivity.onBackPressed() has no
    // handler and finishes the activity, so reading an article and pressing
    // back closed freeder instead of returning to the article list. (The PWA
    // is unaffected because the browser's back pops history and the
    // hashchange listener above applies the route.) The listener mirrors the
    // on-screen back button by reusing getHandler('onBack') — that path keeps
    // the #/article/ hash and history in sync. At the root, Android-standard
    // behavior is to exit. Guarded by isPluginAvailable so OTA bundles on old
    // APKs (which lack the native plugin) no-op instead of crashing.
    if (Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('App')) {
      void import('@capacitor/app').then(({ App }) => {
        void App.addListener('backButton', () => {
          if (this.state.settingsOpen || this.state.currentArticleId) {
            this.getHandler('onBack');
          } else {
            void App.exitApp();
          }
        });
      });
    }

    // Auto-sync when connectivity returns (thai-rpg lesson: mobile browsers
    // don't re-check anything on their own)
    const onOnline = () => this.maybeAutoSync();
    window.addEventListener('online', onOnline);
    this.removeOnlineListener = () => window.removeEventListener('online', onOnline);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        // Returning from background (question #6): Android WebView throttles/
        // suspends JS timers and can kill the renderer while hidden, so a sync
        // may have stopped mid-article ('in-progress' with nothing running).
        // Requeue interrupted downloads and resume the queue without forcing
        // a full feed sync unless auto-sync's own freshness rule says so.
        this.apply(Handlers.onHealDownloadState(this.getState(), this.env));
        this.maybeAutoSync();
        if (!isSyncing() && this.env.isOnline()) void processDownloadQueue(this);
      } else {
        void this.flushPersist(); // app going to background — don't leave a dirty debounce behind
      }
    });
    window.addEventListener('pagehide', () => { void this.flushPersist(); });

    // Ask the browser not to evict our storage (see storage.ts). Runs in
    // parallel with the IDB load; status lands in state whenever it resolves.
    initStorage().then((s) => this.setState({ storageStatus: s }));

    // Load persisted feeds/articles (IndexedDB) — the offline-first source
    let loaded: any = null;
    try {
      loaded = await loadPersisted();
    } catch (e) {
      // Transient open failure must NOT turn into a permanent wipe: the
      // empty fallback below would be saved over the real records on the
      // next apply(). Disable persistence for this session instead.
      console.error('[Store] loadPersisted failed:', e);
      this.persistDisabled = true;
      loaded = { feeds: [], articles: [], meta: {} };
    }
    const updateToast = getUpdateToast(APP_VERSION);
    this.setState({
      feeds: loaded.feeds || [],
      articles: loaded.articles || [],
      showRead: loaded.meta?.showRead ?? true,
      proxyUrl: loaded.meta?.proxyUrl || '',
      lastSync: loaded.meta?.lastSync ?? null,
      keepUrls: Array.isArray(loaded.meta?.keepUrls) ? loaded.meta.keepUrls : [],
      imageSizes: loaded.meta?.imageSizes && typeof loaded.meta.imageSizes === 'object' ? loaded.meta.imageSizes : {},
      verifiedImages: loaded.meta?.verifiedImages && typeof loaded.meta.verifiedImages === 'object' ? loaded.meta.verifiedImages : {},
      storageError: this.persistDisabled,
      toast: updateToast,
      isLoading: false,
    }, () => {
      applyRoute();
      // Update-time healing (2026-12-21 user requirement): strip full content
      // and image bookkeeping from articles saved as 'none' by older builds
      // and requeue interrupted 'in-progress' downloads immediately on boot,
      // BEFORE the first render's prune/sync decisions.
      this.apply(Handlers.onHealDownloadState(this.getState(), this.env));
      // Issue #3: drop read articles older than a week (runs on every boot
      // and after every sync, via onSyncDone in the controller).
      this.apply(Handlers.onPruneReadArticles(this.getState(), this.env));
      // Prune leaked/stale cache entries against CURRENT download intent,
      // then resume auto-sync + any pending article/image queue.
      void this.pruneImageCacheOnBoot().then(() => {
        if (!isSyncing() && this.env.isOnline()) void processDownloadQueue(this);
      });
      if (updateToast) this.scheduleToastClear();
      // OTA (native only): confirm a successful boot of a downloaded bundle
      // (completes the bootloader's crash/rollback state machine), then check
      // for web-layer updates throttled to once per 6h.
      if (Capacitor.isNativePlatform()) {
        confirmOtaBoot();
        otaBootCheck().then((otaToast) => {
          if (otaToast) {
            this.setState({ toast: otaToast });
            this.scheduleToastClear();
            if (otaToast.includes('restarting')) {
              setTimeout(() => { window.location.href = '/'; }, 1500);
            }
          }
        });
      }
      void this.runStorageProbeCheck();
      // Persistence may have been granted once real data exists — re-ask
      // and refresh the settings-drawer numbers.
      initStorage().then((s) => this.setState({ storageStatus: s }));
    });
  }

  // Boot-time image-cache prune (2026-12-04 quota incident): devices that ran
  // pre-fix builds hold megabytes-per-entry OPAQUE junk (Chrome pads opaque
  // CacheStorage entries 3.6–10.5MB each) plus cached feed responses. Delete
  // everything outside the keep-set — the persisted list from the last
  // budgeted prefetch, or every download-intended article's URLs on first
  // launch after the fix — then force one sync so wanted images re-cache as
  // small CORS copies through the proxy. Offline: prune still runs (frees
  // quota), the re-cache waits for connectivity.
  private async pruneImageCacheOnBoot() {
    try {
      // Always derive keep from CURRENT 'offline' download intent — never from
      // a stale persisted keepUrls list that can still contain URLs belonging
      // to articles whose download was removed or that aged to 'none'. Runs
      // on native too (pruneImagesViaSW routes to the native file cache), and
      // runs OFFLINE so cache-leak healing does not need connectivity.
      const keep = computeKeepUrls(this.getState(), this.env);
      this.apply({ keepUrls: keep });
      const deleted = await pruneImagesViaSW(keep, 20000);
      if (deleted > 0) {
        console.log(`[Store] boot image prune removed ${deleted} stale cache entries`);
      }
    } catch (e) {
      console.warn('[Store] boot image prune failed:', e);
    }
    this.maybeAutoSync();
  }

  componentWillUnmount() {
    this.removeOnlineListener?.();
  }

  maybeAutoSync = () => {
    if (this.state.isLoading || isSyncing()) return;
    // Feeds added while offline must sync the moment connectivity returns,
    // even if the last successful sync was recent.
    const pendingIds = this.state.feeds.filter((f: any) => f.status === 'pending').map((f: any) => f.id);
    if (pendingIds.length > 0) {
      syncAll(this, pendingIds);
      return;
    }
    if (Handlers.needsAutoSync(this.state, this.env)) {
      syncAll(this);
    }
  };

  // Applies controller updates synchronously so subsequent getState() calls
  // (sync engine) see them immediately; renders and persists after.
  apply = (updates: Record<string, any> | null | undefined) => {
    if (!updates || Object.keys(updates).length === 0) return;
    const prevFeeds: any[] = this.state.feeds || [];
    this.state = { ...this.state, ...updates };
    this.setState(updates);
    this.schedulePersist();
    if (updates.toast) this.scheduleToastClear();
    // Side effects: sync feeds that JUST became pending in this update.
    // (Scanning the whole array would re-queue every still-pending feed on
    // each onFeedSynced apply — a cascading re-sync storm.)
    if (updates.feeds) {
      const prevStatus = new Map(prevFeeds.map((f) => [f.id, f.status]));
      const pendingIds = (updates.feeds as any[])
        .filter((f) => f.status === 'pending' && prevStatus.get(f.id) !== 'pending')
        .map((f) => f.id);
      // syncAll queues internally if a sync is already running — never drop
      if (pendingIds.length > 0 && navigator.onLine) {
        syncAll(this, pendingIds);
      }
    }
  };

  getState = () => this.state;
  setImageStats = (imageStats: any) => this.setState({ imageStats });

  // Executes the controller handler immediately (View calls handler(name, ...args)).
  getHandler = (event: string, ...args: any[]) => {
    // Store-intercepted events FIRST: there is intentionally no
    // Handlers.onSyncFeeds (sync is async I/O, handled here) — looking it up
    // first would return early and leave the sync buttons dead.
    if (event === 'onSyncFeeds') {
      // 2026-12-07: syncAll itself refuses to start while offline; a manual
      // tap gets an explanation instead of silence. 2026-12-11: notify also
      // covers the LYING-onLine case — network dead but navigator.onLine
      // true (associated Wi-Fi, no uplink) — where syncAll starts, detects
      // the network-down run, restores feed statuses and reports back
      // through the same toast.
      if (!navigator.onLine) {
        this.apply({ toast: "You're offline — sync will resume when you're back online" });
        return;
      }
      if (!isSyncing()) syncAll(this, undefined, { notify: true });
      return;
    }
    if (event === 'onSetDownloadIntent') {
      this.apply((Handlers as any).onSetDownloadIntent(this.state, this.env, ...args));
      // 2026-12-21 bug #3 (cache leak): removing a download must evict its
      // cached images from CacheStorage / native files IMMEDIATELY — even
      // offline, when processDownloadQueue below refuses to run. Without this
      // the cached images stayed on disk and the SW/file cache happily served
      // them to the non-downloaded article while offline.
      try {
        const keep = computeKeepUrls(this.getState(), this.env);
        this.apply({ keepUrls: keep });
        void pruneImagesViaSW(keep, 30000).catch(() => {});
      } catch (e) {
        console.warn('[Store] intent-change image prune failed:', e);
      }
      // Work the download queue immediately (issue #4): newly pending
      // articles start fetching now, not on the next feed sync. 2026-12-09:
      // queue-only — a full syncAll here re-fetched EVERY feed on every
      // intent change, so organizing articles meant constant full syncs.
      // Offline, the intent just sits 'pending' — fetching would only burn
      // failures (processDownloadQueue re-checks online itself).
      if (navigator.onLine && !isSyncing()) processDownloadQueue(this);
      return;
    }
    if (event === 'onRunStorageProbe') { void this.runStorageProbeCheck(); return; }
    const handler = (Handlers as any)[event];
    if (!handler) return;
    if (event === 'onOpenArticle') {
      this.apply(handler(this.state, this.env, ...args));
      window.location.hash = `/article/${encodeURIComponent(args[0])}`;
      return;
    }
    if (event === 'onBack') {
      if (this.state.currentArticleId) {
        // history.back() when we pushed the hash, else clear it directly
        if (window.location.hash.startsWith('#/article/')) window.history.back();
        else this.apply({ currentArticleId: null });
      } else {
        this.apply(handler(this.state, this.env, ...args));
      }
      return;
    }
    this.apply(handler(this.state, this.env, ...args));
  };

  // Persistence scheduling (2026-12-18 rewrite): the old 400ms debounce RESET
  // on every apply — during a sync apply fires continuously, so an entire
  // sync could run with ZERO saves until 400ms after the last update. Closing
  // the app right after "sync finished" therefore lost everything. Now:
  // max-wait of 2s while changes keep coming, serialized flushes (never two
  // overlapping writes), a direct flush when the app is hidden/closed, and
  // surfaced errors instead of console-only logging.
  private persistDirty = false;
  private persistInFlight = false;
  private persistLastRun = 0;

  private schedulePersist() {
    if (this.persistDisabled) return;
    this.persistDirty = true;
    if (this.persistTimer) return; // a flush is already scheduled
    const sinceLast = Date.now() - this.persistLastRun;
    const delay = Math.max(0, Math.min(400, 2000 - sinceLast));
    this.persistTimer = setTimeout(() => { this.persistTimer = null; void this.flushPersist(); }, delay);
  }

  private async flushPersist() {
    if (this.persistDisabled || !this.persistDirty) return;
    if (this.persistInFlight) { this.persistDirty = true; return; }
    this.persistInFlight = true;
    this.persistLastRun = Date.now();
    try {
      while (this.persistDirty) {
        this.persistDirty = false;
        const { feeds, articles, showRead, proxyUrl, lastSync, keepUrls, imageSizes, verifiedImages } = this.state;
        try {
          await savePersisted({ feeds, articles, meta: { showRead, proxyUrl, lastSync, keepUrls, imageSizes, verifiedImages } });
          this.setState({ lastSavedAt: Date.now(), persistSaveError: null });
        } catch (e: any) {
          console.error('[Store] persist failed:', e);
          const detail = String(e?.message || e);
          this.setState({ persistSaveError: detail });
          void this.runStorageProbeCheck();
          break; // next apply/flush retries — never disable persistence on a save error
        }
      }
    } finally {
      this.persistInFlight = false;
    }
  }

  private async runStorageProbeCheck() {
    try {
      const probe = await runStorageProbe();
      if (probe) this.setState({ storageProbe: probe });
    } catch (e: any) {
      this.setState({ storageProbe: { backend: 'unknown', ok: false, detail: String(e?.message || e) } });
    }
  }

  private scheduleToastClear() {
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => this.setState({ toast: null }), 5000);
  }

  render() {
    if (this.state.isLoading) return <Splash />;
    const props = getProps(this.state, this.env);
    return (
      <View
        {...props}
        version={APP_VERSION}
        isLandscape={this.state.isLandscape}
        imageStats={this.state.imageStats}
        storageStatus={this.state.storageStatus || getStorageStatus()}
        storageError={this.state.storageError || false}
        persistSaveError={this.state.persistSaveError || null}
        lastSavedAt={this.state.lastSavedAt || null}
        storageProbe={this.state.storageProbe || null}
        isOnline={navigator.onLine}
        handler={this.getHandler}
      />
    );
  }
}
