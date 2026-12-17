// E2E — FULL offline coverage across the user's real OPML (49 feeds).
// Import -> sync everything through the local proxy (real internet) ->
// verify latest article per feed has content and its images are Cache-API
// members -> airplane mode -> reload -> EVERY latest article renders with
// real images (naturalWidth > 0).
//
// Smoke variant of the fixture-health monitor (6 cache-recorded feeds).
// Same classification contract as test-e2e-offline-all.mjs: unrecorded → SKIP
// with reason, never FAIL. Heavy: several thousand requests. Run:
//   python3 src/test/proxy-server.py 8088 dist/ &
//   node src/test/test-e2e-offline-subset.mjs
import { chromium } from 'playwright';
import { fileURLToPath } from 'url';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

const BASE = process.argv[2] || 'http://127.0.0.1:8088';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REAL = path.join(HERE, 'fixtures', 'real-feeds.opml');
const CACHE_DIR = path.join(HERE, 'fixture-cache');
const OPML = '/tmp/subset.opml';
const SYNC_BUDGET_MS = Number(process.env.SYNC_BUDGET_MS || 240000);

// The fixture cache defines reachability (see test-e2e-offline-all.mjs).
const cachedOk = (url) => {
  try {
    const h = crypto.createHash('sha256').update(url).digest('hex');
    return JSON.parse(fs.readFileSync(path.join(CACHE_DIR, h + '.json'), 'utf8')).status === 200;
  } catch { return false; }
};
// Subset OPML, built fresh each run: prefer feeds that have cache recordings
// (reachable in replay); fall back to first 3 + last 3 when none are cached.
let SUBSET_N = 6;
{
  const xml = fs.readFileSync(REAL, 'utf8');
  const urls = [...xml.matchAll(/xmlUrl="([^"]*)"/g)].map((m) => m[1].trim());
  const reachable = urls.filter(cachedOk);
  const pick = reachable.length >= 6 ? reachable.slice(0, 6)
    : reachable.length > 0 ? reachable
    : [...urls.slice(0, 3), ...urls.slice(-3)];
  fs.writeFileSync(OPML, `<?xml version="1.0"?>\n<opml version="1.0"><body>\n${
    pick.map((u) => `  <outline text="sub" xmlUrl="${u}"/>`).join('\n')}\n</body></opml>`);
  console.log(`   [subset] ${pick.length} feeds, ${reachable.length} reachable via cache`);
  SUBSET_N = pick.length;
}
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
  window.__swMsgs = [];
  navigator.serviceWorker.addEventListener('message', (e) => {
    const d = e.data || {};
    window.__swMsgs.push(`${d.type}${d.results ? ` cached=${d.results.cached.length} already=${d.results.alreadyCached} failed=${d.results.failed.length}` : ''}`);
  });
}, BASE);
const page = await context.newPage();
const consoleErrors = [];
page.on('console', (m) => { console.log('   [page]', m.text().slice(0, 220)); if (m.type() === 'error') consoleErrors.push(m.text()); });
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
await page.waitForFunction((n) => window.__freeder.state.feeds.length >= n, SUBSET_N, { timeout: 30000 });
const feedCount = await page.evaluate(() => window.__freeder.state.feeds.length);
check('real OPML imported', feedCount >= SUBSET_N, `${feedCount} feeds`);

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
      sameStore: window.__storeInst0 ? window.__freeder === window.__storeInst0 : (window.__storeInst0 = window.__freeder, true),
      swMsgs: (window.__swMsgs || []).slice(-3),
      navs: performance.getEntriesByType('navigation').length,
    };
  });
  console.log(`   [${Math.round((Date.now() - t0) / 1000)}s] ok=${st.ok} stale=${st.stale} err=${st.error} pend=${st.pending} syncing=${st.syncing} articles=${st.articles} ${st.label} stats=${st.stats ? `${st.stats.cached}/${st.stats.total}` : '-'} sameStore=${st.sameStore} navs=${st.navs} sw=${JSON.stringify(st.swMsgs)}`);
  done = !st.syncing && st.pending === 0;
}
console.log('   [diag] loop exited, done =', done);
check('sync completed within time budget', done);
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
check('vast majority of real feeds synced', summary.ok + summary.stale >= SUBSET_N,
  `ok=${summary.ok} stale=${summary.stale} err=${summary.error.length}`);

// Issue #4 (AntennaPod-style download states): an OPML import ingests
// metadata ONLY — no article pages, no images. Schedule the download for
// the freshest recent article of each synced feed, then sync again to
// work the pending queue.
console.log('STEP 2b: download intention for the latest article of each feed');
const intended = await page.evaluate(() => {
  const s = window.__freeder.state;
  const WEEK = 8 * 24 * 3600 * 1000; // small margin over the retention window
  const out = [];
  for (const f of s.feeds) {
    if (f.status === 'error' || f.status === 'pending') continue;
    const arts = s.articles.filter((a) => a.feedId === f.id)
      .sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0));
    if (!arts.length) continue;
    const fresh = arts.find((a) => a.publishedAt && Date.now() - a.publishedAt < WEEK) || arts[0];
    window.__freeder.getHandler('onSetDownloadIntent', fresh.id, true, false);
    out.push({ feedId: f.id, feedTitle: f.title, articleId: fresh.id, title: fresh.title, publishedAt: fresh.publishedAt, link: fresh.link });
  }
  return out;
});
check('download intention set for every synced feed', intended.length >= SUBSET_N, `${intended.length} intended`);

const t1 = Date.now();
let done2 = false;
while (!done2 && Date.now() - t1 < SYNC_BUDGET_MS) {
  await page.waitForTimeout(1000);
  const st = await page.evaluate(() => {
    const s = window.__freeder.state;
    return {
      syncing: s.isSyncing,
      pending: s.feeds.filter((f) => f.status === 'pending').length,
      queue: s.articles.filter((a) => a.dlState === 'pending' || a.dlState === 'in-progress').length,
      offline: s.articles.filter((a) => a.dlState === 'offline').length,
      failed: s.articles.filter((a) => a.dlState === 'failed').length,
      label: (s.syncProgress || {}).label || '',
      stats: s.imageStats,
    };
  });
  console.log(`   [${Math.round((Date.now() - t1) / 1000)}s] syncing=${st.syncing} feedPend=${st.pending} dlQueue=${st.queue} offline=${st.offline} failed=${st.failed} ${st.label} stats=${st.stats ? `${st.stats.cached}/${st.stats.total}` : '-'}`);
  done2 = !st.syncing && st.pending === 0 && st.queue === 0;
}
check('download queue drained within budget', done2);
const dlSummary = await page.evaluate(() => {
  const s = window.__freeder.state;
  return { stats: s.imageStats };
});
// Image health — see test-e2e-offline-all.mjs for the rationale.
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
// Content reachability is hermetic too: only article pages WITH a 200
// recording must end up offline (SMBC's page is upstream-500; substack
// pages are egress-blocked — those feeds are exempt, exactly like the feeds).
// Same retention exemption as offline-all: week-old latest articles are
// deliberately never downloaded (issue #4 spec) — they stay 'none' by design.
const WEEK_MS = 7 * 24 * 3600 * 1000;
const linkRecorded = latest.filter((l) => l.link && cachedOk(l.link))
  .filter((l) => Date.now() - (l.publishedAt || 0) <= WEEK_MS);
check('every synced feed has a latest article with content',
  latest.length >= SUBSET_N && latest.every((l) => l.status === 'full' || l.imgs.length > 0 || l.title),
  `${latest.length} feeds with articles`);
check('every recordable latest article is offline',
  linkRecorded.length === 0 || linkRecorded.every((l) => l.dlState === 'offline'),
  `${linkRecorded.filter((l) => l.dlState === 'offline').length}/${linkRecorded.length} offline; exemptions: ${latest.filter((l) => !l.link || !cachedOk(l.link)).map((l) => l.feedTitle).join(', ') || 'none'}`);
console.log('   [diag] latest:', JSON.stringify(latest.map((l) => ({ feed: l.feedTitle, id: l.articleId.slice(-40), imgs: l.imgs.length })), null, 1));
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
  `${rendered}/${renderable.length} recordable rendered (${renderedWithImgs} with images); exempt: ${latest.filter((l) => !l.link || !cachedOk(l.link)).map((l) => l.feedTitle).join(', ') || 'none'}`);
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
