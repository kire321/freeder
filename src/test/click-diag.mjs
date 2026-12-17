// Diagnose: dispatch bubbling click in live app, trace path to #root
import { chromium } from 'playwright';

const browser = await chromium.launch({ headless: true, executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
const context = await browser.newContext({ serviceWorkers: 'allow', viewport: { width: 800, height: 1280 } });
const page = await context.newPage();
page.on('console', m => console.log('[console]', m.text()));
page.on('pageerror', e => console.log('[pageerror]', e.message));
await page.goto('http://127.0.0.1:8088/');
await page.waitForSelector('[data-testid="open-settings"]', { timeout: 15000 });

// 1. capture/bubble trace on window + document + root
await page.evaluate(() => {
  window.__trace = [];
  for (const [name, el] of [['window', window], ['document', document], ['root', document.getElementById('root')]]) {
    el.addEventListener('click', (e) => window.__trace.push(`${name}:capture target=${e.target.id || e.target.dataset?.testid || e.target.tagName}`), true);
    el.addEventListener('click', (e) => window.__trace.push(`${name}:bubble target=${e.target.id || e.target.dataset?.testid || e.target.tagName}`), false);
  }
});

// 2. real playwright click
await page.click('[data-testid="open-settings"]');
await page.waitForTimeout(400);
console.log('after page.click, trace =', await page.evaluate(() => window.__trace));
console.log('drawer visible after page.click?', await page.isVisible('[data-testid="settings-drawer"]'));

// 3. synthetic bubbling click from JS
await page.evaluate(() => {
  window.__trace = [];
  const b = document.querySelector('[data-testid="open-settings"]');
  b.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
});
await page.waitForTimeout(400);
console.log('after synthetic, trace =', await page.evaluate(() => window.__trace));
console.log('drawer visible after synthetic?', await page.isVisible('[data-testid="settings-drawer"]'));

// 4. what listeners does the button element itself have via its onclick prop?
console.log('onclick prop:', await page.evaluate(() => {
  const b = document.querySelector('[data-testid="open-settings"]');
  return String(b.onclick).slice(0, 80);
}));

await browser.close();
