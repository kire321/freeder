// E2E — issue #2: returning from an article (system back) restores the
// article-list scroll position instead of jumping to the top.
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

const cards = await page.locator('[data-testid="article-card"]').count();
// fixture has 30 items; ARTICLES_PER_FEED caps a feed at 25
check('feed-many capped at ARTICLES_PER_FEED', cards === 25, `cards=${cards}`);

const list = page.locator('[data-testid="article-list"]');
const scrollable = await page.evaluate(() => {
  const el = document.querySelector('[data-testid="article-list"]');
  return { h: el.scrollHeight, c: el.clientHeight };
});
check('list is scrollable', scrollable.h > scrollable.c, `scrollHeight=${scrollable.h} clientHeight=${scrollable.c}`);

// scroll deep into the list
await page.evaluate(() => {
  const el = document.querySelector('[data-testid="article-list"]');
  el.style.scrollBehavior = 'auto'; // avoid smooth-scroll animation in the sample
  el.scrollTop = 700;
});
await page.waitForTimeout(300);
const savedTop = await list.evaluate((el) => el.scrollTop);
check('scrolled down before opening', savedTop > 400, `scrollTop=${savedTop}`);

// remember which card is at the top of the viewport
const topCardTitle = await page.evaluate(() => {
  const el = document.querySelector('[data-testid="article-list"]');
  const card = document.elementFromPoint(el.getBoundingClientRect().left + 100, el.getBoundingClientRect().top + 20)
    ?.closest('[data-testid="article-card"]');
  return card ? card.textContent.slice(0, 40) : '';
});

// open an article, then system back
await page.locator('[data-testid="article-card"] >> nth=0').click();
await page.waitForSelector('[data-testid="article-view"]');
check('article opens', true);
await page.goBack();
await page.waitForSelector('[data-testid="article-list"]', { timeout: 10000 });

const restoredTop = await list.evaluate((el) => el.scrollTop);
check('scroll position restored after system back', Math.abs(restoredTop - savedTop) < 20,
  `was=${savedTop} now=${restoredTop}`);

const topCardAfter = await page.evaluate(() => {
  const el = document.querySelector('[data-testid="article-list"]');
  const card = document.elementFromPoint(el.getBoundingClientRect().left + 100, el.getBoundingClientRect().top + 20)
    ?.closest('[data-testid="article-card"]');
  return card ? card.textContent.slice(0, 40) : '';
});
check('same card at top of viewport', topCardAfter === topCardTitle,
  `before="${topCardTitle.slice(0, 20)}" after="${topCardAfter.slice(0, 20)}"`);

await browser.close();
console.log(failures === 0 ? 'ALL CHECKS PASSED' : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
