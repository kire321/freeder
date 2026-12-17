// E2E — the settings-drawer UPDATE BUTTON (thai-rpg lesson): a new deploy must
// install WITHOUT wiping the offline cache. Simulates a v2 deploy by bumping
// the SW cache name in dist/sw.js mid-run, clicks "Check for updates", and
// verifies: page reloads, update toast shows, NEW SW is active, and the
// previously cached article + images still render offline (old caches kept).
import { chromium } from 'playwright';
import fs from 'node:fs';

const BASE = process.argv[2] || 'http://127.0.0.1:8088';
const DIST_SW = '/mnt/agents/output/app/dist/sw.js';
let failures = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
};
const control = async (q) => {
  const r = await fetch(`${BASE}/__control__?${q}`);
  console.log('   [control]', await r.text());
};
process.on('uncaughtException', (e) => {
  fetch(`${BASE}/__control__?offline=0`).finally(() => { console.error(e); process.exit(1); });
});

const browser = await chromium.launch({ headless: true, executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
const context = await browser.newContext({ serviceWorkers: 'allow', viewport: { width: 800, height: 1280 } });
await context.addInitScript((base) => {
  localStorage.setItem('freeder-test-img-prefix', `${base}/img-proxy/?url=`);
}, BASE);
const page = await context.newPage();

const swVersion = () => page.evaluate(async () => {
  const reg = await navigator.serviceWorker.ready;
  return await new Promise((resolve) => {
    const sw = reg.active;
    if (!sw) return resolve(null);
    const timer = setTimeout(() => resolve('timeout'), 5000);
    navigator.serviceWorker.addEventListener('message', function h(e) {
      if (e.data?.type === 'SW_VERSION') { clearTimeout(timer); resolve(e.data.cacheName); }
    });
    sw.postMessage('GET_SW_VERSION');
  });
});

console.log('STEP 1: boot on v1, sync fixture feed, cache its images');
await page.goto(BASE + '/', { waitUntil: 'load' });
await page.waitForSelector('[data-testid="empty-state"]', { timeout: 15000 });
await page.click('[data-testid="open-settings"]');
await page.fill('[data-testid="add-feed-input"]', `${BASE}/fixtures/feed-comic.xml`);
await page.click('[data-testid="add-feed-btn"]');
await page.waitForTimeout(4000);
const v1 = await swVersion();
console.log('   v1 cache:', v1);

// make sure the article + image are cached before the "deploy"
await page.evaluate((id) => { window.location.hash = `/article/${encodeURIComponent(id)}`; },
  await page.evaluate(() => window.__freeder.state.articles[0].id));
await page.waitForSelector('[data-testid="article-view"]');
await page.waitForFunction(() => {
  const imgs = [...document.querySelectorAll('.freeder-article img')];
  return imgs.length > 0 && imgs.every((i) => i.complete && i.naturalWidth > 0);
}, null, { timeout: 15000 });
check('v1: article images cached and rendering', true);
const articleId = await page.evaluate(() => window.__freeder.state.currentArticleId);

console.log('STEP 2: simulate a v2 deploy (bump SW cache name in dist/)');
const swText = fs.readFileSync(DIST_SW, 'utf8');
const v1Tag = v1.replace('freeder-', '');
const v2Tag = v1Tag + '-u2';
if (!swText.includes(v1Tag)) {
  check('dist/sw.js matches the live SW version (rebuild needed)', false, v1Tag);
  process.exit(1);
}
fs.writeFileSync(DIST_SW, swText.split(v1Tag).join(v2Tag));
console.log('   bumped', v1Tag, '->', v2Tag);

console.log('STEP 3: click "Check for updates" -> page reloads with update toast');
await page.evaluate(() => { window.location.hash = ''; });
await page.waitForSelector('[data-testid="article-list"]');
await page.click('[data-testid="open-settings"]');
await page.waitForSelector('[data-testid="settings-drawer"]');
await Promise.all([
  page.waitForNavigation({ waitUntil: 'load', timeout: 30000 }).catch(() => {}),
  page.click('[data-testid="check-updates"]'),
]);
await page.waitForSelector('[data-testid="article-list"], [data-testid="empty-state"]', { timeout: 15000 });
const toast = await page.locator('[data-testid="toast"]').innerText().catch(() => '');
check('update toast shown after reload', /Updated|version/i.test(toast), toast.slice(0, 60));
const v2 = await swVersion();
check('new SW version is active after update button', v2 === `freeder-${v2Tag}`, `${v1} -> ${v2}`);

console.log('STEP 4: airplane mode — cached article MUST still render after the update');
await control('offline=1');
await page.reload({ waitUntil: 'load' }).catch(() => {});
await page.waitForSelector('[data-testid="article-list"]', { timeout: 15000 });
await page.evaluate((id) => { window.location.hash = `/article/${encodeURIComponent(id)}`; }, articleId);
await page.waitForSelector('[data-testid="article-view"]', { timeout: 10000 });
const imgsOk = await page.evaluate(() => {
  const imgs = [...document.querySelectorAll('.freeder-article img')];
  return imgs.length > 0 && imgs.every((i) => i.complete && i.naturalWidth > 0);
});
check('offline content SURVIVED the app update (old caches kept)', imgsOk);
await control('offline=0');
await browser.close();
console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
