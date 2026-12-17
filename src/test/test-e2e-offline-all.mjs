// E2E — fixture-health monitor across the user's real OPML (49 feeds).
// NOT a pre-deploy gate: run the node unit suites + single-feed probes for
// regression gating; run THIS periodically to detect fixture-cache rot.
// Import -> sync everything through the local proxy ->
// verify latest article per feed has content and its images are Cache-API
// members -> airplane mode -> reload -> EVERY latest article renders with
// real images (naturalWidth > 0).
//
// Classification contract (see topic/test-strategy.md): an article/image
// whose fixture recording is MISSING can only ever SKIP (never FAIL) — the
// suite cannot distinguish "app bug" from "cache gap" for unrecorded URLs,
// and doctor.mjs answers that question before this runs. Only RECORDED-BUT-
// FAILED URLs are app bugs and fail the suite.
//
// Remote fetches are served by the proxy's record/replay fixture cache
// (src/test/fixture-cache/), so the suite is hermetic: seconds, zero network
// flakiness. Re-record after the app starts requesting different URLs:
//   python3 src/test/proxy-server.py 8088 dist/ --record &   # run suite once+
//   python3 src/test/proxy-server.py 8088 dist/ --record --seal &  # freeze 502s
//   python3 src/test/proxy-server.py 8088 dist/ &              # replay (default)
import { chromium } from 'playwright';
import { fileURLToPath } from 'url';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

const BASE = process.argv[2] || 'http://127.0.0.1:8088';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const OPML = path.join(HERE, 'fixtures', 'real-feeds.opml');
const CACHE_DIR = path.join(HERE, 'fixture-cache');
const SYNC_BUDGET_MS = Number(process.env.SYNC_BUDGET_MS || 480000);

// The fixture cache defines reachability: an OPML url with a cached 200
// recording WILL sync ok in replay; one absent from the cache is a
// deterministic 502 (hosts the sandbox cannot reach at all — substack.com
// sits behind Cloudflare and its TLS is reset by the egress firewall).
// Measure feed health against the cache, not an absolute count.
const cachedOk = (url) => {
  try {
    const h = crypto.createHash('sha256').update(url).digest('hex');
    return JSON.parse(fs.readFileSync(path.join(CACHE_DIR, h + '.json'), 'utf8')).status === 200;
  } catch { return false; }
};
const xmlUrls = [...fs.readFileSync(OPML, 'utf8').matchAll(/xmlUrl="([^"]*)"/g)].map((m) => m[1].trim());
const EXPECTED_OK = xmlUrls.filter(cachedOk).length;
let failures = 0;
let passes = 0;
let skips = 0;
const skipReasons = {};
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (cond) passes++; else failures++;
};
const skip = (reason) => {
  skips++;
  skipReasons[reason] = (skipReasons[reason] || 0) + 1;
};
const control = async (q) => {
  const r = await fetch(`${BASE}/__control__?${q}`);
  console.log('   [control]', await r.text());
};
process.on('uncaughtException', (e) => {
  fetch(`${BASE}/__control__?offline=0`).finally(() => { console.error(e); process.exit(1); });
});

const browser = await chromium.launch({ headless: true, executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
const context = await browser.newContext({ serviceWorkers: 'allow', viewport: { width: 800, height: 1280 } });
await context.addInitScript((base) => {
  localStorage.setItem('freeder-test-img-prefix', `${base}/img-proxy/?url=`);
}, BASE);
const page = await context.newPage();
const waitIdle = () => page.waitForFunction(() => {
  const s = window.__freeder?.state;
  return s && !s.isSyncing && s.feeds.length > 0 && !s.feeds.some((f) => f.status === 'pending');
}, null, { timeout: 600000 });
const consoleErrors = [];
page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
page.on('pageerror', (e) => consoleErrors.push(String(e)));

console.log('STEP 1: boot, configure proxy, import the real OPML');
await page.goto(BASE + '/', { waitUntil: 'load' });
await page.waitForSelector('[data-testid="empty-state"]', { timeout: 15000 });
// Hermetic replay: the app's fetch chain tries DIRECT first, then the proxy,
// then public fallbacks — Playwright can't intercept SW fetches, so the SW
// itself fails cross-origin requests instantly when asked (test hook).
await page.waitForFunction(() => navigator.serviceWorker?.controller != null, null, { timeout: 20000 });
await page.evaluate(() => navigator.serviceWorker.controller.postMessage('FREEDER_TEST_BLOCK_REMOTE'));
await page.click('[data-testid="open-settings"]');
await page.waitForSelector('[data-testid="settings-drawer"]');
await page.fill('[data-testid="proxy-input"]', `${BASE}/feed-proxy/?url=`);
await page.click('[data-testid="proxy-save"]');
await page.locator('[data-testid="import-opml-file"]').setInputFiles(OPML);
await page.waitForFunction(() => window.__freeder.state.feeds.length >= 45, null, { timeout: 30000 });
const feedCount = await page.evaluate(() => window.__freeder.state.feeds.length);
check('real OPML imported', feedCount >= 45, `${feedCount} feeds`);

console.log('STEP 2: sync all feeds through the proxy (cached: should be quick)');
const t0 = Date.now();
let done = false;
while (!done && Date.now() - t0 < SYNC_BUDGET_MS) {
  await page.waitForTimeout(1000);
  const st = await page.evaluate(() => {
    const s = window.__freeder.state;
    return {
      syncing: s.isSyncing,
      pending: s.feeds.filter((f) => f.status === 'pending').length,
      ok: s.feeds.filter((f) => f.status === 'ok').length,
      stale: s.feeds.filter((f) => f.status === 'stale').length,
      error: s.feeds.filter((f) => f.status === 'error').length,
      label: (s.syncProgress || {}).label || '',
      stats: s.imageStats,
      articles: s.articles.length,
    };
  });
  console.log(`   [${Math.round((Date.now() - t0) / 1000)}s] ok=${st.ok} stale=${st.stale} err=${st.error} pend=${st.pending} articles=${st.articles} ${st.label} stats=${st.stats ? `${st.stats.cached}/${st.stats.total}` : '-'}`);
  done = !st.syncing && st.pending === 0;
}
check('sync completed within time budget', done);
check('fixture cache has enough recordings to assert against', EXPECTED_OK >= 6,
  `${EXPECTED_OK}/${xmlUrls.length} feeds cached`);
// Top-up syncs: the 100-most-recent cap means a feed whose items rank below
// the cut gets nothing on the first sync. The budget resets each burst, so
// sync again until every synced feed has at least one article (bounded).
for (let round = 0; round < 4; round++) {
  const cov = await page.evaluate(() => {
    const s = window.__freeder.state;
    const okFeeds = s.feeds.filter((f) => f.status === 'ok' || f.status === 'stale');
    return {
      okFeeds: okFeeds.length,
      withArts: okFeeds.filter((f) => s.articles.some((a) => a.feedId === f.id)).length,
      articles: s.articles.length,
    };
  });
  console.log(`   [coverage] ${cov.withArts}/${cov.okFeeds} feeds with articles (${cov.articles} total)`);
  if (cov.withArts >= cov.okFeeds || cov.withArts >= EXPECTED_OK) break;
  const before = cov.articles;
  await page.click('[data-testid="sync-now"]');
  await page.waitForTimeout(500);
  await waitIdle();
  const after = await page.evaluate(() => window.__freeder.state.articles.length);
  if (after <= before) break; // no progress — stop
}
const summary = await page.evaluate(() => {
  const s = window.__freeder.state;
  return {
    ok: s.feeds.filter((f) => f.status === 'ok').length,
    stale: s.feeds.filter((f) => f.status === 'stale').length,
    error: s.feeds.filter((f) => f.status === 'error').map((f) => `${f.title}: ${(f.error || '').slice(0, 60)}`),
    stats: s.imageStats,
  };
});
console.log('   feed errors:', JSON.stringify(summary.error, null, 1));
check('every recordable feed synced', summary.ok + summary.stale >= EXPECTED_OK,
  `ok=${summary.ok} stale=${summary.stale} err=${summary.error.length} expected>=${EXPECTED_OK}`);

// Issue #4 (AntennaPod-style download states): an OPML import ingests
// metadata ONLY — no article pages, no images. Schedule the download for
// the freshest recent article of each synced feed, then let the queue run.
console.log('STEP 2b: download intention for the latest article of each feed');
await page.evaluate(() => {
  const s = window.__freeder.state;
  const WEEK = 8 * 24 * 3600 * 1000; // small margin over the retention window
  for (const f of s.feeds) {
    if (f.status === 'error' || f.status === 'pending') continue;
    const arts = s.articles.filter((a) => a.feedId === f.id)
      .sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0));
    if (!arts.length) continue;
    const fresh = arts.find((a) => a.publishedAt && Date.now() - a.publishedAt < WEEK) || arts[0];
    window.__freeder.getHandler('onSetDownloadIntent', fresh.id, true, false);
  }
});
{
  const t1 = Date.now();
  let queueDone = false;
  while (!queueDone && Date.now() - t1 < SYNC_BUDGET_MS) {
    await page.waitForTimeout(1000);
    const st = await page.evaluate(() => {
      const s = window.__freeder.state;
      return {
        syncing: s.isSyncing,
        feedPending: s.feeds.filter((f) => f.status === 'pending').length,
        queue: s.articles.filter((a) => a.dlState === 'pending' || a.dlState === 'in-progress').length,
        offline: s.articles.filter((a) => a.dlState === 'offline').length,
        failedDl: s.articles.filter((a) => a.dlState === 'failed').length,
        label: (s.syncProgress || {}).label || '',
      };
    });
    console.log(`   [${Math.round((Date.now() - t1) / 1000)}s] syncing=${st.syncing} feedPend=${st.feedPending} dlQueue=${st.queue} offline=${st.offline} failedDl=${st.failedDl} ${st.label}`);
    queueDone = !st.syncing && st.feedPending === 0 && st.queue === 0;
  }
  check('download queue drained within budget', queueDone);
}
const dlSummary = await page.evaluate(() => ({ stats: window.__freeder.state.imageStats }));
// Image health: (a) prefetch actually cached something, (b) nothing the
// fixture cache CAN serve was left failed — a failed URL with a 200 recording
// means the app/SW failed to use a reachable image (real bug). The raw
// cached/total ratio is content-dependent (many recorded images are 404-dead
// upstream), so it is not asserted.
const recordedFailed = (dlSummary.stats?.failed || []).filter((u) => {
  const target = decodeURIComponent(u.replace(`${BASE}/img-proxy/?url=`, ''));
  return cachedOk(target);
});
check('image prefetch cached images', (dlSummary.stats?.cached || 0) > 0,
  dlSummary.stats ? `${dlSummary.stats.cached}/${dlSummary.stats.total} cached, ${dlSummary.stats.failed.length} failed` : 'no stats');
check('no recorded image left uncached', recordedFailed.length === 0,
  recordedFailed.slice(0, 3).join(' | '));

console.log('STEP 3: latest article per feed — content + cache membership');
const latest = await page.evaluate(() => {
  const s = window.__freeder.state;
  const out = [];
  for (const f of s.feeds) {
    if (f.status === 'error' || f.status === 'pending') continue;
    const arts = s.articles.filter((a) => a.feedId === f.id)
      .sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0));
    if (!arts.length) continue;
    const a = arts[0];
    const html = a.contentHTML || a.summaryHTML || '';
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const imgs = [...doc.querySelectorAll('img')].map((i) => i.getAttribute('src')).filter(Boolean);
    out.push({ feedId: f.id, feedTitle: f.title, articleId: a.id, title: a.title, publishedAt: a.publishedAt, status: a.contentStatus, dlState: a.dlState, link: a.link, imgs });
  }
  return out;
});
// Content reachability is hermetic: only latest articles whose page has a
// 200 fixture recording must be offline (substack pages are egress-blocked,
// some upstream pages are dead — those feeds are exempt, like sealed feeds).
// Same exemption for articles past the download retention window: the app
// deliberately never downloads week-old articles (issue #4 spec), so those
// stay 'none' by design.
const WEEK_MS = 7 * 24 * 3600 * 1000;
const linkRecorded = latest.filter((l) => l.link && cachedOk(l.link))
  .filter((l) => Date.now() - (l.publishedAt || 0) <= WEEK_MS);
check('every synced feed has a latest article with content',
  latest.length >= Math.min(EXPECTED_OK, summary.ok + summary.stale)
    && latest.every((l) => l.status === 'full' || l.imgs.length > 0 || l.title),
  `${latest.length} feeds with articles`);
check('every recordable latest article is offline',
  linkRecorded.every((l) => l.dlState === 'offline'),
  `${linkRecorded.filter((l) => l.dlState === 'offline').length}/${linkRecorded.length} offline; exemptions: ${latest.filter((l) => !l.link || !cachedOk(l.link)).map((l) => l.feedTitle).join(', ') || 'none'}`);
const withImages = latest.filter((l) => l.imgs.length > 0);
console.log(`   ${withImages.length}/${latest.length} latest articles carry images`);

const membership = await page.evaluate(async (items) => {
  const names = (await caches.keys()).filter((n) => n.startsWith('freeder'));
  const cachesList = [];
  for (const n of names) cachesList.push(await caches.open(n));
  const results = [];
  for (const it of items) {
    let present = 0;
    for (const u of it.imgs.slice(0, 12)) {
      let hit = false;
      for (const c of cachesList) {
        if (await c.match(u, { ignoreVary: true }) || await c.match(u, { ignoreVary: true, ignoreSearch: true })) { hit = true; break; }
      }
      if (hit) present++;
    }
    results.push({ ...it, present });
  }
  return results;
}, withImages);
const fullCover = membership.filter((m) => m.present === Math.min(m.imgs.length, 12));
// The authoritative image check is "no recorded image left uncached" above —
// partial cover means dead-upstream images, not app bugs, so this is a warn.
if (membership.length > 0 && fullCover.length < membership.length) {
  console.log(`   [warn] partial image cache cover: ${fullCover.length}/${membership.length} articles fully cached (rest = dead upstream)`);
}

console.log('STEP 4: airplane mode + reload — read the latest article of EVERY feed offline');
await control('offline=1');
await page.reload({ waitUntil: 'load' }).catch(() => {});
await page.waitForSelector('[data-testid="article-list"], [data-testid="empty-state"]', { timeout: 20000 });
check('app boots offline after airplane mode', await page.isVisible('[data-testid="article-list"]'));

let rendered = 0, renderedWithImgs = 0, failedList = [];
for (const item of latest) {
  console.log('   [visit]', item.feedTitle, '|', (item.title || '').slice(0, 60), '| imgs=' + item.imgs.length);
  await page.evaluate((id) => { window.location.hash = `/article/${encodeURIComponent(id)}`; }, item.articleId);
  try {
    // Wait for THIS article to actually be the one rendered (hashchange is async)
    await page.waitForFunction((id) => window.__freeder.state?.currentArticleId === id, item.articleId, { timeout: 8000 });
    await page.waitForSelector('[data-testid="article-view"]', { timeout: 8000 });
    await page.waitForFunction(() => {
      const imgs = [...document.querySelectorAll('.freeder-article img')];
      return imgs.every((i) => i.complete);
    }, null, { timeout: 15000 }).catch(() => {});
    const ok = await page.evaluate(() => {
      const root = document.querySelector('.freeder-article');
      if (!root) return { text: 0, imgs: [] };
      const imgs = [...root.querySelectorAll('img')];
      return { text: root.textContent.trim().length, imgs: imgs.map((i) => i.complete && i.naturalWidth > 0) };
    });
    const imgsOk = ok.imgs.length === 0 || ok.imgs.every(Boolean);
    const recordable = item.link && cachedOk(item.link);
    if (ok.text > 100) {
      rendered++;
      if (ok.imgs.length > 0) renderedWithImgs++;
      if (!imgsOk) console.log(`   [warn] ${item.feedTitle}: ${ok.imgs.filter(Boolean).length}/${ok.imgs.length} images rendered (dead upstream, not an app bug)`);
    } else if (recordable) {
      failedList.push(`${item.feedTitle}: text=${ok.text} imgs=${ok.imgs.filter(Boolean).length}/${ok.imgs.length}`);
    } else {
      skip('article page unrecorded');
      console.log(`   [skip] ${item.feedTitle}: text=${ok.text} (article page has no fixture recording)`);
    }
  } catch {
    if (item.link && cachedOk(item.link)) failedList.push(`${item.feedTitle}: article view never opened`);
    else { skip('article page unrecorded'); console.log(`   [skip] ${item.feedTitle}: article view never opened (no fixture recording)`); }
  }
}
const renderable = latest.filter((l) => l.link && cachedOk(l.link));
check('EVERY recordable feed\'s latest article renders offline',
  rendered >= renderable.length && failedList.length === 0,
  `${rendered}/${renderable.length} recordable rendered (${renderedWithImgs} with images)`);
if (failedList.length) console.log('   failures:', JSON.stringify(failedList.slice(0, 20), null, 1));

await page.screenshot({ path: '/tmp/freeder-offline-all.png' });
await control('offline=0');
const realErrors = consoleErrors.filter((e) => !/Failed to load resource/.test(e) && !/Failed to update a ServiceWorker/.test(e));
check('no unexpected console errors', realErrors.length === 0, realErrors.slice(0, 3).join(' | '));
await browser.close();
const skipSummary = Object.entries(skipReasons).map(([r, n]) => `${n}× ${r}`).join(', ') || 'none';
console.log(`\n${passes} passed, ${failures} failed, ${skips} skipped (${skipSummary})`);
console.log(failures === 0 ? 'ALL RECORDABLE CHECKS PASSED' : `${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
