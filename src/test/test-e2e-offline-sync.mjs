// E2E — 2026-12-07 backlog item 1: NEVER sync while offline.
// User report: offline with one unread article, an auto-sync attempted
// anyway, every feed errored, and the error notices piled up in front of the
// article. Fixes under test:
//   - syncAll() refuses to start while navigator.onLine is false (covers boot
//     auto-sync, pending-feed sync, manual "Sync now");
//   - a manual tap while offline shows an explanatory toast;
//   - pending feeds sync automatically on the 'online' event.
//
// 2026-12-11 (Samsung Internet regression): the 2026-12-07 layer trusted
// navigator.onLine, but a device whose Wi-Fi is associated with no working
// uplink REPORTS onLine === true (Android browsers generally — the user hit
// it on Samsung Internet; v3.15's tests faked onLine via localStorage and so
// never exercised a LYING browser). Fixes under test (STEPS 6-8):
//   - a run where every feed fails with a browser-level network fault
//     restores pre-run feed statuses — zero error notices;
//   - the manual tap still gets the offline toast;
//   - pending downloads are not flipped to sticky 'failed';
//   - a silent self-retry re-syncs when connectivity returns without any
//     'online' event (which never fires while onLine lies).
//
// Harness note: headless Chromium loses Playwright's offline emulation for
// navigator.onLine across navigations (after a reload the network stays dead
// but onLine reports true — verified empirically 2026-12-07). The init script
// below replaces navigator.onLine with a test-driven flag so boot-while-
// offline is testable; context.setOffline still kills the real network, so a
// mistaken sync attempt would still fail loudly in the assertions. The
// lying-onLine steps (6-8) simply DON'T set the flag: onLine reports true
// while context.setOffline(true) kills the network — the exact device
// condition the user reported.
//   python3 src/test/proxy-server.py 8088 dist/ &
//   node src/test/test-e2e-offline-sync.mjs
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
// See harness note above: deterministic navigator.onLine across reloads. The
// flag lives in localStorage so it survives the reload under test (the init
// script re-runs on every navigation and would otherwise reset it mid-boot).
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
  // The app syncs pending feeds on the browser's 'online' event — emulate it
  // (the harness override above doesn't fire real events).
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
};
const feedStatus = (url) => page.evaluate((u) => {
  const f = window.__freeder.state.feeds.find((x) => x.url === u);
  return f ? f.status : 'missing';
}, url);
const errorNotices = () => page.evaluate(() =>
  window.__freeder.state.feeds.filter((f) => f.status === 'error').length);

await page.goto(BASE + '/', { waitUntil: 'load' });
await page.waitForSelector('[data-testid="empty-state"]', { timeout: 15000 });

console.log('STEP 1: online baseline — feed A syncs');
await page.click('[data-testid="open-settings"]');
await page.fill('[data-testid="add-feed-input"]', FEED_A);
await page.click('[data-testid="add-feed-btn"]');
await page.waitForFunction((u) => {
  const s = window.__freeder?.state;
  return s && !s.isSyncing && s.feeds.some((f) => f.url === u && f.status === 'ok');
}, FEED_A, { timeout: 60000 });
await page.click('[data-testid="close-settings"]');
await page.waitForTimeout(300);
const cardsBefore = await page.locator('[data-testid="article-card"]').count();
check('feed A synced (5 cards)', cardsBefore === 5, `cards=${cardsBefore}`);

console.log('STEP 2: go offline, add feed B — it must stay pending, no sync attempt');
await goOffline();
await page.click('[data-testid="open-settings"]');
await page.fill('[data-testid="add-feed-input"]', FEED_B);
await page.click('[data-testid="add-feed-btn"]');
await page.waitForTimeout(2500);
check('feed B stays pending while offline', (await feedStatus(FEED_B)) === 'pending', await feedStatus(FEED_B));
check('feed A unaffected (still ok)', (await feedStatus(FEED_A)) === 'ok', await feedStatus(FEED_A));
check('no error notices after offline add', (await errorNotices()) === 0);
check('no sync bar while offline', (await page.locator('[data-testid="sync-bar"]').count()) === 0);

console.log('STEP 3: reload while offline (the user scenario) — boot must not sync');
await page.reload({ waitUntil: 'load', timeout: 15000 });
await page.waitForSelector('[data-testid="article-list"]', { timeout: 15000 });
await page.waitForTimeout(2500); // boot prune + maybeAutoSync would have run
check('page sees itself offline after reload', await page.evaluate(() => navigator.onLine) === false);
check('feed B still pending after offline boot', (await feedStatus(FEED_B)) === 'pending', await feedStatus(FEED_B));
check('feed A still ok after offline boot', (await feedStatus(FEED_A)) === 'ok', await feedStatus(FEED_A));
check('zero error feeds after offline boot', (await errorNotices()) === 0);
check('no "sync finished" toast', !/Sync finished/.test(await page.evaluate(() => window.__freeder.state.toast || '')));
const cardsOffline = await page.locator('[data-testid="article-card"]').count();
check('unread articles still readable offline (no notices piled on top)', cardsOffline === 5, `cards=${cardsOffline}`);
const errNoticeCards = await page.locator('[data-testid="notice-card"][data-kind="error"]').count();
check('no error notice cards rendered', errNoticeCards === 0, `errorCards=${errNoticeCards}`);

console.log('STEP 4: manual "Sync now" while offline -> explanatory toast, still no sync');
await page.click('[data-testid="sync-btn"]');
await page.waitForTimeout(400);
const toast = await page.evaluate(() => window.__freeder.state.toast || '');
check('offline manual sync shows offline toast', /offline/i.test(toast), toast);
await page.waitForTimeout(1500);
check('manual sync did nothing while offline', (await feedStatus(FEED_B)) === 'pending' && (await errorNotices()) === 0);

console.log('STEP 5: back online — pending feed syncs automatically');
await goOnline();
await page.waitForFunction((u) => {
  const s = window.__freeder?.state;
  return s && !s.isSyncing && s.feeds.some((f) => f.url === u && f.status === 'ok');
}, FEED_B, { timeout: 60000 });
check('feed B synced on reconnect', (await feedStatus(FEED_B)) === 'ok', await feedStatus(FEED_B));
check('no error feeds after reconnect', (await errorNotices()) === 0);
await page.waitForTimeout(400);
const cardsAfter = await page.locator('[data-testid="article-card"]').count();
check('both feeds present after reconnect (10 cards)', cardsAfter === 10, `cards=${cardsAfter}`);

console.log('STEP 6: LYING onLine — network dead, navigator.onLine true (Samsung Internet scenario)');
// No freeder-test-offline flag: the init script reports onLine=true, while
// context.setOffline(true) kills the real network. This is the regression
// condition: v3.15's gate passes, the sync runs, and without the 2026-12-11
// layer every feed would be stamped 'error' and the notices would pile up.
await context.setOffline(true);
await page.waitForTimeout(400);
check('page reports onLine while the network is dead (lying scenario)',
  await page.evaluate(() => navigator.onLine) === true);
await page.click('[data-testid="sync-btn"]');
await page.waitForFunction(() => window.__freeder && !window.__freeder.state.isSyncing, null, { timeout: 60000 });
check('feed A keeps ok status after dead-network run', (await feedStatus(FEED_A)) === 'ok', await feedStatus(FEED_A));
check('feed B keeps ok status after dead-network run', (await feedStatus(FEED_B)) === 'ok', await feedStatus(FEED_B));
check('zero error notices after dead-network run', (await errorNotices()) === 0);
check('no error notice cards rendered', (await page.locator('[data-testid="notice-card"][data-kind="error"]').count()) === 0);
const toastDead = await page.evaluate(() => window.__freeder.state.toast || '');
check('manual tap during dead-network run shows offline toast', /offline/i.test(toastDead), toastDead);

console.log('STEP 7: silent self-retry — connectivity returns with no online event');
// Speed up the retry timer BEFORE this run so its schedule picks the hook up
// (scheduleNetdownRetry reads the hook at arm time).
await page.evaluate(() => localStorage.setItem('freeder-test-netdown-retry-ms', '800'));
const lastSyncBefore = await page.evaluate(() => window.__freeder.state.lastSync);
await page.click('[data-testid="sync-btn"]'); // another dead run; arms the fast retry
await page.waitForFunction(() => window.__freeder && !window.__freeder.state.isSyncing, null, { timeout: 60000 });
await page.waitForTimeout(300);
check('still zero error notices before retry', (await errorNotices()) === 0);
// Connectivity returns WITHOUT any 'online' event (onLine never went false,
// so the browser fires none) — only the silent retry can heal this.
await context.setOffline(false);
await page.waitForFunction((ls) => window.__freeder.state.lastSync > ls, lastSyncBefore, { timeout: 20000 });
check('self-retry re-synced after connectivity returned', true);
await page.waitForTimeout(300);
check('feeds ok after self-retry', (await feedStatus(FEED_A)) === 'ok' && (await feedStatus(FEED_B)) === 'ok');

console.log('STEP 8: add feed while onLine lies — stays pending, syncs on reconnect');
const FEED_C = `${BASE}/fixtures/feed-skip.xml`;
await context.setOffline(true);
await page.click('[data-testid="open-settings"]');
await page.fill('[data-testid="add-feed-input"]', FEED_C);
await page.click('[data-testid="add-feed-btn"]');
await page.waitForTimeout(600); // let the pending-feed sync start
await page.waitForFunction(() => window.__freeder && !window.__freeder.state.isSyncing, null, { timeout: 60000 });
check('feed C stays pending after dead-network add', (await feedStatus(FEED_C)) === 'pending', await feedStatus(FEED_C));
check('zero error notices after dead-network add', (await errorNotices()) === 0);
check('feeds A and B still ok after dead-network add', (await feedStatus(FEED_A)) === 'ok' && (await feedStatus(FEED_B)) === 'ok');
await context.setOffline(false);
await page.evaluate(() => window.dispatchEvent(new Event('online')));
await page.waitForFunction((u) => {
  const s = window.__freeder?.state;
  return s && !s.isSyncing && s.feeds.some((f) => f.url === u && f.status === 'ok');
}, FEED_C, { timeout: 60000 });
check('feed C synced on reconnect', (await feedStatus(FEED_C)) === 'ok', await feedStatus(FEED_C));
check('no error feeds at end', (await errorNotices()) === 0);

await browser.close();
if (failures > 0) { console.error(`${failures} FAILURES`); process.exit(1); }
console.log('ALL CHECKS PASSED');
