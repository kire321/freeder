// E2E — 2026-12-04 cache-quota fix:
//   1. Caching is OPT-IN only: browsing (list thumbnails, article views of
//      non-downloaded articles) must never write to the cache.
//   2. Only download-intended ('offline') articles get images cached; the
//      9-days-old fixture article is past the retention window → 'none'.
//   3. Feed sync responses are never cached (stale-feed hazard + MBs each).
//   4. Over-budget devices evict OLDEST article sets until back under budget
//      (budget overridable via localStorage freeder-test-img-budget, read
//      live by the sync engine); a prune removes everything outside the
//      persisted keep-set.
//   5. Cached images still render offline.
// Uses feed-budget.xml (4 articles × ~28KB noisy PNG, one per article).
// Budget arithmetic is RELATIVE to the usage measured just before each sync:
// images are ~28KB each, so "-30KB" evicts exactly two of three, "-100KB"
// evicts everything — deterministic regardless of IndexedDB growth.
// Run with proxy-server.py serving dist/:
//   python3 src/test/proxy-server.py 8088 dist/ &
//   node src/test/test-e2e-cache.mjs
import { chromium } from 'playwright';

const BASE = process.argv[2] || 'http://127.0.0.1:8088';
let failures = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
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

const imgUrl = (n) => `${BASE}/img-proxy/?url=${encodeURIComponent(`${BASE}/fixtures/img-big${n}.png`)}`;
const cachedUrls = () => page.evaluate(async () => {
  const out = new Set();
  for (const name of await caches.keys()) {
    if (!name.startsWith('freeder')) continue;
    const c = await caches.open(name);
    for (const req of await c.keys()) out.add(req.url);
  }
  return [...out];
});
// The app budgets on MEASURED image bytes (state.imageSizes), not
// navigator.storage.estimate() — deletions don't shrink the estimate
// promptly in headless Chromium (observed 2026-12-04).
const trackedBytes = () => page.evaluate(() => {
  const sizes = window.__freeder.state.imageSizes || {};
  return Object.values(sizes).reduce((a, b) => a + b, 0);
});
const setBudget = (bytes) => page.evaluate((b) => localStorage.setItem('freeder-test-img-budget', String(Math.round(b))), bytes);
const clearBudget = () => page.evaluate(() => localStorage.removeItem('freeder-test-img-budget'));
const triggerSync = async () => {
  await page.evaluate(() => window.__freeder.getHandler('onSyncFeeds'));
  await page.waitForFunction(() => !window.__freeder.state.isSyncing, null, { timeout: 120000 });
};
// image-stats lives in the settings drawer, which mounts only while open.
const statsText = async () => {
  await page.click('[data-testid="open-settings"]');
  await page.waitForSelector('[data-testid="image-stats"]', { timeout: 10000 });
  const t = await page.locator('[data-testid="image-stats"]').innerText();
  await page.click('[data-testid="close-settings"]');
  await page.waitForSelector('[data-testid="settings-drawer"]', { state: 'detached', timeout: 10000 });
  return t;
};
const stateOf = (title) => page.evaluate((t) => {
  const a = window.__freeder.state.articles.find((x) => x.title === t);
  return a ? { dlState: a.dlState, keep: (window.__freeder.state.keepUrls || []).length } : null;
}, title);

// ---------- STEP 1: boot + add fixture feed, sync at the default budget -----
console.log('STEP 1: boot, add feed-budget.xml, sync (default budget)');
await page.goto(BASE + '/', { waitUntil: 'load', timeout: 30000 });
await page.waitForSelector('[data-testid="empty-state"]', { timeout: 15000 });
await page.waitForTimeout(1500); // boot prune + SW settle
await page.click('[data-testid="open-settings"]');
await page.waitForSelector('[data-testid="settings-drawer"]');
await page.fill('[data-testid="add-feed-input"]', `${BASE}/fixtures/feed-budget.xml`);
await page.click('[data-testid="add-feed-btn"]');
await page.waitForTimeout(500);
await page.click('[data-testid="close-settings"]');
await page.waitForFunction(() => !window.__freeder.state.isSyncing, null, { timeout: 120000 });
// Second sync: the ancient (9d) article is download-pruned to 'none' after the
// first sync's prefetch, so steady state has exactly 3 offline articles.
await triggerSync();

let text = await statsText();
console.log('   [image-stats]', text);
check('three offline articles cached (3 of 3)', /(^|\D)3 of 3\b/.test(text), text);
check('ancient article has no download intent (dlState none)',
  (await stateOf('Budget Ancient'))?.dlState === 'none');
check('keep-set persisted with three URLs', (await stateOf('Budget Newest'))?.keep === 3);
let urls = await cachedUrls();
check('images 1-3 cached', urls.includes(imgUrl(1)) && urls.includes(imgUrl(2)) && urls.includes(imgUrl(3)));
check('none-article image NOT cached (no preview caching)', !urls.includes(imgUrl(4)));
check('no feed responses cached at all', !urls.some((u) => u.includes('/feed-proxy/')),
  `${urls.filter((u) => u.includes('/feed-proxy/')).length} feed entries`);

// ---------- STEP 2: browsing must not cache anything ----------
console.log('STEP 2: open uncached/none articles online — viewing must not write to cache');
for (const title of ['Budget Mid', 'Budget Ancient']) {
  await page.evaluate((t) => {
    const a = window.__freeder.state.articles.find((x) => x.title === t);
    window.location.hash = `/article/${encodeURIComponent(a.id)}`;
  }, title);
  await page.waitForFunction((t) => {
    const a = window.__freeder.state.articles.find((x) => x.title === t);
    return window.__freeder.state.currentArticleId === a.id;
  }, title, { timeout: 8000 });
  await page.waitForFunction(() => {
    const imgs = [...document.querySelectorAll('.freeder-article img')];
    return imgs.length > 0 && imgs.every((i) => i.complete && i.naturalWidth > 0);
  }, null, { timeout: 15000 });
}
await page.evaluate(() => { window.location.hash = ''; });
await page.waitForSelector('[data-testid="article-list"]', { timeout: 8000 });
// scroll the list so every lazy card thumb loads through the SW
await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
await page.waitForTimeout(1000);
urls = await cachedUrls();
check('viewing articles + scrolling the list cached NOTHING new',
  urls.includes(imgUrl(1)) && urls.includes(imgUrl(2)) && urls.includes(imgUrl(3)) && !urls.includes(imgUrl(4)),
  `${urls.length} entries`);

// ---------- STEP 3: shrink budget by ~30KB — evict exactly the two oldest ---
console.log('STEP 3: budget = tracked - 30KB — oldest-first eviction leaves the newest');
const beforeShrink = await trackedBytes();
console.log(`   [tracked image bytes] ${beforeShrink}`);
await setBudget(beforeShrink - 30000);
await triggerSync();
text = await statsText();
console.log('   [image-stats]', text);
check('eviction leaves the newest article (1 of 1)', /(^|\D)1 of 1\b/.test(text), text);
urls = await cachedUrls();
check('oldest two images evicted', !urls.includes(imgUrl(2)) && !urls.includes(imgUrl(3)));
check('newest image survives', urls.includes(imgUrl(1)));
check('keep-set persisted with one URL', (await stateOf('Budget Newest'))?.keep === 1);
const afterShrink = await trackedBytes();
check('tracked image bytes dropped by at least one image size', beforeShrink - afterShrink > 20000,
  `${beforeShrink} -> ${afterShrink}`);

// ---------- STEP 4: shrink below zero remaining — cache empties ------------
console.log('STEP 4: budget = tracked - 100KB — everything evicted and pruned');
const beforeEmpty = await trackedBytes();
await setBudget(beforeEmpty - 100000);
await triggerSync();
text = await statsText();
console.log('   [image-stats]', text);
check('extreme budget empties the image cache (0 of 0)', /(^|\D)0 of 0\b/.test(text), text);
urls = await cachedUrls();
check('no images cached at all', !urls.some((u) => u.includes('/img-proxy/')),
  urls.filter((u) => u.includes('/img-proxy/')).join(', '));
// 2026-12-16+: build output is FLAT (assetsDir: '' for OTA) — hashed JS/CSS
// bundles live at the scope root, not under /assets/.
check('app-shell assets still cached (prune keeps them)',
  urls.some((u) => /\/app-[A-Za-z0-9_-]+\.js$/.test(u)) && urls.some((u) => u.endsWith('manifest.json')));

// ---------- STEP 5: restore budget — self-healing re-cache -----------------
console.log('STEP 5: clear budget override — next sync re-caches all three');
await clearBudget();
await triggerSync();
text = await statsText();
console.log('   [image-stats]', text);
check('all three images re-cached (3 of 3)', /(^|\D)3 of 3\b/.test(text), text);
urls = await cachedUrls();
check('images 1-3 back in cache', urls.includes(imgUrl(1)) && urls.includes(imgUrl(2)) && urls.includes(imgUrl(3)));
check('none-article image still not cached', !urls.includes(imgUrl(4)));

// ---------- STEP 6: offline render from the cache ---------------------------
console.log('STEP 6: airplane mode + reload — newest article image renders offline');
await control('offline=1');
await page.reload({ waitUntil: 'load' }).catch(() => {});
await page.waitForSelector('[data-testid="article-card"]', { timeout: 15000 });
await page.evaluate(() => {
  const a = window.__freeder.state.articles.find((x) => x.title === 'Budget Newest');
  window.location.hash = `/article/${encodeURIComponent(a.id)}`;
});
await page.waitForFunction(() => {
  const imgs = [...document.querySelectorAll('.freeder-article img')];
  return imgs.length > 0 && imgs.every((i) => i.complete && i.naturalWidth > 0);
}, null, { timeout: 15000 });
check('cached image renders offline (naturalWidth > 0)', true);
await control('offline=0');

await browser.close();
console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
