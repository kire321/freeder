import { chromium } from 'playwright';
const browser = await chromium.launch({ headless: true, executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
const context = await browser.newContext({ serviceWorkers: 'allow', viewport: { width: 800, height: 1280 } });
const page = await context.newPage();
page.on('pageerror', e => console.log('[pageerror]', e.message));
await page.goto('http://127.0.0.1:8088/');
await page.waitForSelector('[data-testid="open-settings"]', { timeout: 15000 });

console.log(await page.evaluate(() => {
  const b = document.querySelector('[data-testid="open-settings"]');
  const root = document.getElementById('root');
  const propsKey = Object.keys(b).find(k => k.startsWith('__reactProps$'));
  const fiberKey = Object.keys(b).find(k => k.startsWith('__reactFiber$'));
  const containerKey = Object.keys(root).find(k => k.startsWith('__reactContainer$'));
  const props = propsKey ? b[propsKey] : null;
  const out = {
    propsKey, fiberKey, containerKey,
    propNames: props ? Object.keys(props) : null,
    onClickType: props ? typeof props.onClick : null,
    onClickStr: props && props.onClick ? String(props.onClick).slice(0, 120) : null,
  };
  // call the prop onClick directly
  if (props && typeof props.onClick === 'function') {
    try { props.onClick({ stopPropagation(){}, preventDefault(){} }); out.directCall = 'ok, drawer=' + !!document.querySelector('[data-testid="settings-drawer"]'); }
    catch (e) { out.directCall = 'threw: ' + e.message; }
  }
  return JSON.stringify(out, null, 2);
}));
await page.waitForTimeout(300);
console.log('drawer now visible?', await page.isVisible('[data-testid="settings-drawer"]'));
await browser.close();
