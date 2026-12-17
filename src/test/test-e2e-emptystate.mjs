// E2E — 2026-12-07 backlog item 2: empty-state screens.
// Onboarding ("No articles yet" + OPML/proxy pitch) shows ONLY while setup is
// incomplete — no feeds OR no proxy. Once feeds+proxy exist, an empty visible
// list (nothing unread, read filter on) shows a serene "all caught up" screen
// with an image. Selection logic is props.emptyState from getProps; this
// suite verifies the rendered screens.
//   python3 src/test/proxy-server.py 8088 dist/ &
//   node src/test/test-e2e-emptystate.mjs
import { chromium } from 'playwright';

const BASE = process.argv[2] || 'http://127.0.0.1:8088';
const FEED = `${BASE}/fixtures/feed-many-5-a.xml`;
let failures = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
};
process.on('uncaughtException', (e) => { console.error(e); process.exit(1); });

const browser = await chromium.launch({ headless: true, executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
const context = await browser.newContext({ serviceWorkers: 'allow', viewport: { width: 800, height: 1280 } });
const page = await context.newPage();
page.on('pageerror', (e) => console.log('[pageerror]', e.message));

await page.goto(BASE + '/', { waitUntil: 'load' });

console.log('STEP 1: fresh install (no feeds, no proxy) -> onboarding');
await page.waitForSelector('[data-testid="empty-state"]', { timeout: 15000 });
check('onboarding screen shows', (await page.locator('[data-testid="empty-state"]').count()) === 1);
check('all-caught-up NOT shown', (await page.locator('[data-testid="all-caught-up"]').count()) === 0);

console.log('STEP 2: add a feed (still no proxy) and read everything -> still onboarding');
await page.click('[data-testid="open-settings"]');
await page.fill('[data-testid="add-feed-input"]', FEED);
await page.click('[data-testid="add-feed-btn"]');
await page.waitForFunction((u) => {
  const s = window.__freeder?.state;
  return s && !s.isSyncing && s.feeds.some((f) => f.url === u && f.status === 'ok');
}, FEED, { timeout: 60000 });
check('feed synced, cards shown', (await page.locator('[data-testid="article-card"]').count()) === 5);
// mark everything read through the real handler path (same as the UI button)
await page.evaluate(() => {
  const s = window.__freeder.state;
  for (const a of s.articles) window.__freeder.getHandler('onMarkArticleRead', a.id);
});
await page.click('[data-testid="close-settings"]');
await page.click('[data-testid="toggle-show-read"]'); // hide read -> empty visible list
await page.waitForTimeout(400);
check('feeds-but-no-proxy still shows onboarding',
  (await page.locator('[data-testid="empty-state"]').count()) === 1);
check('feeds-but-no-proxy does NOT show all-caught-up',
  (await page.locator('[data-testid="all-caught-up"]').count()) === 0);

console.log('STEP 3: set a proxy -> same empty list now shows "all caught up" with the image');
await page.click('[data-testid="open-settings"]');
await page.fill('[data-testid="proxy-input"]', `${BASE}/feed-proxy/?url=`);
await page.click('[data-testid="proxy-save"]');
await page.click('[data-testid="close-settings"]');
await page.waitForTimeout(400);
check('onboarding gone after proxy set', (await page.locator('[data-testid="empty-state"]').count()) === 0);
await page.waitForSelector('[data-testid="all-caught-up"]', { timeout: 8000 });
const imgOk = await page.evaluate(() => {
  const img = document.querySelector('[data-testid="all-caught-up"] img');
  return !!img && img.complete && img.naturalWidth > 0;
});
check('caught-up image loaded', imgOk);
const caughtText = await page.locator('[data-testid="all-caught-up"]').textContent();
check('caught-up screen has the title', /All caught up/i.test(caughtText || ''), caughtText);

console.log('STEP 4: back to unread -> list returns, no empty screen');
await page.click('[data-testid="toggle-show-read"]'); // show read again
await page.waitForTimeout(400);
check('cards back with read shown', (await page.locator('[data-testid="article-card"]').count()) === 5);
check('no empty screen with visible articles',
  (await page.locator('[data-testid="empty-state"]').count()) === 0
  && (await page.locator('[data-testid="all-caught-up"]').count()) === 0);

await browser.close();
if (failures > 0) { console.error(`${failures} FAILURES`); process.exit(1); }
console.log('ALL CHECKS PASSED');
