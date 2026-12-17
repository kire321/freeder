// Seed the proxy fixture-cache with ARTICLE PAGES: for every OPML feed that
// has a 200 feed recording, take the newest item's link and fetch it THROUGH
// the record-mode proxy, so the app's replay-mode backfill finds it cached.
// Idempotent — already-cached targets are skipped. Feeds whose bodies carry
// full content:encoded need no page fetch (the app never requests them).
//
//   python3 src/test/proxy-server.py 8123 dist/ --record &
//   node src/test/seed-article-pages.mjs http://127.0.0.1:8123
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { DOMParser } from 'linkedom';
import { parseFeed } from '../controller/controller.js';

const BASE = process.argv[2] || 'http://127.0.0.1:8123';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REAL = path.join(HERE, 'fixtures', 'real-feeds.opml');
const CACHE_DIR = path.join(HERE, 'fixture-cache');
const CONCURRENCY = 8;

const cachedStatus = (url) => {
  try {
    const h = crypto.createHash('sha256').update(url).digest('hex');
    return JSON.parse(fs.readFileSync(path.join(CACHE_DIR, h + '.json'), 'utf8')).status;
  } catch { return null; }
};

const xml = fs.readFileSync(REAL, 'utf8');
const urls = [...new Set([...xml.matchAll(/xmlUrl="([^"]*)"/g)].map((m) => m[1].trim()))];

// Newest article link per feed, from the RECORDED feed body (hermetic).
const targets = [];
for (const u of urls) {
  if (cachedStatus(u) !== 200) continue;
  const h = crypto.createHash('sha256').update(u).digest('hex');
  const body = fs.readFileSync(path.join(CACHE_DIR, h + '.bin'), 'utf8');
  let parsed;
  try { parsed = parseFeed(body, u, DOMParser); } catch { continue; }
  const newest = (parsed.items || []).slice().sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0))[0];
  if (!newest || !newest.link) continue;
  if (newest.contentHTML) continue; // feed-provided full content: app never fetches the page
  targets.push({ feed: u, link: newest.link, title: newest.title });
}
console.log(`seeding ${targets.length} article pages through ${BASE} (concurrency ${CONCURRENCY})`);

let ok = 0, fail = 0, skip = 0;
const queue = [...targets];
async function worker() {
  while (queue.length) {
    const t = queue.shift();
    if (cachedStatus(t.link) != null) { skip++; continue; }
    const t0 = Date.now();
    try {
      const r = await fetch(`${BASE}/feed-proxy/?url=${encodeURIComponent(t.link)}`, { signal: AbortSignal.timeout(60000) });
      const body = await r.arrayBuffer();
      if (r.status === 200) { ok++; console.log(`  OK   ${body.byteLength}b ${Date.now() - t0}ms ${t.title?.slice(0, 50)} (${t.link})`); }
      else { fail++; console.log(`  FAIL ${r.status} ${Date.now() - t0}ms ${t.link}`); }
    } catch (e) {
      fail++;
      console.log(`  FAIL net ${Date.now() - t0}ms ${t.link} — ${String(e).slice(0, 80)}`);
    }
  }
}
await Promise.all(Array.from({ length: CONCURRENCY }, worker));
console.log(`round complete: ${ok} ok, ${fail} failed, ${skip} already cached`);
