// E2E — 2026-12-05 backlog item 3: tapping a feed name in the sidebar
// (settings drawer feed list) filters the article list to that feed; tapping
// it again removes the filter. A filter bar above the list shows the active
// filter and offers a clear button.
import { chromium } from 'playwright';

const BASE = process.argv[2] || 'http://127.0.0.1:8088';
const FEED_A = `${BASE}/fixtures/feed-many-5-a.xml`;
const FEED_B = `${BASE}/fixtures/feed-many-5-b.xml`;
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
await page.waitForSelector('[data-testid="empty-state"]', { timeout: 15000 });

for (const url of [FEED_A, FEED_B]) {
  await page.click('[data-testid="open-settings"]');
  await page.fill('[data-testid="add-feed-input"]', url);
  await page.click('[data-testid="add-feed-btn"]');
  await page.waitForTimeout(3500); // let the sync settle
  await page.click('[data-testid="close-settings"]');
  await page.waitForTimeout(300);
}

const cardsAll = await page.locator('[data-testid="article-card"]').count();
check('two feeds synced, all cards shown', cardsAll === 10, `cards=${cardsAll}`);
check('no filter bar initially', (await page.locator('[data-testid="feed-filter-bar"]').count()) === 0);

// tap feed A in the sidebar -> list filters to feed A, drawer closes
await page.click('[data-testid="open-settings"]');
await page.click(`li[data-feed-id="${FEED_A}"] [data-testid="feed-filter-btn"]`);
await page.waitForTimeout(400);
check('drawer closes on selection', (await page.locator('[data-testid="settings-drawer"]').count()) === 0);
const cardsA = await page.locator('[data-testid="article-card"]').count();
check('list filtered to feed A (5 cards)', cardsA === 5, `cards=${cardsA}`);
const barText = await page.locator('[data-testid="feed-filter-bar"]').textContent();
check('filter bar shows the active feed', (barText || '').includes('Big Fixture'), barText);

// cards must all belong to feed A — check via the drawer later; here verify
// the visible set changed versus unfiltered by tapping feed B next.

// reopen the sidebar, tap feed B -> filter switches to feed B
await page.click('[data-testid="open-settings"]');
await page.click(`li[data-feed-id="${FEED_B}"] [data-testid="feed-filter-btn"]`);
await page.waitForTimeout(400);
const cardsB = await page.locator('[data-testid="article-card"]').count();
check('tapping feed B switches the filter', cardsB === 5, `cards=${cardsB}`);

// the drawer lists feed B as active (highlighted) now
await page.click('[data-testid="open-settings"]');
const bActive = await page.locator(`li[data-feed-id="${FEED_B}"] .feed-status-item.active`).count();
const aActive = await page.locator(`li[data-feed-id="${FEED_A}"] .feed-status-item.active`).count();
check('sidebar highlights the active feed', bActive === 1 && aActive === 0, `b=${bActive} a=${aActive}`);

// tap feed B again -> filter removed, all cards back
await page.click(`li[data-feed-id="${FEED_B}"] [data-testid="feed-filter-btn"]`);
await page.waitForTimeout(400);
const cardsBack = await page.locator('[data-testid="article-card"]').count();
check('tapping the same feed again clears the filter', cardsBack === 10, `cards=${cardsBack}`);
check('filter bar gone after clearing', (await page.locator('[data-testid="feed-filter-bar"]').count()) === 0);

// re-select feed A — the drawer is still open from the previous step, so tap
// feed A directly (selection closes the drawer per design)
await page.click(`li[data-feed-id="${FEED_A}"] [data-testid="feed-filter-btn"]`);
await page.waitForTimeout(300);
check('re-select closes the still-open drawer',
  (await page.locator('[data-testid="settings-drawer"]').count()) === 0);
await page.click('[data-testid="clear-feed-filter"]');
await page.waitForTimeout(300);
const cardsX = await page.locator('[data-testid="article-card"]').count();
check('filter bar X clears the filter', cardsX === 10, `cards=${cardsX}`);

await browser.close();
console.log(failures === 0 ? 'ALL CHECKS PASSED' : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
