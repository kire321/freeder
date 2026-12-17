import { chromium } from 'playwright';
const browser = await chromium.launch({ headless: true, executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
const context = await browser.newContext({ serviceWorkers: 'allow', viewport: { width: 800, height: 1280 } });
const page = await context.newPage();
await page.goto('http://127.0.0.1:8088/');
await page.waitForSelector('[data-testid="open-settings"]', { timeout: 15000 });

const cdp = await context.newCDPSession(page);
async function listenersFor(sel) {
  const doc = await cdp.send('DOM.getDocument', {});
  const q = await cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: sel });
  const obj = await cdp.send('DOM.resolveNode', { nodeId: q.nodeId });
  const res = await cdp.send('DOM.getEventListeners', { objectId: obj.object.objectId });
  return res.listeners.map(l => `${l.type}@${l.useCapture ? 'cap' : 'bub'}(${l.handler.description.slice(0, 60)})`);
}
console.log('#root listeners:', await listenersFor('#root'));
console.log('button listeners:', await listenersFor('[data-testid="open-settings"]'));
console.log('document listeners:', await listenersFor('body'));
await browser.close();
