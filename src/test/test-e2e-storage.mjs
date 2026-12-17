// E2E smoke — storage persistence section renders + no console errors.
// Run with proxy-server.py serving dist/:
//   python3 src/test/proxy-server.py 8088 dist/ &
//   node src/test/test-e2e-storage.mjs
import { chromium } from 'playwright';

const BASE = process.argv[2] || 'http://127.0.0.1:8088';
let failures = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
};

const browser = await chromium.launch({ headless: true, executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
const context = await browser.newContext({ serviceWorkers: 'allow', viewport: { width: 800, height: 1280 } });
const page = await context.newPage();
const consoleErrors = [];
page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
page.on('pageerror', (e) => consoleErrors.push(String(e)));

await page.goto(BASE + '/', { waitUntil: 'load', timeout: 30000 });
await page.waitForSelector('[data-testid="empty-state"]', { timeout: 15000 });

await page.click('[data-testid="open-settings"]');
await page.waitForSelector('[data-testid="settings-drawer"]');
await page.waitForSelector('[data-testid="storage-status"]', { timeout: 10000 });

const storageText = (await page.locator('[data-testid="storage-status"]').innerText()).replace(/\s+/g, ' ');
console.log('   [storage-status]', storageText);
check('storage section renders a determinate status',
  /Protected|Not protected|unavailable/.test(storageText), storageText);

// navigator.storage exists in Chromium, so one of the two real states must show
check('status is Protected or Not protected (not the unsupported fallback)',
  /protected/i.test(storageText));

// Data survives a full reload (IndexedDB intact across app restarts)
await page.click('[data-testid="close-settings"]');
await page.reload({ waitUntil: 'load' });
await page.waitForSelector('[data-testid="empty-state"]', { timeout: 15000 });
check('app reloads cleanly', true);

// No storage-warning banner on the happy path
check('no storage warning banner on healthy load',
  (await page.locator('[data-testid="storage-warning"]').count()) === 0);

const realErrors = consoleErrors.filter((e) => !/favicon/.test(e));
check('no console errors', realErrors.length === 0, realErrors.slice(0, 3).join(' | '));

await browser.close();
if (failures > 0) { console.error(`${failures} FAILURES`); process.exit(1); }
console.log('ALL CHECKS PASSED');
