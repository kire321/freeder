// E2E — 2026-12-05 backlog item 2: the article-view header slides off the top
// when scrolling down (full-screen reading) and slides back into view when
// scrolling up; at the very top it is always visible.
import { chromium } from 'playwright';

const BASE = process.argv[2] || 'http://127.0.0.1:8088';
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

await page.click('[data-testid="open-settings"]');
await page.fill('[data-testid="add-feed-input"]', `${BASE}/fixtures/feed-many.xml`);
await page.click('[data-testid="add-feed-btn"]');
await page.waitForTimeout(4000); // let sync settle
await page.click('[data-testid="close-settings"]');
await page.waitForTimeout(300);

// open the newest article
await page.locator('[data-testid="article-card"] >> nth=0').click();
await page.waitForSelector('[data-testid="article-view"]');

const view = page.locator('[data-testid="article-view"]');
const scroll = page.locator('[data-testid="article-scroll"]');

check('header visible at open', await view.evaluate((el) => !el.classList.contains('hdr-hidden')));

// The fixture summary is short — make the reading column genuinely tall so
// the scroll container scrolls, then scroll DOWN.
await page.evaluate(() => {
  const body = document.querySelector('.freeder-article');
  const pad = document.createElement('div');
  pad.style.height = '4000px';
  body.appendChild(pad);
});
await page.evaluate(() => {
  const el = document.querySelector('[data-testid="article-scroll"]');
  el.scrollTop = 600;
});
await page.waitForFunction(() =>
  document.querySelector('[data-testid="article-view"]').classList.contains('hdr-hidden'), null, { timeout: 5000 });
check('header hides after scrolling down', true);

// scroll UP (but not to the top): header slides back
await page.evaluate(() => {
  const el = document.querySelector('[data-testid="article-scroll"]');
  el.scrollTop = 300;
});
await page.waitForFunction(() =>
  !document.querySelector('[data-testid="article-view"]').classList.contains('hdr-hidden'), null, { timeout: 5000 });
check('header returns after scrolling up (mid-article)', true);

// scroll down again: hides again
await page.evaluate(() => {
  const el = document.querySelector('[data-testid="article-scroll"]');
  el.scrollTop = 900;
});
await page.waitForFunction(() =>
  document.querySelector('[data-testid="article-view"]').classList.contains('hdr-hidden'), null, { timeout: 5000 });
check('header hides again on further scroll down', true);

// back to the very top: header visible even without an up-scroll
await page.evaluate(() => {
  const el = document.querySelector('[data-testid="article-scroll"]');
  el.scrollTop = 0;
});
await page.waitForFunction(() =>
  !document.querySelector('[data-testid="article-view"]').classList.contains('hdr-hidden'), null, { timeout: 5000 });
check('header visible at the very top', true);

// tiny wiggle near the top must not hide the header (dead zone)
await page.evaluate(() => {
  const el = document.querySelector('[data-testid="article-scroll"]');
  el.scrollTop = 4;
  el.dispatchEvent(new Event('scroll'));
});
await page.waitForTimeout(250);
check('header survives tiny wiggle near top', await view.evaluate((el) => !el.classList.contains('hdr-hidden')));

// back → open a DIFFERENT article: header must start visible again
await page.goBack();
await page.waitForSelector('[data-testid="article-list"]', { timeout: 10000 });
await page.locator('[data-testid="article-card"] >> nth=1').click();
await page.waitForSelector('[data-testid="article-view"]');
check('header visible on second article open', await view.evaluate((el) => !el.classList.contains('hdr-hidden')));

await browser.close();
console.log(failures === 0 ? 'ALL CHECKS PASSED' : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
