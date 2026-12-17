// E2E — proxied feed fetches must not be served from the wrong cache entry.
// Regression for 2026-11-28: the SW's ignoreSearch serving fallback matched
// ANY cached /feed-proxy/ entry regardless of ?url=, so after the first feed
// cached, every other feed got the first feed's content (all feeds showed the
// same articles — "duplicate articles"). ignoreSearch is image-only now.
//   python3 src/test/proxy-server.py 8088 dist/ &
//   node src/test/test-e2e-proxy-cache.mjs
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

const feedUrl = (name) => `${BASE}/feed-proxy/?url=${encodeURIComponent(`${BASE}/fixtures/${name}`)}`;

await page.goto(BASE + '/', { waitUntil: 'load', timeout: 30000 });
await page.waitForSelector('[data-testid="empty-state"]', { timeout: 15000 });
// Make sure the service worker controls the page before any feed fetch
await page.waitForFunction(() => navigator.serviceWorker?.controller != null, null, { timeout: 30000 });

await page.click('[data-testid="open-settings"]');
await page.waitForSelector('[data-testid="settings-drawer"]');
// Both feeds go THROUGH the proxy (query-string-keyed), distinct targets
await page.fill('[data-testid="add-feed-input"]', feedUrl('feed-tech.xml'));
await page.click('[data-testid="add-feed-btn"]');
await page.waitForTimeout(400);
await page.fill('[data-testid="add-feed-input"]', feedUrl('feed-comic.xml'));
await page.click('[data-testid="add-feed-btn"]');

await page.waitForFunction(() => {
  const s = window.__freeder && window.__freeder.state;
  return s && !s.isSyncing && s.feeds.length === 2 && !s.feeds.some((f) => f.status === 'pending');
}, null, { timeout: 60000 });

const result = await page.evaluate(() => {
  const s = window.__freeder.state;
  return {
    feedTitles: s.feeds.map((f) => f.title),
    feedIds: s.feeds.map((f) => f.id),
    articles: s.articles.map((a) => `${a.feedId.slice(0, 60)} :: ${a.title}`),
  };
});
console.log('   [feeds]', JSON.stringify(result.feedTitles));
check('proxied feeds keep distinct identities', result.feedIds[0] !== result.feedIds[1]);
check('first feed is the tech fixture', result.feedTitles[0] === 'Tech Daily Fixture', result.feedTitles[0]);
check('second feed is the comic fixture (not served tech content)',
  result.feedTitles[1] === 'Comic Fixture', result.feedTitles[1]);
check('no duplicate article titles across the two feeds',
  new Set(result.articles.map((x) => x.split(' :: ')[1])).size === result.articles.length,
  JSON.stringify(result.articles));

await browser.close();
if (failures > 0) { console.error(`${failures} FAILURES`); process.exit(1); }
console.log('ALL CHECKS PASSED');
