// A/B: does ANY React onClick work in this chromium + playwright?
import { chromium } from 'playwright';

async function tryBrowser(name, opts) {
  const browser = await chromium.launch({
    headless: true,
    executablePath: '/usr/bin/chromium',
    args: ['--no-sandbox'],
  });
  try {
    const context = await browser.newContext(opts.context || {});
    const page = await context.newPage();
    await page.goto('http://127.0.0.1:8099/index.html');
    await page.waitForSelector('#b', { timeout: 5000 });
    await page.click('#b');
    await page.waitForTimeout(300);
    const txt = await page.textContent('#b');
    console.log(`${name}: ${txt.includes('count=1') ? 'REACT CLICK WORKS' : 'BROKEN -> ' + txt}`);
  } catch (err) {
    console.log(`${name}: ERROR ${err.message.split('\n')[0]}`);
  } finally {
    await browser.close();
  }
}

await tryBrowser('plain-context', {});
await tryBrowser('sw-blocked', { context: { serviceWorkers: 'block' } });
