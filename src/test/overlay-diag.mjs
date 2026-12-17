import { chromium } from 'playwright';
const browser = await chromium.launch({ headless: true, executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
const context = await browser.newContext({ serviceWorkers: 'allow', viewport: { width: 800, height: 1280 } });
const page = await context.newPage();
await page.goto('http://127.0.0.1:8088/');
await page.waitForSelector('[data-testid="open-settings"]', { timeout: 15000 });
console.log(await page.evaluate(() => {
  const b = document.querySelector('[data-testid="open-settings"]');
  const r = b.getBoundingClientRect();
  const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
  const hit = document.elementFromPoint(cx, cy);
  const chain = [];
  let el = hit;
  while (el && chain.length < 8) { chain.push(el.tagName + (el.id ? '#' + el.id : '') + (el.getAttribute('data-testid') ? '[testid=' + el.getAttribute('data-testid') + ']' : '')); el = el.parentElement; }
  // find the svg the path belongs to
  const svg = hit && hit.ownerSVGElement;
  const svgInfo = svg ? {
    outer: svg.outerHTML.slice(0, 300),
    rect: JSON.stringify(svg.getBoundingClientRect()),
    parentChain: (() => { const c = []; let p = svg.parentElement; while (p && c.length < 6) { c.push(p.tagName + (p.className ? '.' + String(p.className).split(' ').join('.') : '')); p = p.parentElement; } return c.join(' < '); })(),
  } : null;
  return JSON.stringify({ btnRect: JSON.stringify(r), hit: hit ? hit.tagName : null, chain, svgInfo }, null, 2);
}));
await browser.close();
