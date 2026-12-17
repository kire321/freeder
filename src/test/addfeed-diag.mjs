import { chromium } from 'playwright';
const BASE = 'http://127.0.0.1:8088';
const browser = await chromium.launch({ headless: true, executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
const context = await browser.newContext({ serviceWorkers: 'allow', viewport: { width: 800, height: 1280 } });
const page = await context.newPage();
page.on('console', m => console.log('[console]', m.type(), m.text().slice(0, 200)));
page.on('pageerror', e => console.log('[pageerror]', e.message));
await page.goto(BASE + '/', { waitUntil: 'load' });
await page.waitForSelector('[data-testid="empty-state"]', { timeout: 15000 });
await page.click('[data-testid="open-settings"]');
await page.waitForSelector('[data-testid="settings-drawer"]');
for (const feed of ['feed-tech.xml', 'feed-missing.xml']) {
  await page.fill('[data-testid="add-feed-input"]', `${BASE}/fixtures/${feed}`);
  await page.click('[data-testid="add-feed-btn"]');
  await page.waitForTimeout(300);
}
for (let i = 0; i < 12; i++) {
  await page.waitForTimeout(1000);
  const st = await page.evaluate(() => {
    const s = window.__freeder.state;
    return {
      feeds: s.feeds.map(f => ({ id: f.id, status: f.status, title: f.title, error: (f.error || '').slice(0, 80), articles: (s.articles || []).filter(a => a.feedId === f.id).length })),
      notices: [...document.querySelectorAll('[data-testid="notice-card"]')].map(n => n.dataset.kind),
      syncing: s.syncing, label: (s.syncProgress || {}).label || null, stats: s.imageStats,
      syncing: s.syncing,
      cards: document.querySelectorAll('[data-testid="article-card"]').length,
    };
  });
  console.log(i + 's', JSON.stringify(st));
  if (st.feeds.every(f => f.status !== 'pending') && i > 3) break;
}
await browser.close();
