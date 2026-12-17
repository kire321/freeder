import { chromium } from 'playwright';
const BASE = 'http://127.0.0.1:8088';
const browser = await chromium.launch({ headless: true, executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
const context = await browser.newContext({ serviceWorkers: 'allow', viewport: { width: 800, height: 1280 } });
const page = await context.newPage();
page.on('console', m => console.log('[console]', m.type(), m.text().slice(0, 300)));
page.on('pageerror', e => console.log('[pageerror]', e.message));
await page.goto(BASE + '/', { waitUntil: 'load' });
await page.waitForSelector('[data-testid="empty-state"]', { timeout: 15000 });
await page.click('[data-testid="open-settings"]');
await page.waitForSelector('[data-testid="settings-drawer"]');
await page.fill('[data-testid="add-feed-input"]', `${BASE}/fixtures/feed-missing.xml`);
await page.click('[data-testid="add-feed-btn"]');
for (let i = 0; i < 10; i++) {
  await page.waitForTimeout(1000);
  const st = await page.evaluate(() => {
    const s = window.__freeder.state;
    return { syncing: s.syncing, status: s.feeds[0]?.status, error: (s.feeds[0]?.error || '').slice(0, 100), progress: s.syncProgress?.label || null };
  });
  console.log(i + 's', JSON.stringify(st));
  if (!st.syncing && st.status !== 'pending') break;
}
await browser.close();
