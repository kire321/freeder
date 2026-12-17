// E2E — gestures & read-marking on the Galaxy Tab A7 viewport:
//   portrait: swipe card left/right marks read (explicit only — tap/open does NOT)
//   landscape: swipe card up/down marks read
//   long-press -> action menu -> mark all below as read
//   show/hide read toggle
//   system back button: article -> list, list -> stays in app
import { chromium } from 'playwright';

const BASE = process.argv[2] || 'http://127.0.0.1:8088';
let failures = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
};
process.on('uncaughtException', (e) => {
  fetch(`${BASE}/__control__?offline=0`).finally(() => { console.error(e); process.exit(1); });
});

// Real touch events via CDP — the cards listen to touch*, not mouse*
async function touchSwipe(pg, x1, y1, x2, y2, { steps = 8, holdFirst = 0 } = {}) {
  const cdp = await pg.context().newCDPSession(pg);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x1, y: y1 }] });
  if (holdFirst) await pg.waitForTimeout(holdFirst);
  for (let i = 1; i <= steps; i++) {
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: x1 + ((x2 - x1) * i) / steps, y: y1 + ((y2 - y1) * i) / steps }],
    });
    await pg.waitForTimeout(25);
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}

const browser = await chromium.launch({ headless: true, executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
const context = await browser.newContext({ serviceWorkers: 'allow', hasTouch: true, viewport: { width: 800, height: 1280 } });
const page = await context.newPage();
page.on('pageerror', (e) => console.log('[pageerror]', e.message));

await page.goto(BASE + '/', { waitUntil: 'load' });
await page.waitForSelector('[data-testid="empty-state"]', { timeout: 15000 });

// Seed fixture feeds (comic has 1 article; add tech too for multiple cards)
await page.click('[data-testid="open-settings"]');
for (const feed of ['feed-tech.xml', 'feed-comic.xml', 'feed-atom.xml']) {
  await page.fill('[data-testid="add-feed-input"]', `${BASE}/fixtures/${feed}`);
  await page.click('[data-testid="add-feed-btn"]');
  await page.waitForTimeout(300);
}
await page.waitForTimeout(4000); // let sync settle
await page.keyboard.press('Escape').catch(() => {});
// close drawer if open (its X button — the overlay center is covered by the drawer)
if (await page.isVisible('[data-testid="settings-drawer"]')) {
  await page.click('[data-testid="close-settings"]');
  await page.waitForTimeout(300);
}
const articleCount = await page.locator('[data-testid="article-card"]').count();
check('multiple article cards present', articleCount >= 4, `cards=${articleCount}`);

const readCount = () => page.evaluate(() =>
  window.__freeder.state.articles.filter((a) => a.read).length);

// ---------- explicit-only: tapping an article must NOT mark it read ----------
console.log('STEP: tap does not mark read');
const firstTitle = await page.locator('[data-testid="article-card"] h3, [data-testid="article-card"] .card-title').first().innerText().catch(() => '');
await page.locator('[data-testid="article-card"] >> nth=0').click();
await page.waitForSelector('[data-testid="article-view"]');
check('tap opens the article', true, firstTitle.slice(0, 40));
check('article NOT auto-marked read', (await readCount()) === 0);

// mark-read button inside the article view
await page.click('[data-testid="mark-read-btn"]');
await page.waitForTimeout(300);
check('mark-read button in article view marks read', (await readCount()) === 1);

// ---------- system back: article -> list ----------
console.log('STEP: system back');
await page.goBack();
await page.waitForSelector('[data-testid="article-list"]', { timeout: 10000 });
check('system back returns to the article list', true);
const urlAfterBack = page.url();
check('back on the list stays in the app (no exit)', urlAfterBack.startsWith(BASE), urlAfterBack);

// ---------- hide read, swipe gestures in portrait ----------
console.log('STEP: portrait swipe marks read');
// mark all read first via mark-all-below long-press? No — use explicit per-card button for setup
// hide read articles so gestures operate on unread cards cleanly
await page.click('[data-testid="toggle-show-read"]'); // showRead: true -> false (hide read)
await page.waitForTimeout(300);
const visibleNow = await page.locator('[data-testid="article-card"]').count();
check('hiding read removes the read card from the list', visibleNow === articleCount - 1,
  `${visibleNow} vs ${articleCount - 1}`);

// swipe LEFT on the first card (portrait mode => horizontal axis marks read)
const card = page.locator('[data-testid="article-card"] >> nth=0');
const swipeId = await card.getAttribute('data-article-id');
const box = await card.boundingBox();
await touchSwipe(page, box.x + box.width / 2, box.y + box.height / 2,
  box.x - box.width / 2, box.y + box.height / 2);
await page.waitForTimeout(500);
check('portrait left-swipe marks the card read', (await readCount()) === 2, `read=${await readCount()}`);

await page.click('[data-testid="toggle-show-read"]'); // show read again
await page.waitForTimeout(300);

// 2026-12-09: the swipe is a TOGGLE — swiping the now-read card marks it unread
const readCard = page.locator(`[data-article-id="${swipeId}"]`);
const rb = await readCard.boundingBox();
await touchSwipe(page, rb.x + rb.width / 2, rb.y + rb.height / 2,
  rb.x + rb.width * 1.5, rb.y + rb.height / 2);
await page.waitForTimeout(500);
check('swiping a READ card marks it unread (toggle)',
  !(await page.evaluate((id) => window.__freeder.state.articles.find((a) => a.id === id)?.read, swipeId)),
  `read=${await readCount()}`);
console.log('   [diag] showRead=', await page.evaluate(() => window.__freeder.state.showRead),
  'cards=', await page.locator('[data-testid="article-card"]').count(),
  'read=', await readCount(),
  'articleView=', await page.isVisible('[data-testid="article-view"]'),
  'hash=', await page.evaluate(() => location.hash));

// ---------- long-press -> mark all below ----------
console.log('STEP: long-press opens action menu, mark-all-below');
const before = await readCount();
const idAt = (idx) => page.locator('[data-testid="article-card"] >> nth=' + idx)
  .getAttribute('data-article-id');
// 2026-12-08: the menu TOGGLES now — an already-read card gets unread buttons
// — so press the last UNREAD card (nth=1 may already be read from the swipe
// step) and keep a newer card above for the unchanged-assertion.
const pressedIdx = await page.evaluate(() => {
  const ids = [...document.querySelectorAll('[data-testid="article-card"]')]
    .map((el) => el.getAttribute('data-article-id'));
  for (let i = ids.length - 1; i >= 0; i--) {
    if (!window.__freeder.state.articles.find((a) => a.id === ids[i])?.read) return i;
  }
  return -1;
});
check('setup: an unread card exists to long-press', pressedIdx > 0, `idx=${pressedIdx}`);
const pressedId = await idAt(pressedIdx);
const aboveId = await idAt(pressedIdx - 1);
const target = page.locator('[data-testid="article-card"] >> nth=' + pressedIdx);
const tb = await target.boundingBox();
// hold > 500ms, then a tiny 2px move so no synthetic click fires after touchEnd
await touchSwipe(page, tb.x + tb.width / 2, tb.y + tb.height / 2,
  tb.x + tb.width / 2 + 2, tb.y + tb.height / 2, { steps: 1, holdFirst: 700 });
await page.waitForTimeout(400);
check('long-press opens the action sheet', await page.isVisible('[data-testid="action-menu-overlay"]'));
const aboveReadBefore = (await readCount()) > 0 && await page.evaluate((id) =>
  window.__freeder.state.articles.find((a) => a.id === id)?.read, aboveId);
await page.click('[data-testid="mark-all-below"]');
await page.waitForTimeout(400);
const readIdsNow = new Set(await page.evaluate(() => window.__freeder.state.articles.filter((a) => a.read).map((a) => a.id)));
check('mark-all-below marks the pressed card and older ones', readIdsNow.has(pressedId), `pressed=${pressedId}`);
check('mark-all-below does NOT change the newer card above it',
  (await page.evaluate((id) => window.__freeder.state.articles.find((a) => a.id === id)?.read, aboveId)) === aboveReadBefore,
  `above=${aboveId} was=${aboveReadBefore}`);

// ---------- long-press menu toggles read/unread (2026-12-08) ----------
console.log('STEP: long-press menu offers unread variants on read articles');
const menuLabels = async () => ({
  unread: await page.isVisible('text=Mark as unread'),
  unreadBelow: await page.isVisible('text=Mark this and all below as unread'),
  unreadAbove: await page.isVisible('text=Mark this and all above as unread'),
  read: await page.isVisible('text=Mark as read'),
  readBelow: await page.isVisible('text=Mark this and all below as read'),
  readAbove: await page.isVisible('text=Mark this and all above as read'),
});
const longPressNth = async (n) => {
  const card = page.locator('[data-testid="article-card"] >> nth=' + n);
  const id = await card.getAttribute('data-article-id');
  const b = await card.boundingBox();
  await touchSwipe(page, b.x + b.width / 2, b.y + b.height / 2,
    b.x + b.width / 2 + 2, b.y + b.height / 2, { steps: 1, holdFirst: 700 });
  await page.waitForTimeout(400);
  return id;
};
const toggleId = await longPressNth(0);
const readBeforeToggle = await page.evaluate((id) => window.__freeder.state.articles.find((a) => a.id === id)?.read, toggleId);
let labels = await menuLabels();
check('menu labels match the pressed article state (unread article → read options)',
  !readBeforeToggle ? (labels.read && labels.readBelow && labels.readAbove && !labels.unread && !labels.unreadBelow && !labels.unreadAbove)
    : (labels.unread && labels.unreadBelow && labels.unreadAbove && !labels.read && !labels.readBelow && !labels.readAbove),
  `wasRead=${readBeforeToggle} labels=${JSON.stringify(labels)}`);
await page.click('[data-testid="mark-this"]');
await page.waitForTimeout(400);
check('mark-this flips the article', (await page.evaluate((id) => window.__freeder.state.articles.find((a) => a.id === id)?.read, toggleId)) === !readBeforeToggle);
const toggle2 = await longPressNth(0);
check('second long-press targets the same card', toggle2 === toggleId);
labels = await menuLabels();
check('menu labels flipped with the article',
  !readBeforeToggle ? (labels.unread && labels.unreadBelow && labels.unreadAbove && !labels.read && !labels.readBelow && !labels.readAbove)
    : (labels.read && labels.readBelow && labels.readAbove && !labels.unread && !labels.unreadBelow && !labels.unreadAbove),
  `labels=${JSON.stringify(labels)}`);
await page.click('[data-testid="mark-this"]');
await page.waitForTimeout(400);
check('toggling back restores the original state', (await page.evaluate((id) => window.__freeder.state.articles.find((a) => a.id === id)?.read, toggleId)) === readBeforeToggle);

// ---------- 2026-12-09: "this and all above" in the action menu ----------
console.log('STEP: mark-all-above targets the pressed card and newer ones only');
const abovePressedId = await longPressNth(1);
const newerId = await page.locator('[data-testid="article-card"] >> nth=0').getAttribute('data-article-id');
const olderId = await page.locator('[data-testid="article-card"] >> nth=2').getAttribute('data-article-id');
const stateOf = (id) => page.evaluate((x) => !!window.__freeder.state.articles.find((a) => a.id === x)?.read, id);
const pressedWasRead = await stateOf(abovePressedId);
const olderWasRead = await stateOf(olderId);
// The menu toggles by the PRESSED card: unread → onMarkAllAboveRead (all targets
// become read), read → onMarkAllAboveUnread (all targets become unread).
await page.click('[data-testid="mark-all-above"]');
await page.waitForTimeout(400);
check('mark-all-above flips the pressed card and everything newer together',
  (await stateOf(abovePressedId)) === !pressedWasRead && (await stateOf(newerId)) === !pressedWasRead);
check('mark-all-above leaves the older card untouched',
  (await stateOf(olderId)) === olderWasRead);

// Download side also has an above variant (wiring presence; scope semantics
// are unit-covered). The download/remove pair depends on the pressed card's
// dlState, so assert whichever the menu offers.
const dlPressed = await longPressNth(0);
const canRemove = await page.evaluate((id) =>
  ['pending', 'in-progress', 'offline'].includes(window.__freeder.state.articles.find((a) => a.id === id)?.dlState), dlPressed);
check('menu offers a this-and-all-above download action',
  canRemove ? await page.isVisible('text=Remove download — this and all above')
            : await page.isVisible('text=Download — this and all above'),
  `canRemove=${canRemove}`);
await page.click('.sheet-cancel');
await page.waitForTimeout(300);

// ---------- landscape: vertical swipe marks read (fresh context: portrait steps marked everything) ----------
console.log('STEP: landscape up-swipe marks read');
const landContext = await browser.newContext({ serviceWorkers: 'allow', hasTouch: true, viewport: { width: 1280, height: 800 } });
const landscapePage = await landContext.newPage();
await landscapePage.goto(BASE + '/', { waitUntil: 'load' });
await landscapePage.waitForSelector('[data-testid="empty-state"]', { timeout: 15000 });
await landscapePage.click('[data-testid="open-settings"]');
for (const feed of ['feed-tech.xml', 'feed-comic.xml', 'feed-atom.xml']) {
  await landscapePage.fill('[data-testid="add-feed-input"]', `${BASE}/fixtures/${feed}`);
  await landscapePage.click('[data-testid="add-feed-btn"]');
  await landscapePage.waitForTimeout(300);
}
await landscapePage.waitForTimeout(4000);
if (await landscapePage.isVisible('[data-testid="settings-drawer"]')) {
  await landscapePage.click('[data-testid="close-settings"]');
}
await landscapePage.waitForSelector('[data-testid="article-card"]', { timeout: 15000 });
const isShelf = await landscapePage.evaluate(() =>
  !!document.querySelector('.shelf'));
check('landscape renders the horizontal card shelf', isShelf);
const readBeforeLand = await landscapePage.evaluate(() =>
  window.__freeder.state.articles.filter((a) => a.read).length);
const lcard = landscapePage.locator('[data-testid="article-card"] >> nth=0');
const lb = await lcard.boundingBox();
const titleBefore = await lcard.innerText();
await touchSwipe(landscapePage, lb.x + lb.width / 2, lb.y + lb.height / 2,
  lb.x + lb.width / 2, lb.y - lb.height / 2);
await landscapePage.waitForTimeout(500);
const readAfterLand = await landscapePage.evaluate(() =>
  window.__freeder.state.articles.filter((a) => a.read).length);
check('landscape up-swipe marks the card read', readAfterLand === readBeforeLand + 1,
  `${readBeforeLand} -> ${readAfterLand} (swiped: ${titleBefore.slice(0, 30).replace(/\n/g, ' ')})`);

await page.screenshot({ path: '/tmp/freeder-gestures-final.png' });
await landContext.close();
await browser.close();
console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
