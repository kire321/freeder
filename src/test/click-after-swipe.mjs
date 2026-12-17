import { chromium } from 'playwright';
const BASE = 'http://127.0.0.1:8088';
const browser = await chromium.launch({ headless: true, executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
const context = await browser.newContext({ serviceWorkers: 'allow', hasTouch: true, viewport: { width: 800, height: 1280 } });
const page = await context.newPage();
await page.goto(BASE + '/', { waitUntil: 'load' });
await page.waitForSelector('[data-testid="empty-state"]', { timeout: 15000 });
await page.click('[data-testid="open-settings"]');
await page.fill('[data-testid="add-feed-input"]', `${BASE}/fixtures/feed-comic.xml`);
await page.click('[data-testid="add-feed-btn"]');
await page.waitForTimeout(4000);
if (await page.isVisible('[data-testid="settings-drawer"]')) await page.click('[data-testid="close-settings"]');
await page.waitForSelector('[data-testid="article-card"]', { timeout: 15000 });

await page.evaluate(() => {
  window.__clicks = [];
  window.__touches = { start: 0, move: 0, end: 0, cancel: 0 };
  document.addEventListener('click', (e) => window.__clicks.push(`click on ${e.target.closest('[data-testid]')?.dataset.testid || e.target.tagName} @${e.clientX},${e.clientY}`), true);
  for (const t of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) {
    document.addEventListener(t, () => window.__touches[t.slice(5)]++, true);
  }
});

const card = page.locator('[data-testid="article-card"] >> nth=0');
const box = await card.boundingBox();
const cdp = await context.newCDPSession(page);
await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }] });
for (let i = 1; i <= 8; i++) {
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: box.x + box.width / 2 - (i * box.width) / 8, y: box.y + box.height / 2 }] });
  await page.waitForTimeout(25);
}
await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
await page.waitForTimeout(500);
console.log('touches:', await page.evaluate(() => window.__touches));
console.log('clicks:', await page.evaluate(() => window.__clicks));
console.log('read:', await page.evaluate(() => window.__freeder.state.articles.filter(a => a.read).length));
console.log('article view open?', await page.isVisible('[data-testid="article-view"]'));
await browser.close();
