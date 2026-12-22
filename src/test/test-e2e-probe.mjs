// Single-feed integration probes — the regression GATE that replaces most of
// the offline e2e suites' value (see topic/test-strategy.md). Each probe drives
// the REAL app + service worker against ONE recorded feed, asserts data-level
// integrity, and finishes in seconds. Run:
//
//   node src/test/test-e2e-probe.mjs
//
// Every probe gets its OWN proxy subprocess on an ephemeral port, spawned and
// torn down here — the __control__ state is global per proxy, so sharing one
// proxy across suites is how the 2026-12-02 poisoning happened. Never again.
import { chromium } from 'playwright';
import { fileURLToPath } from 'url';
import { spawn } from 'child_process';
import net from 'net';
import fs from 'fs';
import path from 'path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP = path.join(HERE, '..', '..');
const DIST = path.join(APP, 'dist');
const BODIES = path.join(HERE, 'fixtures', 'bodies');
const golden = (f) => JSON.parse(fs.readFileSync(path.join(BODIES, f), 'utf8'));
const GRIZZLE_GOLDEN = golden('grizzle-signed-srcset.html.golden.json');

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (cond) pass++; else fail++;
};

const freePort = () => new Promise((res) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => {
    const p = s.address().port; s.close(() => res(p));
  });
});

// Spawn a replay-mode proxy, wait for it, guarantee teardown.
async function withProxy(fn) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn('python3', [path.join(HERE, 'proxy-server.py'), String(port), DIST], { stdio: ['ignore', 'pipe', 'pipe'] });
  let up = false;
  for (let i = 0; i < 100 && !up; i++) {
    await new Promise((r) => setTimeout(r, 100));
    try { const r = await fetch(`${base}/__control__`); up = r.ok; } catch { /* not up yet */ }
  }
  if (!up) { console.error('proxy failed to start on', port); child.kill('SIGKILL'); process.exit(1); }
  try {
    await fn(base, port);
  } finally {
    child.kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 300));
  }
}

// Drive the app: boot with a one-feed OPML, configure proxies, sync, and hand
// back the page + helpers. Each probe calls this fresh (new browser context =
// clean SW + storage).
async function bootFeed(browser, base, feedUrl) {
  const opml = `<?xml version="1.0"?>\n<opml version="1.0"><body>\n  <outline text="probe" xmlUrl="${feedUrl}"/>\n</body></opml>`;
  const opmlPath = `/tmp/probe-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.opml`;
  fs.writeFileSync(opmlPath, opml);

  const context = await browser.newContext({ serviceWorkers: 'allow', viewport: { width: 800, height: 1280 } });
  await context.addInitScript((b) => {
    localStorage.setItem('freeder-test-img-prefix', `${b}/img-proxy/?url=`);
  }, base);
  const page = await context.newPage();
  page.on('pageerror', (e) => console.log('   [pageerror]', String(e).slice(0, 120)));
  await page.goto(base + '/', { waitUntil: 'load' });
  await page.waitForSelector('[data-testid="empty-state"]', { timeout: 15000 });
  await page.waitForFunction(() => navigator.serviceWorker?.controller != null, null, { timeout: 20000 });
  await page.evaluate(() => navigator.serviceWorker.controller.postMessage('FREEDER_TEST_BLOCK_REMOTE'));
  await page.click('[data-testid="open-settings"]');
  await page.waitForSelector('[data-testid="settings-drawer"]');
  await page.fill('[data-testid="proxy-input"]', `${base}/feed-proxy/?url=`);
  await page.click('[data-testid="proxy-save"]');
  await page.locator('[data-testid="import-opml-file"]').setInputFiles(opmlPath);
  await page.waitForFunction(() => window.__freeder?.state?.feeds?.length >= 1, null, { timeout: 15000 });

  const waitIdle = () => page.waitForFunction(() => {
    const s = window.__freeder?.state;
    return s && !s.isSyncing && !s.feeds.some((f) => f.status === 'pending');
  }, null, { timeout: 120000 });

  await page.click('[data-testid="sync-now"]');
  await waitIdle();
  return { page, context, waitIdle, cleanup: async () => { await context.close(); fs.rmSync(opmlPath, { force: true }); } };
}

// Isolation: a crash in one probe must not kill the run — the other
// probes still execute and the crash is reported as a failed check.
const probe = async (name, fn) => {
  try {
    await withProxy(fn);
  } catch (e) {
    check(`${name} probe crashed`, false, String(e && e.message || e).slice(0, 200));
  }
};

const downloadArticle = async (page, waitIdle, match) => {
  const id = await page.evaluate((m) => {
    const s = window.__freeder.state;
    const a = s.articles.find((x) => x.link.includes(m) || x.title.includes(m));
    if (!a) return null;
    // Pin the specimen at exactly one day old so the download-retention
    // gate (DOWNLOAD_TTL_MS) is deterministic regardless of when the
    // recording was made — this is what the freeder-test-now-offset
    // hook in Store.tsx exists for.
    if (a.publishedAt) {
      localStorage.setItem('freeder-test-now-offset',
        String((a.publishedAt + 86400000) - Date.now()));
    }
    window.__freeder.getHandler('onSetDownloadIntent', a.id, true, false);
    return a.id;
  }, match);
  if (!id) return null;
  await page.waitForFunction((aid) => {
    const a = window.__freeder.state.articles.find((x) => x.id === aid);
    return a && (a.dlState === 'offline' || a.dlState === 'failed');
  }, id, { timeout: 120000 });
  await waitIdle();
  return page.evaluate((aid) => window.__freeder.state.articles.find((x) => x.id === aid), id);
};

const browser = await chromium.launch({ headless: true, executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
try {
  // ------------------------------------------------------------------
  console.log('\nPROBE A — Grizzle: comma-srcset integrity end to end');
  console.log('  (the "Have US Treasuries" bug class: signed URLs with unencoded');
  console.log('   commas must survive sync, storage, and rendering intact)');
  await probe('A', async (base) => {
    const { page, context, waitIdle, cleanup } = await bootFeed(browser, base, 'https://research.grizzle.com/feed');
    const art = await downloadArticle(page, waitIdle, 'have-us-treasuries');
    check('article found and downloaded', !!art && art.dlState === 'offline',
      art ? `dlState=${art.dlState}` : 'not found');
    if (art) {
      // The test img-prefix (freeder-test-img-prefix) may be baked into a
      // few stored URLs — normalize back to the raw upstream URL before
      // comparing identity with the golden set.
      const norm = (u) => {
        const m = u.match(/\/img-proxy\/\?url=(.*)$/);
        return m ? decodeURIComponent(m[1]) : u;
      };
      const storedNorm = (art.imageUrls || []).map(norm);
      // Order-insensitive SET equality: the 2026-12-21 bug #1 fix collects
      // primary src URLs before srcset variants, so stored order is now
      // primary-first, not harvested document order. The integrity invariant
      // is the exact URL set — every signed comma URL verbatim, none lost.
      const eq = storedNorm.length === GRIZZLE_GOLDEN.imageUrls.length
        && storedNorm.every((u) => GRIZZLE_GOLDEN.imageUrls.includes(u));
      check('stored imageUrls EXACTLY equal the golden set', eq,
        `${(art.imageUrls || []).length} stored vs ${GRIZZLE_GOLDEN.imageUrls.length} golden`);
      if (!eq) {
        const extra = storedNorm.filter((u) => !GRIZZLE_GOLDEN.imageUrls.includes(u));
        const lost = GRIZZLE_GOLDEN.imageUrls.filter((u) => !storedNorm.includes(u));
        if (extra.length) console.log('   stored-but-not-golden:', extra.slice(0, 2));
        if (lost.length) console.log('   golden-but-not-stored:', lost.slice(0, 2));
      }
      // Rendered DOM: no image is wrapped in a lightbox anchor.
      await page.evaluate((aid) => { window.location.hash = `/article/${encodeURIComponent(aid)}`; }, art.id);
      await page.waitForSelector('[data-testid="article-view"]', { timeout: 10000 });
      const lightbox = await page.evaluate(() => {
        const root = document.querySelector('.freeder-article');
        return [...root.querySelectorAll('a')].filter((a) => /\.(png|jpe?g|gif|webp|avif)([?#]|$)/i.test(a.getAttribute('href') || '')).length;
      });
      check('rendered article has no lightbox image anchors', lightbox === 0, `${lightbox} found`);
      const imgCount = await page.evaluate(() => document.querySelectorAll('.freeder-article img').length);
      check('rendered article shows images', imgCount > 0, `${imgCount} img elements`);
    }
    await cleanup();
  });

  // ------------------------------------------------------------------
  console.log('\nPROBE B — proxy query identity');
  console.log('  (the stored URL must be BYTE-IDENTICAL to what the app requests:');
  console.log('   an entity-encoding drift makes the proxy miss and the image 404s)');
  await probe('B', async (base) => {
    const { page, waitIdle, cleanup } = await bootFeed(browser, base, 'https://research.grizzle.com/feed');
    const art = await downloadArticle(page, waitIdle, 'have-us-treasuries');
    if (!art) { check('article downloaded (prereq for identity probe)', false, 'not found'); await cleanup(); return; }
    let okCount = 0;
    const bad = [];
    for (const u of art.imageUrls || []) {
      const r = await fetch(`${base}/img-proxy/?url=${encodeURIComponent(u)}`);
      if (r.status === 200) okCount++;
      else bad.push(`${r.status} ${u.slice(0, 80)}`);
    }
    check('every stored imageUrl replays 200 byte-identical', bad.length === 0,
      `${okCount}/${(art.imageUrls || []).length} ok` + (bad.length ? ' — ' + bad.slice(0, 2).join(' | ') : ''));
    await cleanup();
  });

  // ------------------------------------------------------------------
  console.log('\nPROBE C — Ghost paywall: notice + featured og:image offline');
  await probe('C', async (base) => {
    const { page, waitIdle, cleanup } = await bootFeed(browser, base, 'https://paulkedrosky.com/rss/');
    // Match the PINNED specimen ('venezuela-bet'), not just any article
    // whose slug starts the same way — newer matching posts are not in the
    // fixture cache and would (correctly) fail the replay.
    const art = await downloadArticle(page, waitIdle, 'venezuela-bet');
    check('paywalled article found and downloaded', !!art && art.dlState === 'offline',
      art ? `dlState=${art.dlState}` : 'not found');
    if (art) {
      const html = art.contentHTML || '';
      check('paywall notice stored in article html', html.includes('freeder-paywall-notice'));
      check('featured og:image figure stored', html.includes('freeder-featured'));
      const ogCached = (art.imageUrls || []).some((u) =>
        decodeURIComponent(u).includes('paulkedrosky.com/content/images/'));
      check('og:image URL collected for caching', ogCached, (art.imageUrls || []).join(', ').slice(0, 120));
      await page.evaluate((aid) => { window.location.hash = `/article/${encodeURIComponent(aid)}`; }, art.id);
      await page.waitForSelector('[data-testid="article-view"]', { timeout: 10000 });
      await page.waitForFunction(() => {
        const imgs = [...document.querySelectorAll('.freeder-article img')];
        return imgs.length > 0 && imgs.every((i) => i.complete);
      }, null, { timeout: 20000 }).catch(() => {});
      const vis = await page.evaluate(() => ({
        notice: !!document.querySelector('.freeder-paywall-notice'),
        featured: !!document.querySelector('.freeder-featured img'),
        featuredLoaded: (() => { const i = document.querySelector('.freeder-featured img'); return !!i && i.complete && i.naturalWidth > 0; })(),
      }));
      check('paywall notice rendered', vis.notice);
      check('featured image rendered', vis.featured);
      check('featured image loaded from cache', vis.featuredLoaded);
    }
    await cleanup();
  });
} finally {
  await browser.close();
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
console.log('ALL PROBES PASSED');
