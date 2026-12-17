// E2E — issue #4: AntennaPod-style download states.
//   add feed  -> articles 'pending' -> synced 'offline' (chips on cards)
//   long-press menu: Remove download (this / this+below) -> 'none', content deleted
//                    Download (this / this+below) -> 'pending' -> auto-sync -> 'offline'
//   OPML import -> articles 'none', NO content downloaded (the mass-download guard)
import { chromium } from 'playwright';

const BASE = process.argv[2] || 'http://127.0.0.1:8088';
let failures = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
};
process.on('uncaughtException', (e) => { console.error(e); process.exit(1); });

const browser = await chromium.launch({ headless: true, executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
const context = await browser.newContext({ serviceWorkers: 'allow', hasTouch: true, viewport: { width: 800, height: 1280 } });
const page = await context.newPage();
page.on('pageerror', (e) => console.log('[pageerror]', e.message));

const dlStates = () => page.evaluate(() =>
  window.__freeder.state.articles.map((a) => ({ id: a.id, title: a.title, dl: a.dlState, hasContent: !!a.contentHTML, status: a.contentStatus, fetched: !!a.fetchedAt })));

// CDP touch: hold ~700ms with a 2px move (the move marks the gesture
// "moved" so touchend doesn't register as a tap, and 700ms > the 500ms
// long-press timer). Same recipe as test-e2e-gestures.mjs.
async function longPress(locator) {
  const box = await locator.boundingBox();
  const cx = box.x + box.width / 2, cy = box.y + Math.min(box.height / 2, 60);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: cx, y: cy }] });
  await page.waitForTimeout(700);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: cx + 2, y: cy + 2 }] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}

await page.goto(BASE + '/', { waitUntil: 'load' });
await page.waitForSelector('[data-testid="empty-state"]', { timeout: 15000 });

// ---------- 1: hand-added feed downloads its articles ----------
console.log('STEP 1: add feed -> pending -> offline');
await page.click('[data-testid="open-settings"]');
await page.fill('[data-testid="add-feed-input"]', `${BASE}/fixtures/feed-tech.xml`);
await page.click('[data-testid="add-feed-btn"]');
await page.waitForTimeout(5000); // add-feed triggers sync
await page.click('[data-testid="close-settings"]');
await page.waitForTimeout(500);
let states = await dlStates();
check('hand-added feed: every article offline', states.length === 2 && states.every((s) => s.dl === 'offline'),
  JSON.stringify(states));
check('offline chips on cards', await page.locator('[data-testid="dl-offline"]').count() === 2,
  `chips=${await page.locator('[data-testid="dl-offline"]').count()}`);

// ---------- 2: remove download (single) via long-press menu ----------
console.log('STEP 2: long-press -> Remove download (single)');
await longPress(page.locator('[data-testid="article-card"] >> nth=0'));
await page.waitForSelector('[data-testid="action-menu-overlay"]');
check('menu offers remove-download for offline article',
  await page.isVisible('[data-testid="remove-download"]') && await page.isVisible('[data-testid="remove-download-below"]'));
await page.click('[data-testid="remove-download"]');
await page.waitForTimeout(400);
states = await dlStates();
// Removal strips downloaded content; the invariant is 'nothing fetched
// remains'. Feed-provided content (content:encoded) may re-land via the
// re-sync merge — it came free with the feed.
check('article moved to none, downloaded content deleted',
  states[0].dl === 'none' && !states[0].fetched, JSON.stringify(states[0]));

// ---------- 3: add download intention (single) -> auto-sync -> offline ----------
console.log('STEP 3: long-press -> Download (single) -> auto-sync');
await longPress(page.locator('[data-testid="article-card"] >> nth=0'));
await page.waitForSelector('[data-testid="action-menu-overlay"]');
check('menu offers download for none article',
  await page.isVisible('[data-testid="download-this"]') && await page.isVisible('[data-testid="download-below"]'));
await page.click('[data-testid="download-this"]');
await page.waitForTimeout(400);
states = await dlStates();
check('article queued after intent', ['pending', 'in-progress', 'offline'].includes(states[0].dl), states[0].dl);
await page.waitForTimeout(6000); // Store auto-syncs; backfill fetches /fixtures/tech/a7.html
states = await dlStates();
check('article offline after auto-sync', states[0].dl === 'offline', states[0].dl);

// ---------- 4: remove/download — this and all below ----------
console.log('STEP 4: this-and-all-below variants on feed-many (25 cards)');
await page.click('[data-testid="open-settings"]');
await page.fill('[data-testid="add-feed-input"]', `${BASE}/fixtures/feed-many.xml`);
await page.click('[data-testid="add-feed-btn"]');
await page.waitForTimeout(5000);
await page.click('[data-testid="close-settings"]');
await page.waitForTimeout(500);
const many = await page.evaluate(() => window.__freeder.state.articles.filter((a) => a.feedId.includes('feed-many')).length);
check('feed-many synced 25 articles', many === 25, `many=${many}`);
// all pending -> backfill fetches /fixtures/many/N.html which 404 -> failed;
// items older than a week went straight to 'none' at merge time
states = await dlStates();
const manyStates = states.filter((s) => s.title.startsWith('Long list item'));
check('dead article pages -> failed; week-old -> none (sticky, visible via menu)',
  manyStates.every((s) => s.dl === 'failed' || s.dl === 'none') && manyStates.some((s) => s.dl === 'failed'),
  manyStates.slice(0, 3).map((s) => s.dl).join(','));
await longPress(page.locator('[data-testid="article-card"] >> nth=0'));
await page.waitForSelector('[data-testid="action-menu-overlay"]');
check('failed article menu offers Download', await page.isVisible('[data-testid="download-this"]'));
// Assert immediately: the intent handler applies synchronously, while the
// auto-sync's backfill needs a network roundtrip to fail the dead pages.
await page.click('[data-testid="download-below"]');
states = await dlStates();
check('download-below re-queues failed articles',
  states.filter((s) => s.title.startsWith('Long list item')).every((s) => s.dl === 'pending' || s.dl === 'in-progress'),
  JSON.stringify([...new Set(states.map((s) => s.dl))]));
// Re-sync: dead pages fail again, queue drains to failed/none.
await page.waitForFunction(() => {
  const arts = window.__freeder.state.articles.filter((a) => a.title.startsWith('Long list item'));
  return arts.length > 0 && arts.every((a) => a.dlState === 'failed' || a.dlState === 'none');
}, { timeout: 30000 });
// remove-download-below on the two OFFLINE feed-tech articles (deterministic —
// downloads of live pages succeed, unlike the dead feed-many pages)
await longPress(page.locator('[data-testid="article-card"]', { hasText: 'Tab A7' }));
await page.waitForSelector('[data-testid="action-menu-overlay"]');
check('offline article menu offers Remove download',
  await page.isVisible('[data-testid="remove-download-below"]'));
await page.click('[data-testid="remove-download-below"]');
await page.waitForTimeout(500);
states = await dlStates();
check('remove-download-below empties the offline queue',
  states.filter((s) => !s.title.startsWith('Long list item')).every((s) => s.dl === 'none'),
  JSON.stringify([...new Set(states.map((s) => s.dl))]));

// ---------- 5: OPML import does NOT mass-download ----------
console.log('STEP 5: OPML import -> all none, no content fetched');
const OPML = `<?xml version="1.0"?><opml version="1.0"><body>
  <outline text="import-a" xmlUrl="${BASE}/fixtures/feed-tech.xml"/>
  <outline text="import-b" xmlUrl="${BASE}/fixtures/feed-comic.xml"/>
</body></opml>`;
// wipe current feeds to isolate the import
await page.evaluate(() => {
  const s = window.__freeder.state;
  for (const f of [...s.feeds]) window.__freeder.getHandler('onDeleteFeed', f.id);
});
await page.click('[data-testid="open-settings"]');
await page.locator('[data-testid="import-opml-file"]').setInputFiles({ name: 'import.opml', mimeType: 'text/xml', buffer: Buffer.from(OPML) });
await page.waitForTimeout(5000); // import triggers sync
await page.click('[data-testid="close-settings"]');
await page.waitForTimeout(500);
const afterImport = await page.evaluate(() => ({
  feeds: window.__freeder.state.feeds.length,
  articles: window.__freeder.state.articles.length,
  fetched: window.__freeder.state.articles.filter((a) => a.fetchedAt).length,
  states: [...new Set(window.__freeder.state.articles.map((a) => a.dlState))],
}));
check('import synced articles as metadata', afterImport.articles >= 3, JSON.stringify(afterImport));
// Feed-provided content:encoded is legitimately 'offline' (came free with
// the feed); the guard is that NOTHING was fetched ('pending' would have
// triggered backfill downloads).
check('mass-download guard: nothing fetched on import',
  afterImport.fetched === 0 && afterImport.states.every((s) => s === 'none' || s === 'offline'),
  JSON.stringify(afterImport));

await browser.close();
console.log(failures === 0 ? 'ALL CHECKS PASSED' : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
