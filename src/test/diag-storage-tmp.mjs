import { chromium } from 'playwright';
const BASE = 'http://127.0.0.1:8088';
const browser = await chromium.launch({ headless: true, executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
const context = await browser.newContext({ serviceWorkers: 'allow', viewport: { width: 800, height: 1280 } });
await context.addInitScript((base) => {
  localStorage.setItem('freeder-test-img-prefix', `${base}/img-proxy/?url=`);
}, BASE);
const page = await context.newPage();
page.on('console', (m) => { if (m.type() === 'error') console.log('[console.error]', m.text()); });
page.on('pageerror', (e) => console.log('[pageerror]', String(e)));
await page.goto(BASE + '/', { waitUntil: 'load', timeout: 30000 });
await page.waitForSelector('[data-testid="empty-state"]', { timeout: 15000 });
await page.click('[data-testid="open-settings"]');
await page.waitForSelector('[data-testid="settings-drawer"]');
for (const feed of ['feed-tech.xml', 'feed-comic.xml', 'feed-atom.xml']) {
  await page.fill('[data-testid="add-feed-input"]', `${BASE}/fixtures/${feed}`);
  await page.click('[data-testid="add-feed-btn"]');
  await page.waitForTimeout(300);
}
await page.click('[data-testid="sync-now"]');
// watch image-stats for 60s, dump every 10s
for (let i = 0; i < 6; i++) {
  await page.waitForTimeout(10000);
  const drawerCount = await page.locator('[data-testid="settings-drawer"]').count();
  const statsCount = await page.locator('[data-testid="image-stats"]').count();
  const stats = statsCount ? (await page.locator('[data-testid="image-stats"]').innerText()).replace(/\s+/g, ' ') : '(absent)';
  const storage = await page.locator('[data-testid="storage-status"]').count()
    ? (await page.locator('[data-testid="storage-status"]').innerText()).replace(/\s+/g, ' ') : '(absent)';
  const state = await page.evaluate(() => {
    const s = window.__freeder?.state;
    return s ? { feeds: s.feeds?.length, articles: s.articles?.length, syncing: s.isSyncing, imgStats: s.imageStats } : null;
  });
  console.log(`t=${(i + 1) * 10}s drawer=${drawerCount} statsEl=${statsCount} imageStats="${stats}"`);
  console.log(`   storage="${storage}" state=${JSON.stringify(state)}`);
  if (!s_is_syncing_done(state)) continue; else break;
}
function s_is_syncing_done(s) { return s && !s.syncing && s.feeds > 0; }
await browser.close();
