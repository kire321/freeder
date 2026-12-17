// Doctor: fixture-cache completeness report. Walks the OPML feed list and
// classifies every URL the app would request during a sync+download:
//
//   feed XML      -> recorded 200 / sealed-failure / missing
//   article page  -> (only for feeds whose items lack content:encoded)
//   images        -> collected from feed content or recorded page bodies
//
// Classes: ok | sealed (502 recorded permanent sandbox failure) | missing.
// This is the diagnostic the offline suites historically couldn't provide:
// it says WHETHER a red offline suite means app bug or fixture gap, before
// the suites run. Read-only — never writes the cache.
//
//   node src/test/doctor.mjs            # full report
//   node src/test/doctor.mjs --quiet    # only the summary line + gaps
// Exit code 0 when nothing is missing, 1 when gaps exist.
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { DOMParser } from 'linkedom';
import { parseFeed } from '../controller/controller.js';
import { collectImageUrlsFromHTML, extractArticleHTML } from '../shared/article-extract.js';

const QUIET = process.argv.includes('--quiet');
const HERE = path.dirname(fileURLToPath(import.meta.url));
const CACHE = path.join(HERE, 'fixture-cache');
const xml = fs.readFileSync(path.join(HERE, 'fixtures', 'real-feeds.opml'), 'utf8');
const feedUrls = [...new Set([...xml.matchAll(/xmlUrl="([^"]*)"/g)].map((m) => m[1].trim()))];

const statusOf = (url) => {
  try {
    const h = crypto.createHash('sha256').update(url).digest('hex');
    const m = JSON.parse(fs.readFileSync(path.join(CACHE, h + '.json'), 'utf8'));
    if (m.status === 200) return 'ok';
    if (m.error && m.error.includes('permanent failure')) return 'sealed';
    return 'http-' + m.status;
  } catch { return 'missing'; }
};
const bodyOf = (url) => {
  const h = crypto.createHash('sha256').update(url).digest('hex');
  return fs.readFileSync(path.join(CACHE, h + '.bin'), 'utf8');
};

const tally = { feed: {}, page: {}, image: {} };
const bump = (cls, bucket) => { bucket[cls] = (bucket[cls] || 0) + 1; };
const gaps = [];

for (const feedUrl of feedUrls) {
  const fsStatus = statusOf(feedUrl);
  bump(fsStatus, tally.feed);
  if (fsStatus !== 'ok') {
    gaps.push({ cls: fsStatus, kind: 'feed', url: feedUrl });
    continue;
  }
  let feed;
  try { feed = parseFeed(bodyOf(feedUrl), feedUrl, DOMParser); }
  catch (e) { gaps.push({ cls: 'unparseable', kind: 'feed', url: feedUrl + ' (' + String(e).slice(0, 60) + ')' }); bump('unparseable', tally.feed); continue; }

  for (const item of feed.items || []) {
    let images = [];
    if (item.contentHTML) {
      images = collectImageUrlsFromHTML(item.contentHTML, item.link || feedUrl, DOMParser);
    } else if (item.link) {
      const ps = statusOf(item.link);
      bump(ps, tally.page);
      if (ps !== 'ok') {
        gaps.push({ cls: ps, kind: 'page', url: item.link });
        continue;
      }
      try {
        const { imageUrls } = extractArticleHTML(bodyOf(item.link), item.link, DOMParser);
        images = imageUrls;
      } catch { /* page unparseable: not a cache gap */ }
    }
    for (const img of images) {
      const s = statusOf(img);
      bump(s, tally.image);
      if (s !== 'ok') gaps.push({ cls: s, kind: 'image', url: img });
    }
  }
}

const fmt = (bucket) => Object.entries(bucket).map(([k, v]) => `${k}:${v}`).join(' ') || 'none';
console.log(`feeds   ${feedUrls.length}  — ${fmt(tally.feed)}`);
console.log(`pages   — ${fmt(tally.page)}`);
console.log(`images  — ${fmt(tally.image)}`);

const missing = gaps.filter((g) => g.cls === 'missing').length;
const sealed = gaps.filter((g) => g.cls === 'sealed').length;
console.log(`\n${gaps.length} gaps (${missing} missing, ${sealed} sealed-host, ${gaps.length - missing - sealed} other)`);

if (!QUIET) {
  const byKind = {};
  for (const g of gaps) {
    const k = g.kind + '/' + g.cls;
    byKind[k] = byKind[k] || [];
    if (byKind[k].length < 5) byKind[k].push(g.url);
  }
  for (const [k, urls] of Object.entries(byKind)) {
    console.log(`\n${k}  (showing ${urls.length})`);
    for (const u of urls) console.log('  ' + u.slice(0, 140));
  }
}
process.exit(gaps.length ? 1 : 0);
