// Seed the proxy fixture-cache with the real OPML's feed URLs.
// Goes THROUGH the record-mode proxy server, so cache keys are computed by
// the server itself — identical to what the app-driven sync produces.
// Already-cached targets are skipped by the server, so rounds are cheap;
// run several rounds to catch transient sandbox-egress failures.
//
//   python3 src/test/proxy-server.py 8088 dist/ --record &
//   node src/test/seed-feeds.mjs            # one round
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';

const BASE = process.argv[2] || 'http://127.0.0.1:8088';
const REAL = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'real-feeds.opml');
const CONCURRENCY = 8;

const xml = fs.readFileSync(REAL, 'utf8');
const urls = [...new Set([...xml.matchAll(/xmlUrl="([^"]*)"/g)].map((m) => m[1].trim()))];
console.log(`seeding ${urls.length} feed URLs through ${BASE} (concurrency ${CONCURRENCY})`);

let done = 0, ok = 0, fail = 0;
const queue = [...urls];
async function worker() {
  while (queue.length) {
    const u = queue.shift();
    const t0 = Date.now();
    try {
      const r = await fetch(`${BASE}/feed-proxy/?url=${encodeURIComponent(u)}`, { signal: AbortSignal.timeout(60000) });
      const body = await r.arrayBuffer();
      if (r.status === 200) { ok++; console.log(`  OK   ${r.status} ${body.byteLength}b ${Date.now() - t0}ms ${u}`); }
      else { fail++; console.log(`  FAIL ${r.status} ${Date.now() - t0}ms ${u}`); }
    } catch (e) {
      fail++;
      console.log(`  FAIL net ${Date.now() - t0}ms ${u} — ${String(e).slice(0, 80)}`);
    }
    done++;
  }
}
await Promise.all(Array.from({ length: CONCURRENCY }, worker));
console.log(`round complete: ${ok} ok, ${fail} failed, ${done} total`);
