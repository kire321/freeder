import { chromium } from 'playwright';
const browser = await chromium.launch({ headless: true, executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
const context = await browser.newContext({ serviceWorkers: 'allow', viewport: { width: 800, height: 1280 } });
const page = await context.newPage();
page.on('console', m => console.log('[console]', m.text()));
page.on('pageerror', e => console.log('[pageerror]', e.message));
await page.goto('http://127.0.0.1:8088/');
await page.waitForSelector('[data-testid="open-settings"]', { timeout: 15000 });

// path A: debug handle
console.log('A:', await page.evaluate(() => {
  const s = window.__freeder;
  if (!s) return 'no __freeder handle!';
  const before = s.state.settingsOpen;
  try { s.getHandler('onOpenSettings'); } catch (e) { return 'threw: ' + e.message; }
  return `before=${before} syncState=${s.state.settingsOpen}`;
}));
await page.waitForTimeout(400);
console.log('A after 400ms: state=', await page.evaluate(() => window.__freeder.state.settingsOpen),
  'drawer in DOM=', await page.evaluate(() => !!document.querySelector('[data-testid="settings-drawer"]')));

// path B: via button prop
console.log('B:', await page.evaluate(() => {
  const b = document.querySelector('[data-testid="open-settings"]');
  const k = Object.keys(b).find(x => x.startsWith('__reactProps$'));
  window.__freeder.apply({ settingsOpen: false }); // reset first
  b[k].onClick();
  return 'syncState=' + window.__freeder.state.settingsOpen;
}));
await page.waitForTimeout(400);
console.log('B after 400ms: state=', await page.evaluate(() => window.__freeder.state.settingsOpen),
  'drawer in DOM=', await page.evaluate(() => !!document.querySelector('[data-testid="settings-drawer"]')));

// does Store.setState actually trigger render? check version/state identity
console.log('C:', await page.evaluate(() => {
  const s = window.__freeder;
  const st = s.state;
  s.setState({ settingsOpen: true });
  return `sameStateObj=${s.state === st} settingsOpen=${s.state.settingsOpen}`;
}));
await page.waitForTimeout(400);
console.log('C after 400ms: drawer in DOM=', await page.evaluate(() => !!document.querySelector('[data-testid="settings-drawer"]')));
await browser.close();
