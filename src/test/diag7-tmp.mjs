import { chromium } from 'playwright';
const BASE = 'http://127.0.0.1:8088';
const browser = await chromium.launch({ headless: true, executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
const context = await browser.newContext({ serviceWorkers: 'allow', viewport: { width: 800, height: 1280 } });
const page = await context.newPage();
page.on('pageerror', (e) => console.log('[pageerror]', String(e)));
page.on('console', (m) => { if (m.type() === 'error') console.log('[console.error]', m.text().slice(0, 200)); });
await page.goto(BASE + '/', { waitUntil: 'load', timeout: 30000 });
await page.waitForSelector('[data-testid="empty-state"]', { timeout: 15000 });
await page.click('[data-testid="open-settings"]');
await page.waitForSelector('[data-testid="settings-drawer"]');
await page.fill('[data-testid="proxy-input"]', BASE + '/feed-proxy/?url=');
await page.click('[data-testid="proxy-save"]');
const urls = ['https://jasmi.news/feed', 'https://acoup.blog/feed/', 'https://abundanist.substack.com/feed', 'https://antoniustetrax.substack.com/feed'];
const opml = '<?xml version="1.0"?><opml version="1.0"><body>' + urls.map((u) => '<outline text="' + u + '" xmlUrl="' + u + '"/>').join('') + '</body></opml>';
await page.exposeFunction('dumpImport', (name, head) => {
  console.log('[import file]', name, '::', head);
});
await page.evaluate(() => {
  const orig = File.prototype.text;
  File.prototype.text = function () {
    const p = orig.call(this);
    p.then((t) => window.dumpImport(this.name, t.slice(0, 200)));
    return p;
  };
});
await page.setInputFiles('[data-testid="import-opml-file"]', { name: 'feeds.opml', mimeType: 'text/xml', buffer: Buffer.from(opml) });
await page.waitForTimeout(1500);
const afterImport = await page.evaluate(() => {
  const s = window.__freeder.state;
  return { toast: s.toast, feeds: s.feeds.map((f) => f.id + ' | ' + f.status), syncing: s.isSyncing };
});
console.log('[after import]', JSON.stringify(afterImport, null, 1));
await page.waitForFunction(() => {
  const s = window.__freeder && window.__freeder.state;
  return s && !s.isSyncing;
}, null, { timeout: 240000 });
const afterSync = await page.evaluate(() => {
  const s = window.__freeder.state;
  return { feeds: s.feeds.map((f) => f.id + ' [' + f.status + '] "' + f.title + '"'), articles: s.articles.length };
});
console.log('[after sync]', JSON.stringify(afterSync, null, 1));
await browser.close();
