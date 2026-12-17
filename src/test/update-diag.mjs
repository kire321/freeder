import { chromium } from 'playwright';
const BASE = 'http://127.0.0.1:8088';
const browser = await chromium.launch({ headless: true, executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
const context = await browser.newContext({ serviceWorkers: 'allow', viewport: { width: 800, height: 1280 } });
const page = await context.newPage();
await page.goto(BASE + '/', { waitUntil: 'load' });
await page.waitForSelector('[data-testid="empty-state"]', { timeout: 15000 });
// mimic the failing sequence: open an article, then clear hash back to list
await page.click('[data-testid="open-settings"]');
await page.fill('[data-testid="add-feed-input"]', `${BASE}/fixtures/feed-comic.xml`);
await page.click('[data-testid="add-feed-btn"]');
await page.waitForTimeout(3000);
await page.click('[data-testid="close-settings"]');
await page.waitForSelector('[data-testid="article-card"]');
await page.evaluate((id) => { window.location.hash = `/article/${encodeURIComponent(id)}`; },
  await page.evaluate(() => window.__freeder.state.articles[0].id));
await page.waitForSelector('[data-testid="article-view"]');
await page.evaluate(() => { window.location.hash = ''; });
await page.waitForSelector('[data-testid="article-list"]');
console.log('state after hash reset:', await page.evaluate(() => ({
  currentArticleId: window.__freeder.state.currentArticleId,
  settingsOpen: window.__freeder.state.settingsOpen,
  hash: location.hash,
})));
await page.click('[data-testid="open-settings"]');
await page.waitForSelector('[data-testid="settings-drawer"]');
console.log('after open-settings:', await page.evaluate(() => ({
  settingsOpen: window.__freeder.state.settingsOpen,
  overlayVisible: getComputedStyle(document.querySelector('[data-testid="settings-overlay"]')).display,
  drawerRect: JSON.stringify(document.querySelector('[data-testid="settings-drawer"]').getBoundingClientRect()),
  btnRect: JSON.stringify(document.querySelector('[data-testid="check-updates"]').getBoundingClientRect()),
  hit: (() => {
    const b = document.querySelector('[data-testid="check-updates"]').getBoundingClientRect();
    const el = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
    return el ? el.tagName + '.' + String(el.className).split(' ').join('.') + (el.closest('[data-testid]') ? ' testid=' + el.closest('[data-testid]').dataset.testid : '') : 'null';
  })(),
})));
await browser.close();
