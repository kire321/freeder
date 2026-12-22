// E2E — 2026-12-08 image-corruption self-heal (the SMBC incident):
//   1. The old freeder-proxy worker round-tripped upstream bodies through
//      JavaScript text(), re-encoding non-UTF-8 bytes as U+FFFD. Feed/article
//      HTML is text and survived; BINARY images fetched through the proxy
//      were cached as HTTP 200 + right content-type + garbage bytes. Hosts
//      without ACAO (smbc-comics.com) always take the proxy route in
//      CACHE_URLS (direct CORS → proxy → opaque), so every SMBC comic image
//      was silently corrupt. This suite stands up a corrupting proxy that
//      mimics that bug exactly and proves the full cycle.
//   2. Membership is not decodability: the app's verify pass must decode-
//      check cached images (SW VERIFY_IMAGES), treat undecodable ones as
//      repairable, and PERSIST verified stamps so steady-state syncs only
//      decode new URLs.
//   3. With the proxy fixed, the next sync re-fetches clean bytes and the
//      article renders fully offline; flipping corruption back on must NOT
//      re-corrupt already-verified entries.
// Run with proxy-server.py serving dist/:
//   python3 src/test/proxy-server.py 8088 dist/ &
//   node src/test/test-e2e-imgverify.mjs
import { chromium } from 'playwright';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = process.argv[2] || 'http://127.0.0.1:8088';
const IMG_ORIGIN = 'http://127.0.0.1:8095';
const BAD_PROXY = 'http://127.0.0.1:8096';
const PIC_A = `${IMG_ORIGIN}/pic-a.png`;
const COMIC = `${BASE}/fixtures/img-comic.png`;

let failures = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
};

// --- second origin: real PNG bytes, NO CORS headers -------------------------
// Direct CORS from the app origin must fail, forcing the proxy route — the
// SMBC preconditions (smbc-comics.com sends no ACAO either; verified).
const pngBytes = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'img-comic.png'));
const imgServer = http.createServer((req, res) => {
  if (req.url === '/pic-a.png' || req.url === '/opaque-only.png') {
    res.writeHead(200, { 'Content-Type': 'image/png' });
    res.end(pngBytes);
  } else {
    res.writeHead(404); res.end();
  }
});
await new Promise((r) => imgServer.listen(8095, '127.0.0.1', r));

// --- corrupting proxy: the old worker bug, reproducibly ---------------------
// ?url=<target> like the real proxy; corrupt=1 does the text() round-trip
// (binary → mojibake), corrupt=0 passes bytes through. Always ACAO:*.
let corrupt = true;
let proxiedImages = 0;
const proxiedLog = [];
const badProxy = http.createServer(async (req, res) => {
  const u = new URL(req.url, BAD_PROXY);
  if (u.pathname === '/__control__') {
    if (u.searchParams.has('corrupt')) corrupt = u.searchParams.get('corrupt') === '1';
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ corrupt, proxiedImages, log: proxiedLog.slice(-12) }));
    return;
  }
  const target = u.searchParams.get('url');
  if (!target) { res.writeHead(400); res.end(); return; }
  proxiedImages++;
  proxiedLog.push(target);
  try {
    const up = await fetch(target);
    const body = corrupt
      ? Buffer.from(await up.text(), 'utf8')
      : Buffer.from(await up.arrayBuffer());
    res.writeHead(up.status, {
      'Content-Type': up.headers.get('content-type') || 'application/octet-stream',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
    });
    res.end(body);
  } catch (e) {
    res.writeHead(502, { 'Access-Control-Allow-Origin': '*' });
    res.end(String(e));
  }
});
await new Promise((r) => badProxy.listen(8096, '127.0.0.1', r));
const badControl = async (q) => (await fetch(`${BAD_PROXY}/__control__?${q}`)).json();

process.on('uncaughtException', (e) => { console.error(e); process.exit(1); });

const browser = await chromium.launch({ headless: true, executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
const context = await browser.newContext({ serviceWorkers: 'allow', viewport: { width: 800, height: 1280 } });
const page = await context.newPage();

const triggerSync = async () => {
  await page.evaluate(() => window.__freeder.getHandler('onSyncFeeds'));
  await page.waitForFunction(() => !window.__freeder.state.isSyncing, null, { timeout: 120000 });
};
const verifiedOf = (u) => page.evaluate((x) => window.__freeder.state.verifiedImages?.[x] || null, u);
const openArticle = async (title) => {
  // Purge the HTTP/memory image cache before asserting on rendering: the
  // card thumbnail may have loaded this image DIRECTLY (SW cache miss →
  // network) with good bytes while the sync was still writing the corrupt
  // entry, and Chromium's image cache would then mask the corrupt CacheStorage
  // copy in the article view (timing flake — renders faster after the
  // 2026-12-09 list-perf work made it common). Clearing forces the assertion
  // to exercise the SW-cached entry, which is what the suite is about.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.clearBrowserCache');
  await cdp.detach();
  await page.evaluate((t) => {
    const a = window.__freeder.state.articles.find((x) => x.title === t);
    window.location.hash = `/article/${encodeURIComponent(a.id)}`;
  }, title);
  await page.waitForFunction((t) => {
    const a = window.__freeder.state.articles.find((x) => x.title === t);
    return window.__freeder.state.currentArticleId === a.id;
  }, title, { timeout: 8000 });
  await page.waitForTimeout(800); // img error events + placeholder swap
};
const articleImgReport = () => page.evaluate(() => {
  const imgs = [...document.querySelectorAll('.freeder-article img')];
  return {
    imgs: imgs.map((i) => ({ src: i.src, ok: i.complete && i.naturalWidth > 0 })),
    placeholders: document.querySelectorAll('.freeder-img-missing').length,
  };
});
const stateOf = (title) => page.evaluate((t) => {
  const a = window.__freeder.state.articles.find((x) => x.title === t);
  return a ? a.dlState : null;
}, title);

// ---------- STEP 1: corrupt proxy ON — reproduce the SMBC failure -----------
console.log('STEP 1: boot with corrupting proxy, add feed, sync twice');
await page.goto(BASE + '/', { waitUntil: 'load', timeout: 30000 });
await page.waitForSelector('[data-testid="empty-state"]', { timeout: 15000 });
await page.waitForTimeout(1500);
await page.click('[data-testid="open-settings"]');
await page.waitForSelector('[data-testid="settings-drawer"]');
await page.fill('[data-testid="proxy-input"]', `${BAD_PROXY}/?url={url}`);
await page.click('[data-testid="proxy-save"]');
await page.fill('[data-testid="add-feed-input"]', `${BASE}/fixtures/feed-imgverify.xml`);
await page.click('[data-testid="add-feed-btn"]');
await page.waitForTimeout(500);
await page.click('[data-testid="close-settings"]');
await page.waitForFunction(() => !window.__freeder.state.isSyncing, null, { timeout: 120000 });
await triggerSync(); // steady-state sync: article reaches 'offline', images cached

check('article reached offline (downloaded)', (await stateOf('Comic Verify')) === 'offline');
let stats = await badControl('stats');
check('images took the proxy route (direct CORS failed as designed)', stats.proxiedImages >= 1,
  `${stats.proxiedImages} proxied`);
let keep = await page.evaluate(() => window.__freeder.state.keepUrls || []);
check('keep-set has both article images', keep.includes(PIC_A) && keep.includes(COMIC),
  `${keep.length} urls`);
// The second sync's verify pass decoded both: the same-origin image survived,
// the proxied one was undecodable and the repair re-fetch (still corrupt)
// could not verify it.
check('same-origin image decode-verified', (await verifiedOf(COMIC)) === 1);
check('corrupted proxied image NOT verified (membership ≠ decodability)',
  (await verifiedOf(PIC_A)) === null);
const countAfterCorruptSync = (await badControl('stats')).proxiedImages;
check('repair pass re-fetched the corrupted image', countAfterCorruptSync >= 2,
  `${countAfterCorruptSync} proxied`);

await openArticle('Comic Verify');
let report = await articleImgReport();
console.log('   [render]', JSON.stringify(report));
check('corrupted image shows the offline placeholder (the SMBC symptom)', report.placeholders === 1);
check('good image still renders', report.imgs.length === 1 && report.imgs[0].ok);

// ---------- STEP 2: proxy fixed — self-heal on the next sync ----------------
console.log('STEP 2: corruption off — sync must re-fetch clean bytes and verify');
await badControl('corrupt=0');
await page.evaluate(() => { window.location.hash = ''; });
await page.waitForSelector('[data-testid="article-list"]', { timeout: 8000 });
await triggerSync();
check('corrupted image re-fetched and verified after proxy fix', (await verifiedOf(PIC_A)) === 1);
await openArticle('Comic Verify');
report = await articleImgReport();
console.log('   [render]', JSON.stringify(report));
check('no placeholders after heal', report.placeholders === 0);
check('both images render', report.imgs.length === 2 && report.imgs.every((i) => i.ok));

// ---------- STEP 3: corruption back ON — verified entries must be stable ----
console.log('STEP 3: corruption on again — no re-fetch of verified images');
await badControl('corrupt=1');
await page.evaluate(() => { window.location.hash = ''; });
await page.waitForSelector('[data-testid="article-list"]', { timeout: 8000 });
const picACount = (stats) => (stats.log || []).filter((u) => u.includes('pic-a.png')).length;
const beforeLog = picACount(await badControl('stats'));
await triggerSync();
const afterStats = await badControl('stats');
console.log('   [proxy log]', JSON.stringify(afterStats.log));
check('sync did not re-fetch the verified image', picACount(afterStats) === beforeLog,
  `pic-a proxied ${beforeLog} -> ${picACount(afterStats)} (feeds always proxy — ignored)`);
await openArticle('Comic Verify');
report = await articleImgReport();
console.log('   [render]', JSON.stringify(report));
check('images still render (verified entries untouched)', report.placeholders === 0 && report.imgs.every((i) => i.ok));

// ---------- STEP 4: opaque entries must NOT fail decode-verify -------------
// 2026-12-21 bug #1 root cause on PWA: verifyImages called resp.arrayBuffer()
// on OPAQUE responses — opaque bodies are script-invisible (byteLength 0), so
// every opaque cached image was declared "undecodable", deleted by the app
// and re-fetched on every sync; any re-fetch failure left the article with a
// permanently missing image ("random images missing"). The SW must mark
// opaque entries verified without touching their bodies.
console.log('STEP 4: opaque CacheStorage entries pass VERIFY_IMAGES (never deleted as 0-byte)');
const opaqueUrl = `${IMG_ORIGIN}/opaque-only.png`;
const opaqueVerify = await page.evaluate(async (u) => {
  const cacheName = 'freeder-opaque-regression-test';
  const cache = await caches.open(cacheName);
  // Put a REAL opaque no-cors response into a freeder-* cache.
  const resp = await fetch(u, { mode: 'no-cors' });
  await cache.put(new Request(u, { mode: 'no-cors' }), resp);
  const cachedBefore = await cache.match(u, { ignoreVary: true });
  const sw = navigator.serviceWorker.controller || (await navigator.serviceWorker.ready).active;
  const result = await new Promise((resolve, reject) => {
    const id = 987654;
    const timer = setTimeout(() => reject(new Error('VERIFY_IMAGES timed out')), 30000);
    const onMsg = (ev) => {
      if (ev.data?.type === 'VERIFY_IMAGES_DONE' && ev.data?.id === id) {
        clearTimeout(timer);
        navigator.serviceWorker.removeEventListener('message', onMsg);
        resolve(ev.data.result);
      }
    };
    navigator.serviceWorker.addEventListener('message', onMsg);
    sw.postMessage({ type: 'VERIFY_IMAGES', urls: [u], id });
  });
  const stillThere = !!(await cache.match(u, { ignoreVary: true }));
  await caches.delete(cacheName);
  return { type: cachedBefore?.type, verified: result.verified, undecodable: result.undecodable, stillThere };
}, opaqueUrl);
console.log('   [opaque verify]', JSON.stringify(opaqueVerify));
check('test put a genuine opaque response (type === opaque)', opaqueVerify.type === 'opaque', opaqueVerify.type);
check('SW marks opaque entry verified (not undecodable from 0-byte arrayBuffer)',
  opaqueVerify.verified.includes(opaqueUrl) && opaqueVerify.undecodable.length === 0,
  JSON.stringify(opaqueVerify));
check('opaque entry still in cache after verify', opaqueVerify.stillThere);

await browser.close();
imgServer.close();
badProxy.close();
console.log(failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
