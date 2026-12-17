// E2E — boot, fixtures sync, offline article reading with images (same-origin
// fixtures + __control__ offline = faithful airplane mode), notices, add/delete
// feed, gestures basics. Run with proxy-server.py serving dist/.
//   python3 src/test/proxy-server.py 8088 dist/ &
//   node src/test/test-e2e-basic.mjs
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
// Never leave the shared fixture server offline after a failed run
process.on('uncaughtException', (e) => {
  fetch(`${BASE}/__control__?offline=0`).finally(() => { console.error(e); process.exit(1); });
});

const browser = await chromium.launch({ headless: true, executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
const context = await browser.newContext({ serviceWorkers: 'allow', viewport: { width: 800, height: 1280 } });
await context.addInitScript((base) => {
  localStorage.setItem('freeder-test-img-prefix', `${base}/img-proxy/?url=`);
}, BASE);
const page = await context.newPage();
const consoleErrors = [];
page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
page.on('pageerror', (e) => consoleErrors.push(String(e)));

// ---------- STEP 1: boot + add fixture feeds ----------
console.log('STEP 1: boot, add fixture feeds via the settings drawer');
await page.goto(BASE + '/', { waitUntil: 'load', timeout: 30000 });
await page.waitForSelector('[data-testid="empty-state"]', { timeout: 15000 });

await page.click('[data-testid="open-settings"]');
await page.waitForSelector('[data-testid="settings-drawer"]');
for (const feed of ['feed-tech.xml', 'feed-comic.xml', 'feed-atom.xml', 'feed-stale.xml', 'feed-missing.xml']) {
  await page.fill('[data-testid="add-feed-input"]', `${BASE}/fixtures/${feed}`);
  await page.click('[data-testid="add-feed-btn"]');
  await page.waitForTimeout(300);
}
// feed-missing.xml does not exist -> must end up as an error notice, not a crash
await page.waitForSelector('[data-testid="notice-card"][data-kind="error"]', { timeout: 60000 });
check('missing feed surfaces as error notice with delete button',
  await page.locator('[data-testid="notice-card"][data-kind="error"]').count() === 1);
await page.waitForTimeout(1500); // let remaining sync finish

// ---------- STEP 2: statuses + notices ----------
console.log('STEP 2: feed statuses and stale notice');
await page.waitForFunction(() => {
  const kinds = [...document.querySelectorAll('[data-testid="notice-card"]')].map((n) => n.dataset.kind);
  return kinds.includes('stale') && kinds.filter((k) => k === 'error').length === 1;
}, null, { timeout: 30000 });
check('stale feed (>6mo silent) shows stale notice with delete',
  await page.locator('[data-testid="notice-card"][data-kind="stale"] [data-testid="notice-delete"]').count() === 1);

const cardCount = await page.locator('[data-testid="article-card"]').count();
check('articles from RSS2+Atom+comic feeds are listed', cardCount >= 5, `cards=${cardCount}`);

// ---------- STEP 3: verify images cached (membership, not logs) ----------
console.log('STEP 3: verify image cache membership');
await page.waitForFunction(() => {
  const el = document.querySelector('[data-testid="image-stats"]');
  return el && /cached/.test(el.textContent) && !/0 of 0/.test(el.textContent);
}, null, { timeout: 60000 });
const statsText = await page.locator('[data-testid="image-stats"]').innerText();
console.log('   [image-stats]', statsText);
check('image stats report caching activity', /\d+ of \d+ article images cached/.test(statsText));

const { present, missing } = await page.evaluate(async () => {
  const want = ['img-a7.png', 'img-comic.png', 'img-atom.png'].map((n) => `${location.origin}/img-proxy/?url=${encodeURIComponent(`${location.origin}/fixtures/${n}`)}`);
  const cached = new Set();
  for (const name of await caches.keys()) {
    if (!name.startsWith('freeder')) continue;
    const c = await caches.open(name);
    for (const req of await c.keys()) cached.add(req.url);
  }
  const present = want.filter((u) => [...cached].some((cu) => cu === u));
  return { present: present.length, missing: want.length - present.length };
});
check('fixture article images ARE in the Cache API (verified, not logged)', present === 3 && missing === 0,
  `present=${present} missing=${missing}`);

// ---------- STEP 4: airplane mode ----------
console.log('STEP 4: go offline (origin drops all connections) and reload');
await control('offline=1');
await page.reload({ waitUntil: 'load' }).catch(() => {});
await page.waitForSelector('[data-testid="article-card"]', { timeout: 15000 });
check('app boots fully offline from SW cache', true);

// ---------- STEP 5: read latest article with images offline ----------
console.log('STEP 5: open the newest article (comic feed) and verify its image renders');
await page.click('[data-testid="article-card"] >> nth=0');
await page.waitForSelector('[data-testid="article-view"]');
await page.waitForFunction(() => {
  const imgs = [...document.querySelectorAll('.freeder-article img')];
  return imgs.length > 0 && imgs.every((i) => i.complete && i.naturalWidth > 0);
}, null, { timeout: 15000 });
check('article images render offline (naturalWidth > 0)', true);
const imgCount = await page.locator('.freeder-article img').count();
check('the article actually contains images', imgCount >= 1, `imgs=${imgCount}`);

// iframe placeholder from the tech article (check on the tech article next)
await page.click('[data-testid="back-btn"]');
await page.waitForSelector('[data-testid="article-list"]');
const techCard = page.locator('[data-testid="article-card"]', { hasText: 'Tab A7 review' });
await techCard.click();
await page.waitForSelector('.freeder-omitted');
check('embedded iframe shows a "not cached for offline reading" placeholder', true);
const omits = await page.locator('.freeder-omitted').count();
check('placeholder is explicit about the missing content', omits >= 1, `omitted=${omits}`);
await page.click('[data-testid="back-btn"]');
await page.waitForSelector('[data-testid="article-list"]');

// ---------- STEP 6: back online, delete feed via notice ----------
console.log('STEP 6: restore network, delete a feed from its notice');
await control('offline=0');
await page.waitForTimeout(500);
const staleDelete = page.locator('[data-testid="notice-card"][data-kind="stale"] [data-testid="notice-delete"]');
await staleDelete.click();
await page.waitForTimeout(400);
check('delete feed removes its notice',
  await page.locator('[data-testid="notice-card"][data-kind="stale"]').count() === 0);
const remaining = await page.locator('[data-testid="article-card"]').count();
check('deleted stale feed leaves no articles behind', remaining === cardCount - 1, `${remaining} vs ${cardCount - 1}`);

// 2026-12-09: deletion must survive a reload — the deleted feed's articles
// used to resurrect from IndexedDB (the save-time diff sweep only removed
// rows written earlier in the same session; in-flight syncs could also
// re-merge them). Reload and assert the list is still exactly one card short.
await page.waitForTimeout(600); // let the debounced persist flush
await page.reload({ waitUntil: 'load' });
await page.waitForSelector('[data-testid="article-list"]');
await page.waitForTimeout(500);
const afterReload = await page.locator('[data-testid="article-card"]').count();
check('deleted feed stays deleted after reload (IDB sweep + orphan filter)',
  afterReload === cardCount - 1, `${afterReload} vs ${cardCount - 1}`);

// "Failed to load resource ... 503" is the intentional missing-feed fixture
// and the airplane-mode reload — network noise, not app errors.
const realErrors = consoleErrors.filter((e) =>
  !/Failed to load resource/.test(e)
  && !/Failed to update a ServiceWorker/.test(e));
check('no console errors during the whole journey',
  realErrors.length === 0, realErrors.slice(0, 3).join(' | '));

await page.screenshot({ path: '/tmp/freeder-basic-final.png' });
await browser.close();
console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
