// E2E — 2026-12-21 image bugs, cache leak + healing, and features #4 & #5.
// Self-contained: spawns its OWN replay proxy-server.py on a free port (never
// shares __control__ state with other suites), runs isolated browser contexts.
//
// Covered:
//   BUG 1 (PWA): 18-image article with src+srcset (>old 30 URL cap) caches ALL
//     primary image URLs and renders EVERY image offline from SW CacheStorage
//     with zero "Image not available offline" placeholders (after HTTP cache purge).
//   BUG 2: images on a stalled/blackhole host abort via timeouts and the
//     "Caching images for …" sync banner clears well under 60s (never stuck),
//     leaving the app interactive.
//   BUG 3 (PWA): removing download while OFFLINE immediately strips full text
//     AND evicts cached images from CacheStorage; offline open shows neither.
//   HEALING (PWA): legacy pre-fix state seeded directly in IndexedDB + a leaked
//     CacheStorage image in an OLD cache generation is healed at boot while
//     OFFLINE — 'none' full text stripped, leaked images pruned, summary shown.
//   FEATURE #4: reading position restored on close/reopen AND survives a full
//     page reload (persisted scrollPos).
//   FEATURE #5: article long-press menu has skip-phrase entry; modal opens with
//     the article TITLE prefilled; editing + Save stores feed phrase and sweeps.
//
// Usage: node src/test/test-e2e-heal-features.mjs
import { chromium } from 'playwright';
import { fileURLToPath } from 'url';
import { spawn } from 'child_process';
import net from 'net';
import path from 'path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP = path.join(HERE, '..', '..');
const DIST = path.join(APP, 'dist');

let failures = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
};

const freePort = () => new Promise((res) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => {
    const p = s.address().port; s.close(() => res(p));
  });
});

const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const proxyChild = spawn('python3', [path.join(HERE, 'proxy-server.py'), String(PORT), DIST], { stdio: ['ignore', 'pipe', 'pipe'] });
for (let i = 0, up = false; i < 100; i++) {
  try { const r = await fetch(`${BASE}/__control__`); if (r.ok) { up = true; break; } } catch { /* retry */ }
  await new Promise((r) => setTimeout(r, 100));
  if (i === 99) { console.error('proxy failed to start'); proxyChild.kill('SIGKILL'); process.exit(1); }
}
const control = async (q) => { await fetch(`${BASE}/__control__?${q}`); };

process.on('uncaughtException', async (e) => { console.error(e); proxyChild.kill('SIGKILL'); process.exit(1); });
process.on('unhandledRejection', async (e) => { console.error(e); proxyChild.kill('SIGKILL'); process.exit(1); });

const browser = await chromium.launch({ headless: true, executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });

async function newPage(opts = {}) {
  const context = await browser.newContext({ serviceWorkers: 'allow', viewport: { width: 800, height: 1280 }, ...opts });
  const page = await context.newPage();
  page.on('pageerror', (e) => console.log('   [pageerror]', String(e.message || e).slice(0, 160)));
  await page.goto(`${BASE}/`, { waitUntil: 'load', timeout: 30000 });
  await page.waitForFunction(() => window.__freeder && !window.__freeder.state.isLoading, null, { timeout: 20000 });
  await page.waitForFunction(() => navigator.serviceWorker?.controller != null, null, { timeout: 20000 }).catch(() => {});
  return { context, page };
}

async function waitIdle(page, timeout = 120000) {
  await page.waitForFunction(() => {
    const s = window.__freeder?.state;
    return s && !s.isSyncing && !s.feeds.some((f) => f.status === 'pending');
  }, null, { timeout });
  // Settle any queued re-run started in syncAll's finally block.
  await page.waitForTimeout(700);
  await page.waitForFunction(() => {
    const s = window.__freeder?.state;
    return s && !s.isSyncing && !s.feeds.some((f) => f.status === 'pending');
  }, null, { timeout });
}

async function addFeed(page, feedUrl) {
  await page.click('[data-testid="open-settings"]');
  await page.waitForSelector('[data-testid="settings-drawer"]');
  await page.fill('[data-testid="add-feed-input"]', feedUrl);
  await page.click('[data-testid="add-feed-btn"]');
  await page.waitForTimeout(500);
  await page.click('[data-testid="close-settings"]');
  await page.waitForSelector('[data-testid="settings-drawer"]', { state: 'detached' }).catch(() => {});
  await waitIdle(page);
}

async function triggerSync(page) {
  await page.evaluate(() => window.__freeder.getHandler('onSyncFeeds'));
  await waitIdle(page);
}

async function openArticleByTitle(page, title) {
  await page.evaluate((t) => {
    const a = window.__freeder.state.articles.find((x) => x.title === t);
    window.location.hash = `/article/${encodeURIComponent(a.id)}`;
  }, title);
  await page.waitForSelector('[data-testid="article-view"]', { timeout: 10000 });
  await page.waitForTimeout(200);
}

async function cachedUrls(page) {
  return page.evaluate(async () => {
    const out = new Set();
    for (const name of await caches.keys()) {
      if (!name.startsWith('freeder')) continue;
      const c = await caches.open(name);
      for (const req of await c.keys()) out.add(req.url);
    }
    return [...out];
  });
}

async function longPressCard(locator, page) {
  const box = await locator.boundingBox();
  const cx = box.x + box.width / 2, cy = box.y + Math.min(box.height / 2, 50);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: cx, y: cy }] });
  await page.waitForTimeout(700);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: cx + 2, y: cy + 2 }] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}

// ===========================================================================
console.log('=== PART 1: Bug #1 all gallery images cached + offline render; Bug #3 offline removal evicts cache ===');
{
  const { context, page } = await newPage({ hasTouch: true });
  try {
    await page.waitForTimeout(1500);
    await addFeed(page, `${BASE}/fixtures/feed-heal.xml`);
    await triggerSync(page);
    await page.waitForFunction(() => {
      const a = window.__freeder.state.articles.find((x) => x.title === 'Gallery 18 Images');
      return a && a.dlState === 'offline' && (a.contentHTML || '').length > 500;
    }, null, { timeout: 60000 });

    const primaryUrls = Array.from({ length: 18 }, (_, i) => `${BASE}/fixtures/img-big${(i % 4) + 1}.png?g=${i}`);
    const urls = await cachedUrls(page);
    const missingPrimary = primaryUrls.filter((u) => !urls.includes(u));
    check('all 18 primary image URLs cached for offline article (not starved by srcset cap)',
      missingPrimary.length === 0, missingPrimary.length ? `missing ${missingPrimary.length}: ${missingPrimary[0]}` : '18/18 cached');

    // Airplane mode at BOTH server and browser-context level, and purge HTTP cache
    // so <img> loads must come from SW CacheStorage.
    await control('offline=1');
    await context.setOffline(true);
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.clearBrowserCache');
    await cdp.detach();

    await page.reload({ waitUntil: 'load', timeout: 30000 });
    await page.waitForSelector('[data-testid="article-card"]', { timeout: 20000 });
    await openArticleByTitle(page, 'Gallery 18 Images');

    // Scroll through the article so every lazy <img> is requested from cache.
    await page.evaluate(async () => {
      const el = document.querySelector('[data-testid="article-scroll"]');
      const step = Math.max(400, el.clientHeight - 100);
      for (let y = 0; y <= el.scrollHeight + step; y += step) {
        el.scrollTop = y;
        await new Promise((r) => setTimeout(r, 120));
      }
      el.scrollTop = 0;
    });
    await page.waitForFunction(() => {
      const imgs = [...document.querySelectorAll('.freeder-article img')];
      return imgs.length >= 18 && imgs.every((i) => i.complete && i.naturalWidth > 0);
    }, null, { timeout: 20000 }).catch(() => {});
    const offReport = await page.evaluate(() => {
      const imgs = [...document.querySelectorAll('.freeder-article img')];
      return { count: imgs.length, ok: imgs.filter((i) => i.complete && i.naturalWidth > 0).length, placeholders: document.querySelectorAll('.freeder-img-missing').length };
    });
    console.log('   [gallery offline render]', JSON.stringify(offReport));
    check('all 18 images render offline with zero missing-image placeholders',
      offReport.count >= 18 && offReport.ok >= 18 && offReport.placeholders === 0, JSON.stringify(offReport));

    await page.click('[data-testid="back-btn"]');
    await page.waitForSelector('[data-testid="article-list"]');
    await page.waitForTimeout(300);

    // Bug #3: remove download WHILE OFFLINE -> content stripped AND cached images evicted offline.
    await longPressCard(page.locator('[data-testid="article-card"]', { hasText: 'Gallery 18 Images' }), page);
    await page.waitForSelector('[data-testid="action-menu-overlay"]');
    await page.click('[data-testid="remove-download"]');
    const afterRemove = await page.waitForFunction(() => {
      const a = window.__freeder.state.articles.find((x) => x.title === 'Gallery 18 Images');
      return a && a.dlState === 'none' ? { dlState: a.dlState, contentHTML: a.contentHTML, contentStatus: a.contentStatus, imageUrls: a.imageUrls } : null;
    }, null, { timeout: 10000 }).then((h) => h.jsonValue());
    check('remove download offline moves to none and strips full text immediately',
      afterRemove.dlState === 'none' && afterRemove.contentHTML === '' && afterRemove.contentStatus === 'summary',
      JSON.stringify(afterRemove));

    await page.waitForFunction(async (imgs) => {
      for (const name of await caches.keys()) {
        if (!name.startsWith('freeder')) continue;
        const c = await caches.open(name);
        for (const u of imgs) if (await c.match(u)) return false;
      }
      return true;
    }, primaryUrls, { timeout: 15000 }).then(() => true).catch(() => false);
    const urlsAfterPrune = await cachedUrls(page);
    check('removing download offline EVICTS its images from CacheStorage (no image cache leak)',
      !primaryUrls.some((u) => urlsAfterPrune.includes(u)));

    await openArticleByTitle(page, 'Gallery 18 Images');
    const bodyText = await page.locator('.freeder-article').innerText();
    const leakImgs = await page.locator('.freeder-article img').count();
    check('offline open of none article shows summary only, NOT full text or cached images',
      bodyText.includes('Gallery summary only marker') && !bodyText.includes('GALLERY-FULL-BODY-MARKER') && leakImgs === 0,
      JSON.stringify({ leakImgs, sample: bodyText.slice(0, 60) }));

    await control('offline=0');
    await context.setOffline(false);
  } finally {
    await control('offline=0').catch(() => {});
    await context.close();
  }
}

// ===========================================================================
console.log('=== PART 2: Update-time healing from seeded pre-fix state while OFFLINE ===');
{
  const { context, page } = await newPage();
  const feedId = `${BASE}/fixtures/feed-heal.xml`;
  const leakUrl = `${BASE}/fixtures/img-big4.png?leak=legacy`;
  try {
    // Let initial boot's own persist debounce settle so pagehide cannot
    // overwrite our direct IDB seed with a stale in-memory snapshot.
    await page.waitForTimeout(3000);
    await page.evaluate(async ({ feedId, leakUrl, base }) => {
      const db = await new Promise((res, rej) => {
        const r = indexedDB.open('freeder', 1);
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
      await new Promise((res, rej) => {
        const tx = db.transaction(['feeds', 'articles', 'meta'], 'readwrite');
        tx.objectStore('feeds').put({ id: feedId, url: feedId, title: 'Legacy Feed', status: 'ok', downloadedBaseline: true, importedAt: Date.now(), lastSync: Date.now() });
        tx.objectStore('articles').put({
          id: `${feedId}::legacy-none`, feedId, title: 'Legacy None Cached', link: `${base}/fixtures/heal/gallery.html`,
          summaryHTML: '<p>Legacy summary preview</p>',
          contentHTML: `<p>LEGACY-LEAKED-FULL-TEXT</p><p><img src="${leakUrl}"></p>`,
          contentStatus: 'full', imageUrls: [leakUrl], fetchedAt: Date.now(), intentAt: Date.now(),
          dlState: 'none', read: false, publishedAt: Date.now(),
        });
        tx.objectStore('meta').put({ key: 'keepUrls', value: [leakUrl] });
        tx.objectStore('meta').put({ key: 'proxyUrl', value: '' });
        tx.objectStore('meta').put({ key: 'lastSync', value: Date.now() });
        tx.oncomplete = res;
        tx.onerror = () => rej(tx.error);
      });
      // Put the leaked image into an OLD cache generation (not in keep of new code).
      const oldCache = await caches.open('freeder-2026-12-21-01');
      const resp = await fetch(`${base}/fixtures/img-big4.png`);
      await oldCache.put(leakUrl, resp);
    }, { feedId, leakUrl, base: BASE });

    const seededBefore = await cachedUrls(page);
    check('precondition: leaked legacy image present in old cache generation before reload', seededBefore.includes(leakUrl));

    await control('offline=1');
    await context.setOffline(true);
    await page.reload({ waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() => window.__freeder && !window.__freeder.state.isLoading, null, { timeout: 20000 });

    const healedArt = await page.evaluate(() => {
      const a = window.__freeder.state.articles.find((x) => x.title === 'Legacy None Cached');
      return a ? { dlState: a.dlState, contentHTML: a.contentHTML, contentStatus: a.contentStatus, imageUrls: a.imageUrls } : null;
    });
    check('boot healing offline strips legacy none content immediately on load',
      !!healedArt && healedArt.dlState === 'none' && healedArt.contentHTML === '' && healedArt.imageUrls.length === 0,
      JSON.stringify(healedArt));

    await page.waitForFunction(async (u) => {
      for (const name of await caches.keys()) {
        const c = await caches.open(name);
        if (await c.match(u)) return false;
      }
      return true;
    }, leakUrl, { timeout: 20000 }).then(() => true).catch(() => false);
    const afterBootCache = await cachedUrls(page);
    check('boot image prune runs OFFLINE and deletes leaked image across ALL cache generations',
      !afterBootCache.includes(leakUrl));

    await openArticleByTitle(page, 'Legacy None Cached');
    const bodyText = await page.locator('.freeder-article').innerText();
    check('legacy none article renders only summary offline after update',
      bodyText.includes('Legacy summary preview') && !bodyText.includes('LEGACY-LEAKED-FULL-TEXT'));
  } finally {
    await control('offline=0').catch(() => {});
    await context.close();
  }
}

// ===========================================================================
console.log('=== PART 3: Feature #4 reading-position memory on reopen and across reload ===');
{
  const { context, page } = await newPage();
  try {
    await page.waitForTimeout(1000);
    await addFeed(page, `${BASE}/fixtures/feed-heal.xml`);
    await page.waitForFunction(() => {
      const a = window.__freeder.state.articles.find((x) => x.title === 'Tall Scroll Article');
      return a && (a.contentHTML || '').includes('TALL-MARKER');
    }, null, { timeout: 60000 });

    await openArticleByTitle(page, 'Tall Scroll Article');
    const dims = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="article-scroll"]');
      el.style.scrollBehavior = 'auto';
      return { sh: el.scrollHeight, ch: el.clientHeight };
    });
    check('tall article is scrollable', dims.sh > dims.ch + 1500, JSON.stringify(dims));

    await page.evaluate(() => { document.querySelector('[data-testid="article-scroll"]').scrollTop = 900; });
    await page.waitForTimeout(400);
    await page.click('[data-testid="back-btn"]');
    await page.waitForSelector('[data-testid="article-list"]');
    await openArticleByTitle(page, 'Tall Scroll Article');
    const reopenPos = await page.evaluate(() => {
      const id = window.__freeder.state.currentArticleId;
      const a = window.__freeder.state.articles.find((x) => x.id === id);
      return { actual: document.querySelector('[data-testid="article-scroll"]').scrollTop, saved: a.scrollPos };
    });
    check('reopening article restores last scroll position',
      reopenPos.saved >= 850 && Math.abs(reopenPos.actual - reopenPos.saved) < 40, JSON.stringify(reopenPos));

    // Scroll deeper, allow debounce/max-wait persistence, reload app in place.
    await page.evaluate(() => { document.querySelector('[data-testid="article-scroll"]').scrollTop = 1700; });
    await page.waitForTimeout(2500);
    await page.reload({ waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="article-scroll"]');
      return el && window.__freeder?.state?.currentArticleId && el.scrollTop > 1500;
    }, null, { timeout: 15000 }).catch(() => {});
    const afterReloadPos = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="article-scroll"]');
      const id = window.__freeder.state.currentArticleId;
      const a = window.__freeder.state.articles.find((x) => x.id === id);
      return el ? { actual: el.scrollTop, saved: a?.scrollPos } : null;
    });
    check('scroll position survives full page reload and auto-restores',
      !!afterReloadPos && afterReloadPos.saved >= 1500 && Math.abs(afterReloadPos.actual - afterReloadPos.saved) < 80,
      JSON.stringify(afterReloadPos));
  } finally {
    await context.close();
  }
}

// ===========================================================================
console.log('=== PART 4: Feature #5 skip phrase from article long-press menu ===');
{
  const { context, page } = await newPage({ hasTouch: true });
  try {
    await page.waitForTimeout(1000);
    await addFeed(page, `${BASE}/fixtures/feed-skip.xml`);
    await longPressCard(page.locator('[data-testid="article-card"]', { hasText: 'Sponsored: weekend deals' }), page);
    await page.waitForSelector('[data-testid="action-menu-overlay"]');
    check('article long-press menu shows article-skip-phrase entry', await page.isVisible('[data-testid="article-skip-phrase"]'));
    await page.click('[data-testid="article-skip-phrase"]');
    await page.waitForSelector('[data-testid="skip-phrase-input"]');
    await page.waitForTimeout(150);
    const inputVal = await page.locator('[data-testid="skip-phrase-input"]').inputValue();
    check('skip-phrase input prefilled with long-tapped article title',
      inputVal === 'Sponsored: weekend deals', inputVal);
    check('opening skip phrase from article closes action menu',
      !(await page.isVisible('[data-testid="action-menu-overlay"]')));

    await page.fill('[data-testid="skip-phrase-input"]', 'Sponsored');
    await page.click('[data-testid="skip-phrase-save"]');
    await page.waitForSelector('[data-testid="skip-phrase-input"]', { state: 'detached' });
    const res = await page.evaluate(() => ({
      phrase: window.__freeder.state.feeds[0]?.skipPhrase,
      weekendRead: window.__freeder.state.articles.find((a) => a.title === 'Sponsored: weekend deals')?.read,
      picksRead: window.__freeder.state.articles.find((a) => a.title === 'Sponsored weekly picks')?.read,
      cleanRead: window.__freeder.state.articles.find((a) => a.title === 'Morning letter')?.read,
    }));
    check('saving edited phrase stores it on feed and first-set sweeps matching unread titles',
      res.phrase === 'Sponsored' && res.weekendRead === true && res.picksRead === true && res.cleanRead === false,
      JSON.stringify(res));
  } finally {
    await context.close();
  }
}

// ===========================================================================
console.log('=== PART 5: Bug #2 stalled image host never leaves caching banner stuck >60s ===');
{
  const { context, page } = await newPage();
  try {
    await page.waitForTimeout(1000);
    const t0 = Date.now();
    await page.click('[data-testid="open-settings"]');
    await page.waitForSelector('[data-testid="settings-drawer"]');
    await page.fill('[data-testid="add-feed-input"]', `${BASE}/fixtures/feed-blackhole.xml`);
    await page.click('[data-testid="add-feed-btn"]');
    await page.waitForTimeout(500);
    await page.click('[data-testid="close-settings"]').catch(() => {});
    let timedOut = false;
    try { await waitIdle(page, 50000); } catch { timedOut = true; }
    const elapsedS = (Date.now() - t0) / 1000;
    const st = await page.evaluate(() => {
      const s = window.__freeder.state;
      return { isSyncing: s.isSyncing, label: s.syncProgress?.label, dlStates: s.articles.map((a) => a.dlState) };
    });
    const bannerVisible = await page.locator('[data-testid="sync-bar"]').isVisible().catch(() => false);
    if (timedOut) console.log('   [blackhole] sync did NOT settle within 50s — stuck banner reproduced');
    check('stalled-host sync finishes and banner is GONE (elapsed < 55s, never stuck)',
      elapsedS < 55 && !st.isSyncing && !bannerVisible, `elapsed=${elapsedS.toFixed(1)}s isSyncing=${st.isSyncing} banner=${bannerVisible} states=${st.dlStates.join(',')}`);

    // App still responsive and a subsequent normal sync also completes cleanly.
    await addFeed(page, `${BASE}/fixtures/feed-comic.xml`);
    await triggerSync(page);
    const after = await page.evaluate(() => ({
      isSyncing: window.__freeder.state.isSyncing,
      comicPresent: window.__freeder.state.articles.some((a) => a.title.includes('Comic #1')),
    }));
    check('app remains healthy and syncs subsequent feeds after stalled images',
      !after.isSyncing && after.comicPresent, JSON.stringify(after));
  } finally {
    await context.close();
  }
}

// ===========================================================================
console.log('=== PART 6: WordPress size-full figures stay content-sized (no blank article gaps) ===');
{
  const { context, page } = await newPage();
  try {
    await page.evaluate((base) => {
      const feed = {
        id: `${base}/fixtures/feed-layout.xml`, url: `${base}/fixtures/feed-layout.xml`,
        title: 'Layout Feed', htmlUrl: '', status: 'ok', error: null,
        lastSync: Date.now(), latestItemDate: Date.now(), downloadedBaseline: true, importedAt: 0,
      };
      const article = {
        id: `${feed.id}::layout`, feedId: feed.id, title: 'Figure layout regression',
        link: `${base}/fixtures/layout.html`, author: '', summaryHTML: '',
        contentHTML: `<p>BEFORE-FIGURE</p><figure class="wp-block-image size-full"><img src="${base}/fixtures/img-a7.png" alt=""><figcaption>FIGURE-CAPTION</figcaption></figure><p>AFTER-FIGURE</p>`,
        contentStatus: 'full', imageUrls: [`${base}/fixtures/img-a7.png`], dlState: 'offline',
        read: false, publishedAt: Date.now(), fetchedAt: Date.now(), scrollPos: 0,
      };
      window.__freeder.setState({
        feeds: [feed], articles: [article], currentArticleId: article.id,
        showRead: true, isLoading: false,
      });
      window.location.hash = `/article/${encodeURIComponent(article.id)}`;
    }, BASE);
    await page.waitForSelector('[data-testid="article-view"]', { timeout: 10000 });
    await page.waitForFunction(() => {
      const img = document.querySelector('.freeder-article img');
      return img && img.complete && img.naturalWidth > 0;
    }, null, { timeout: 10000 });
    const dims = await page.evaluate(() => {
      const scroller = document.querySelector('[data-testid="article-scroll"]');
      const article = document.querySelector('.freeder-article');
      const figure = document.querySelector('.freeder-article figure');
      const caption = document.querySelector('.freeder-article figcaption');
      const after = [...article.querySelectorAll('p')].find((p) => p.textContent.includes('AFTER-FIGURE'));
      return {
        scrollerHeight: scroller.scrollHeight,
        articleHeight: article.getBoundingClientRect().height,
        figureHeight: figure.getBoundingClientRect().height,
        captionToAfterGap: after.getBoundingClientRect().top - caption.getBoundingClientRect().bottom,
      };
    });
    check('WordPress size-full figure is content-sized rather than article-height',
      dims.figureHeight < 400 && dims.figureHeight <= dims.articleHeight * 0.8,
      JSON.stringify(dims));
    check('article remains compact with caption adjacent to following text',
      dims.scrollerHeight < 1500 && dims.captionToAfterGap < 100,
      JSON.stringify(dims));
  } finally {
    await context.close();
  }
}

await browser.close();
proxyChild.kill('SIGKILL');
console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
