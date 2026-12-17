// E2E — the 100-new-articles-per-sync storage-pressure cap.
// Six feeds of 30 items each = 180 raw items (150 after the 25/feed parse cap).
// First sync must ingest AT MOST 100; a second full sync tops up the rest.
//   python3 src/test/proxy-server.py 8088 dist/ &
//   node src/test/test-e2e-article-cap.mjs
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
page.on('console', (m) => { if (m.text().includes('[DIAG')) console.log(m.text()); });

const state = () => page.evaluate(() => {
  const s = window.__freeder?.state;
  return s ? { articles: s.articles?.length, syncing: s.isSyncing, toast: s.toast,
    feeds: s.feeds?.map((f) => f.status) } : null;
});
const waitIdle = async () => {
  await page.waitForFunction(() => {
    const s = window.__freeder?.state;
    return s && !s.isSyncing && s.feeds.length > 0 && !s.feeds.some((f) => f.status === 'pending');
  }, null, { timeout: 120000 });
};

await page.goto(BASE + '/', { waitUntil: 'load', timeout: 30000 });
await page.waitForSelector('[data-testid="empty-state"]', { timeout: 15000 });
await page.click('[data-testid="open-settings"]');
await page.waitForSelector('[data-testid="settings-drawer"]');

// Import all 6 feeds in ONE OPML — the real first-import path: one apply,
// all feeds pending, a single sync burst over every feed.
const opml = `<?xml version="1.0"?>
<opml version="1.0"><body>
${['a', 'b', 'c', 'd', 'e', 'f'].map((t) => `  <outline text="big-${t}" xmlUrl="${BASE}/fixtures/feed-many-30-${t}.xml"/>`).join('\n')}
</body></opml>`;
await page.setInputFiles('[data-testid="import-opml-file"]', {
  name: 'feeds.opml', mimeType: 'text/xml', buffer: Buffer.from(opml),
});
await page.waitForTimeout(500);

const perFeed = () => page.evaluate(() => {
  const s = window.__freeder.state;
  const counts = {};
  for (const a of s.articles) {
    const tag = a.feedId.match(/feed-many-30-([a-f])/)?.[1] || '?';
    counts[tag] = (counts[tag] || 0) + 1;
  }
  return counts;
});

console.log('STEP 1: first sync — cap at the 100 MOST RECENT articles');
await waitIdle();
const afterFirst = await state();
check('first sync ingested at most 100 articles', afterFirst.articles <= 100, `articles=${afterFirst.articles}`);
check('first sync ingested exactly the 100-article budget', afterFirst.articles === 100, `articles=${afterFirst.articles}`);
check('batch-limit toast was shown', /100 most recent articles downloaded/.test(afterFirst.toast || ''), afterFirst.toast);
const dist1 = await perFeed();
console.log('   [per-feed]', JSON.stringify(dist1));
// Fixture dates: feed f newest (150-174d), e (120-144), d (90-114), c (60-84),
// b (30-54), a (0-24). Global newest-100 = 25 each from c, d, e, f; a and b
// get NOTHING — feed-order spending would have given a,b,c,d 25 each instead.
check('selection is by recency: newest 4 feeds got the articles',
  (dist1.a || 0) === 0 && (dist1.b || 0) === 0 && dist1.c === 25 && dist1.d === 25 && dist1.e === 25 && dist1.f === 25,
  JSON.stringify(dist1));

console.log('STEP 2: second full sync — older feeds top up');
await page.click('[data-testid="sync-now"]');
await waitIdle();
const afterSecond = await state();
check('second sync reached the full 150 (25/feed parse cap)',
  afterSecond.articles === 150, `articles=${afterSecond.articles}`);
const dist2 = await perFeed();
check('older feeds topped up on the second sync', dist2.a === 25 && dist2.b === 25, JSON.stringify(dist2));
check('no batch-limit toast on the topping sync',
  !/most recent articles downloaded/.test(afterSecond.toast || ''), afterSecond.toast);

await browser.close();
if (failures > 0) { console.error(`${failures} FAILURES`); process.exit(1); }
console.log('ALL CHECKS PASSED');
