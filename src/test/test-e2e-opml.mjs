// E2E — OPML import/export roundtrip with the user's real 49-feed OPML.
// Verifies: import creates all feeds (trimmed URLs, deduped), export writes a
// valid OPML containing exactly the same set of feed URLs, re-import of the
// export adds nothing.
import { chromium } from 'playwright';
import fs from 'node:fs';

const BASE = process.argv[2] || 'http://127.0.0.1:8088';
const OPML = '/mnt/agents/temp/local rss_20261123_084519.opml';
let failures = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
};
process.on('uncaughtException', (e) => {
  fetch(`${BASE}/__control__?offline=0`).finally(() => { console.error(e); process.exit(1); });
});

const inputXml = fs.readFileSync(OPML, 'utf8');
const inputUrls = [...new Set([...inputXml.matchAll(/xmlUrl="([^"]+)"/g)].map((m) => m[1].trim()))];
console.log(`input OPML has ${inputUrls.length} unique feed URLs`);

const browser = await chromium.launch({ headless: true, executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
const context = await browser.newContext({ serviceWorkers: 'allow', viewport: { width: 800, height: 1280 } });
// Keep the sync engine off the real network: no proxy configured, but the
// feeds go straight to error — that is fine for this test.
const page = await context.newPage();
await page.goto(BASE + '/', { waitUntil: 'load' });
await page.waitForSelector('[data-testid="empty-state"]', { timeout: 15000 });

await page.click('[data-testid="open-settings"]');
await page.waitForSelector('[data-testid="settings-drawer"]');

// ---- import ----
await page.locator('[data-testid="import-opml-file"]').setInputFiles(OPML);
await page.waitForFunction((n) => window.__freeder.state.feeds.length === n, inputUrls.length, { timeout: 30000 });
const imported = await page.evaluate(() => window.__freeder.state.feeds);
check('all feeds imported from the real OPML', imported.length === inputUrls.length,
  `${imported.length}/${inputUrls.length}`);
const importedUrls = new Set(imported.map((f) => f.url));
const missing = inputUrls.filter((u) => !importedUrls.has(u));
check('every input xmlUrl present (trimmed)', missing.length === 0, missing.slice(0, 3).join(', '));
check('no duplicate feeds after import', importedUrls.size === imported.length);

// ---- export ----
const [download] = await Promise.all([
  page.waitForEvent('download', { timeout: 15000 }),
  page.click('[data-testid="export-opml"]'),
]);
const exportPath = '/tmp/freeder-export-test.opml';
await download.saveAs(exportPath);
const exportedXml = fs.readFileSync(exportPath, 'utf8');
const exportedUrls = [...new Set([...exportedXml.matchAll(/xmlUrl="([^"]+)"/g)].map((m) => m[1]))];
check('export preserves the full feed set', exportedUrls.length === inputUrls.length,
  `${exportedUrls.length}/${inputUrls.length}`);
const exportedSet = new Set(exportedUrls);
check('export round-trips exactly the same URLs',
  inputUrls.every((u) => exportedSet.has(u)),
  inputUrls.filter((u) => !exportedSet.has(u)).slice(0, 3).join(', '));
check('exported file is valid OPML', /<opml[^>]*version/m.test(exportedXml) && /<\/opml>\s*$/m.test(exportedXml));

// ---- re-import of the export adds nothing (dedupe) ----
await page.locator('[data-testid="import-opml-file"]').setInputFiles(exportPath);
await page.waitForTimeout(1000);
check('re-importing the export adds zero feeds',
  await page.evaluate(() => window.__freeder.state.feeds.length) === inputUrls.length);

await browser.close();
console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
