// Seed the proxy fixture-cache with every image URL referenced by the
// already-recorded feeds and articles. Goes through the record-mode server's
// /img-proxy/ so cache keys match exactly what the app's prefetch will ask.
//
//   python3 src/test/proxy-server.py 8088 dist/ --record &
//   node src/test/seed-images.mjs            # one round; re-run to retry
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';

const BASE = process.argv[2] || 'http://127.0.0.1:8088';
const CACHE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixture-cache');
const CONCURRENCY = 24;

// Extract candidate image URLs from recorded bodies: <img src>, enclosure url,
// media:content url, plus bare absolute URLs with image extensions anywhere.
// Bodies are raw XML/HTML, so URLs may carry encoded entities (`&amp;`,
// `&#038;`) — decode before hashing/fetching or the recording key won't match
// what the app (which parses entities) asks for.
const decodeEntities = (s) => s
  .replace(/&amp;/g, '&').replace(/&#0?38;/g, '&').replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'");
const urls = new Set();
const ATTR = /(?:src|url)=["'](https?:\/\/[^"']+?)["']/gi;
const BARE = /https?:\/\/[^"'<>\s]+?\.(?:png|jpe?g|webp|gif|avif)(?:\?[^"'<>\s]*)?/gi;
for (const f of fs.readdirSync(CACHE).filter((f) => f.endsWith('.bin'))) {
  const s = fs.readFileSync(path.join(CACHE, f)).toString('utf8');
  for (const m of s.matchAll(ATTR)) {
    const u = decodeEntities(m[1]);
    if (/\.(png|jpe?g|webp|gif|avif)([?]|$)/i.test(u) || /cdn|media|img|image/i.test(new URL(u).hostname)) urls.add(u);
  }
  for (const m of s.matchAll(BARE)) urls.add(decodeEntities(m[0]));
}
// keep only images from hosts we have seen; skip protocol-relative by construction
const list = [...urls];
const cached = (u) => fs.existsSync(path.join(CACHE, crypto.createHash('sha256').update(u).digest('hex') + '.json'));
const todo = list.filter((u) => { try { return !cached(u); } catch { return false; } });
console.log(`${list.length} image URLs referenced, ${todo.length} not yet cached`);
let ok = 0, fail = 0;
const queue = [...todo];
async function worker() {
  while (queue.length) {
    const u = queue.shift();
    try {
      const r = await fetch(`${BASE}/img-proxy/?url=${encodeURIComponent(u)}`, { signal: AbortSignal.timeout(20000) });
      if (r.status === 200) ok++;
      else { fail++; console.log(`  FAIL ${r.status} ${u.slice(0, 100)}`); }
    } catch (e) {
      fail++;
      console.log(`  FAIL net ${u.slice(0, 100)} — ${String(e).slice(0, 60)}`);
    }
  }
}
await Promise.all(Array.from({ length: CONCURRENCY }, worker));
console.log(`image round complete: ${ok} ok, ${fail} failed`);
