// E2E — summary-fallback banner honesty + offline link guard (SMBC bug).
// Comic-style feeds put the whole content (image included) in the RSS
// description; when full-article fetch fails (here: offline at sync time)
// the app must NOT claim "only the summary was available", and tapping the
// image's link wrapper must not launch a dead browser intent.
//   python3 src/test/proxy-server.py 8088 dist/ &
//   node src/test/test-e2e-summary.mjs
import { chromium } from 'playwright';

const BASE = process.argv[2] || 'http://127.0.0.1:8088';
let failures = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
};

const browser = await chromium.launch({ headless: true, executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
const context = await browser.newContext({ serviceWorkers: 'allow', viewport: { width: 800, height: 1280 } });
const page = await context.newPage();
page.on('pageerror', (e) => console.log('[pageerror]', String(e)));

// The fixture feed's items point at DEAD article pages (404): the feed parses,
// full-content fetch fails -> contentStatus 'failed' -> summary path. No
// offline games needed — deterministic.
await page.goto(BASE + '/', { waitUntil: 'load' });
await page.waitForSelector('[data-testid="empty-state"]', { timeout: 15000 });
await page.click('[data-testid="open-settings"]');
await page.waitForSelector('[data-testid="settings-drawer"]');
await page.fill('[data-testid="add-feed-input"]', `${BASE}/fixtures/feed-linked-dead.xml`);
await page.click('[data-testid="add-feed-btn"]');
await page.waitForFunction(() => {
  const s = window.__freeder?.state;
  return s && !s.isSyncing && s.feeds.length >= 1 && !s.feeds.some((f) => f.status === 'pending');
}, null, { timeout: 60000 });
await page.click('[data-testid="close-settings"]');

const openArticle = async (title) => {
  await page.evaluate((t) => {
    const s = window.__freeder.state;
    const a = s.articles.find((x) => x.title === t);
    window.location.hash = `/article/${encodeURIComponent(a.id)}`;
  }, title);
  await page.waitForFunction((t) => {
    const s = window.__freeder.state;
    const a = s.articles.find((x) => x.title === t);
    return s.currentArticleId === a.id;
  }, title, { timeout: 8000 });
  await page.waitForSelector('[data-testid="article-view"]');
};

console.log('STEP 1: rich summary (image) — NO banner');
await openArticle('Linked Comic Strip');
check('summary-banner hidden for image-bearing summary',
  await page.locator('[data-testid="summary-banner"]').count() === 0);

console.log('STEP 2: thin summary — banner shows');
await page.evaluate(() => { window.location.hash = '/'; });
await page.waitForSelector('[data-testid="article-list"]');
await openArticle('Thin Summary Note');
check('summary-banner shown for thin summary',
  await page.locator('[data-testid="summary-banner"]').count() === 1);

console.log('STEP 3: offline link tap -> toast, no navigation');
await page.evaluate(() => { window.location.hash = '/'; });
await page.waitForSelector('[data-testid="article-list"]');
await openArticle('Linked Comic Strip');
await context.setOffline(true);
await page.evaluate(() => {
  const a = document.querySelector('.freeder-article a');
  a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
});
await page.waitForTimeout(300);
const toast = await page.evaluate(() => window.__freeder.state.toast);
check('offline link click shows toast', /offline/i.test(toast || ''), toast);
check('link click did not navigate', page.url().startsWith(BASE));
await context.setOffline(false);

console.log('STEP 4: offline "open original" -> toast');
await context.setOffline(true);
await page.click('[data-testid="open-original"]');
await page.waitForTimeout(300);
const toast2 = await page.evaluate(() => window.__freeder.state.toast);
check('open-original offline shows toast', /offline/i.test(toast2 || ''), toast2);
await context.setOffline(false);

await browser.close();
if (failures > 0) { console.error(`${failures} FAILURES`); process.exit(1); }
console.log('ALL CHECKS PASSED');
