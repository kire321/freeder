// E2E — 2026-12-07 backlog item 3: per-feed skip phrases.
// LONG-PRESS a feed name in the sidebar -> modal to set a phrase. Matching
// titles (case-insensitive) are marked read and never download: applied to
// EXISTING unread articles on first set (sweep) and to every sync ingest.
//   python3 src/test/proxy-server.py 8088 dist/ &
//   node src/test/test-e2e-skipphrase.mjs
import { chromium } from 'playwright';

const BASE = process.argv[2] || 'http://127.0.0.1:8088';
const FEED_A = `${BASE}/fixtures/feed-skip.xml`;
const FEED_B = `${BASE}/fixtures/feed-skip-b.xml`;
let failures = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
};
process.on('uncaughtException', (e) => { console.error(e); process.exit(1); });

const browser = await chromium.launch({ headless: true, executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
const context = await browser.newContext({ serviceWorkers: 'allow', hasTouch: true, viewport: { width: 800, height: 1280 } });
// Deterministic navigator.onLine across reloads (same gotcha as
// test-e2e-offline-sync.mjs); this suite stays in one document, but the flag
// keeps goOffline/goOnline honest if a reload is ever added.
await context.addInitScript(() => {
  Object.defineProperty(window.navigator, 'onLine', {
    get: () => localStorage.getItem('freeder-test-offline') !== '1',
    configurable: true,
  });
});
const page = await context.newPage();
page.on('pageerror', (e) => console.log('[pageerror]', e.message));

const goOffline = async () => {
  await page.evaluate(() => localStorage.setItem('freeder-test-offline', '1'));
  await context.setOffline(true);
};
const goOnline = async () => {
  await page.evaluate(() => localStorage.removeItem('freeder-test-offline'));
  await context.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
};
// Article fields by feed URL + title fragment, straight from app state.
const art = (feedUrl, frag) => page.evaluate(([u, f]) => {
  const a = window.__freeder.state.articles.find((x) => x.feedId === u && x.title.includes(f));
  return a ? { read: a.read, dlState: a.dlState } : null;
}, [feedUrl, frag]);
const longPressFeedRow = async (feedUrl) => {
  const row = page.locator(`li[data-feed-id="${feedUrl}"] [data-testid="feed-filter-btn"]`);
  const box = await row.boundingBox();
  const x = box.x + box.width / 2;
  const y = box.y + Math.min(box.height / 2, 20);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  await page.waitForTimeout(650); // past the 500ms long-press timer
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + 2, y: y + 2 }] });
  await page.waitForTimeout(50);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
};

await page.goto(BASE + '/', { waitUntil: 'load' });
await page.waitForSelector('[data-testid="empty-state"]', { timeout: 15000 });

console.log('STEP 1: phrase set BEFORE first sync -> ingest skip');
await goOffline();
await page.click('[data-testid="open-settings"]');
await page.fill('[data-testid="add-feed-input"]', FEED_A);
await page.click('[data-testid="add-feed-btn"]');
await page.waitForTimeout(800);
// Long-press the feed row -> modal
await longPressFeedRow(FEED_A);
await page.waitForSelector('[data-testid="skip-phrase-input"]', { timeout: 8000 });
check('long-press opens the skip-phrase modal', true);
const modalText = await page.locator('[data-testid="skip-phrase-overlay"]').textContent();
// The feed was added offline and hasn't synced yet, so its title IS the URL.
check('modal names the feed', new RegExp(`Skip phrase — ${FEED_A.replace(/[.?]/g, '\\$&')}`).test(modalText || ''), modalText.slice(0, 60));
await page.fill('[data-testid="skip-phrase-input"]', 'sponsored');
await page.click('[data-testid="skip-phrase-save"]');
await page.waitForTimeout(400);
check('modal closes on save', (await page.locator('[data-testid="skip-phrase-overlay"]').count()) === 0);
const rowText = await page.locator(`li[data-feed-id="${FEED_A}"] [data-testid="feed-filter-btn"]`).textContent();
check('drawer row shows the skip phrase', /skip “sponsored”/.test(rowText || ''), rowText);
// Back online: the pending feed syncs, ingest applies the phrase.
await goOnline();
await page.waitForFunction((u) => {
  const s = window.__freeder?.state;
  return s && !s.isSyncing && s.feeds.some((f) => f.url === u && f.status === 'ok');
}, FEED_A, { timeout: 60000 });
check('ingest: sponsored item marked read', (await art(FEED_A, 'Sponsored: weekend deals'))?.read === true);
check('ingest: sponsored item gets NO download intention',
  (await art(FEED_A, 'Sponsored: weekend deals'))?.dlState === 'none');
check('ingest: second sponsored item also skipped',
  (await art(FEED_A, 'Sponsored weekly picks'))?.read === true);
check('ingest: clean item stays unread',
  (await art(FEED_A, 'Morning letter'))?.read === false);
// The fixture article pages 404, so a clean item lands pending → failed —
// still download intention (only skipped items are 'none').
check('ingest: clean item keeps download intention',
  ['pending', 'in-progress', 'failed', 'offline'].includes((await art(FEED_A, 'Morning letter'))?.dlState),
  (await art(FEED_A, 'Morning letter'))?.dlState);
const badge = await page.locator('[data-testid="unread-badge"]').textContent().catch(() => null);
check('unread badge counts only clean items', badge === '2', `badge=${badge}`);

console.log('STEP 2: first-set sweep on an established feed');
await page.click('[data-testid="close-settings"]');
await page.click('[data-testid="open-settings"]');
await page.fill('[data-testid="add-feed-input"]', FEED_B);
await page.click('[data-testid="add-feed-btn"]');
await page.waitForFunction((u) => {
  const s = window.__freeder?.state;
  return s && !s.isSyncing && s.feeds.some((f) => f.url === u && f.status === 'ok');
}, FEED_B, { timeout: 60000 });
check('feed B synced with unread sponsored items',
  (await art(FEED_B, 'Sponsored: city guide'))?.read === false);
await longPressFeedRow(FEED_B);
await page.waitForSelector('[data-testid="skip-phrase-input"]', { timeout: 8000 });
await page.fill('[data-testid="skip-phrase-input"]', 'Sponsored'); // uppercase: matching is case-insensitive
await page.click('[data-testid="skip-phrase-save"]');
await page.waitForTimeout(400);
check('sweep: matching unread marked read', (await art(FEED_B, 'Sponsored: city guide'))?.read === true);
check('sweep: both sponsored items marked read', (await art(FEED_B, 'Sponsored city deals'))?.read === true);
check('sweep: clean items untouched', (await art(FEED_B, 'City notes'))?.read === false);
const toast = await page.evaluate(() => window.__freeder.state.toast || '');
check('sweep toast reports the count', /marked 2 articles read/.test(toast), toast);

console.log('STEP 3: clearing the phrase');
await longPressFeedRow(FEED_B);
await page.waitForSelector('[data-testid="skip-phrase-input"]', { timeout: 8000 });
check('modal prefills the current phrase',
  (await page.inputValue('[data-testid="skip-phrase-input"]')) === 'Sponsored');
await page.click('[data-testid="skip-phrase-clear"]');
await page.waitForTimeout(400);
const rowTextB = await page.locator(`li[data-feed-id="${FEED_B}"] [data-testid="feed-filter-btn"]`).textContent();
check('clear removes the row indicator', !/skip/.test(rowTextB || ''), rowTextB);
const phraseB = await page.evaluate((u) =>
  window.__freeder.state.feeds.find((f) => f.url === u)?.skipPhrase ?? null, FEED_B);
check('phrase cleared on the feed', phraseB === null, `phrase=${phraseB}`);

await browser.close();
if (failures > 0) { console.error(`${failures} FAILURES`); process.exit(1); }
console.log('ALL CHECKS PASSED');
