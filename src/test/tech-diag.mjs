import { chromium } from 'playwright';
const BASE = 'http://127.0.0.1:8088';
const browser = await chromium.launch({ headless: true, executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
const context = await browser.newContext({ serviceWorkers: 'allow', viewport: { width: 800, height: 1280 } });
const page = await context.newPage();
await page.goto(BASE + '/', { waitUntil: 'load' });
await page.waitForSelector('[data-testid="empty-state"]', { timeout: 15000 });
await page.click('[data-testid="open-settings"]');
await page.fill('[data-testid="add-feed-input"]', `${BASE}/fixtures/feed-tech.xml`);
await page.click('[data-testid="add-feed-btn"]');
await page.waitForTimeout(6000);
const arts = await page.evaluate(() => {
  return window.__freeder.state.articles.map(a => ({
    title: a.title, status: a.contentStatus,
    html: (a.contentHTML || a.summaryHTML || '').slice(0, 400),
    imgs: a.imageUrls,
  }));
});
console.log(JSON.stringify(arts, null, 2));
await browser.close();
