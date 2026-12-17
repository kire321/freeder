// Harvest golden-body specimens for test-bodies.mjs FROM the fixture cache.
// The fixture cache rots (feeds advance, hosts die); these committed specimens
// never do. Re-run only to add NEW specimen kinds, never to "refresh" existing
// ones — refreshing defeats the point of a golden file.
//
//   node src/test/harvest-bodies.mjs
//
// Writes src/test/fixtures/bodies/<name>.html|xml plus manifest.json, then
// regenerates the <name>.golden.json sidecars from CURRENT code output.
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { DOMParser } from 'linkedom';
import { parseFeed } from '../controller/controller.js';
import { sanitizeArticleHTML, extractArticleHTML } from '../shared/article-extract.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, 'fixtures', 'bodies');
const CACHE = path.join(HERE, 'fixture-cache');
fs.mkdirSync(OUT, { recursive: true });

const cacheBody = (url) => {
  const h = crypto.createHash('sha256').update(url).digest('hex');
  return fs.readFileSync(path.join(CACHE, h + '.bin'), 'utf8');
};

// --- Specimen definitions -------------------------------------------------
// Each harvester returns { file, source, data } where data is the fixture text.

function harvestGrizzle() {
  const feedUrl = 'https://research.grizzle.com/feed';
  const feed = parseFeed(cacheBody(feedUrl), feedUrl, DOMParser);
  const item = feed.items.find((i) => i.title === 'Have US Treasuries Lost Safe Haven Status?');
  if (!item) throw new Error('grizzle item not found in recording');
  if (!item.contentHTML.includes('$s_!')) throw new Error('grizzle item lost its signed URLs');
  return {
    file: 'grizzle-signed-srcset.html',
    source: item.link,
    data: item.contentHTML,
    kind: 'feed-content',
  };
}

function harvestWordPressSrcset() {
  const feedUrl = 'https://acoup.blog/feed/';
  const feed = parseFeed(cacheBody(feedUrl), feedUrl, DOMParser);
  const item = feed.items.find((i) => (i.contentHTML || '').includes('srcset') && (i.contentHTML || '').includes('i0.wp.com'));
  if (!item) throw new Error('acoup srcset item not found in recording');
  return {
    file: 'wordpress-srcset.html',
    source: item.link,
    data: item.contentHTML,
    kind: 'feed-content',
  };
}

function harvestSidecar() {
  const feedUrl = 'https://newleftreview.org/sidecar/feed';
  const body = cacheBody(feedUrl);
  const items = body.match(/<item>[\s\S]*?<\/item>/g) || [];
  const item = items.find((it) => it.includes('&amp;ldquo;') && it.includes('<title>'));
  if (!item) throw new Error('sidecar double-encoded item not found in recording');
  return {
    file: 'sidecar-double-encoded-item.xml',
    source: feedUrl,
    data: item,
    kind: 'feed-item-xml',
  };
}

function harvestGhostPaywall() {
  // paulkedrosky.com runs Ghost; its paywalled posts carry an
  // <aside class="gh-post-upgrade-cta"> and an og:image but often no preview
  // <img> — the exact combination behind the "Chart of the Day" bug.
  const url = 'https://paulkedrosky.com/weekly-etf-bubble-zoo-venezuela-bet-with-no-venezuelan-assets-space-data-centers-with-no-orbital-revenue/';
  const h = '9434c14014bbbef90ac77a0164f2fe08e1e57b0f3e8a914a1f53ee5f4ddc020b';
  const body = fs.readFileSync(path.join(CACHE, h + '.bin'), 'utf8');
  if (!body.includes('gh-post-upgrade-cta')) throw new Error('ghost paywall marker gone from recording');
  return { file: 'ghost-paywalled-page.html', source: url, data: body, kind: 'page' };
}

// --- Golden sidecar generation --------------------------------------------

function goldenFor(spec, data) {
  if (spec.kind === 'page') {
    const { html, imageUrls, omitted, paywalled } = extractArticleHTML(data, spec.source, DOMParser);
    return {
      kind: spec.kind,
      htmlSha256: crypto.createHash('sha256').update(html).digest('hex'),
      imageUrls,
      omitted,
      paywalled,
    };
  }
  if (spec.kind === 'feed-content') {
    const { html, imageUrls, omitted } = sanitizeArticleHTML(data, spec.source, DOMParser);
    return {
      kind: spec.kind,
      htmlSha256: crypto.createHash('sha256').update(html).digest('hex'),
      imageUrls,
      omitted,
    };
  }
  if (spec.kind === 'feed-item-xml') {
    // Validate through the real path: parseFeed on the whole feed body runs
    // XML parsing + the controller's entity-decode on titles/descriptions.
    const feed = parseFeed(`<rss version="2.0"><channel>${data}</channel></rss>`, spec.source, DOMParser);
    const rawHasEncoded = data.includes('&amp;ldquo;');
    const item = (feed.items || []).find((i) => (i.title || '').includes('“'));
    if (!item) throw new Error('no item with decoded curly quotes found via parseFeed');
    return {
      kind: spec.kind,
      rawXmlHadDoubleEncoding: rawHasEncoded,
      title: item.title,
      link: item.link,
      summaryHTMLPrefix: (item.summaryHTML || '').slice(0, 120),
      titleFreeOfLiteralEntities: !/&[a-z#]/i.test(item.title || ''),
    };
  }
  throw new Error('unknown kind ' + spec.kind);
}

// --- Main ------------------------------------------------------------------

const specs = [harvestGrizzle(), harvestWordPressSrcset(), harvestSidecar(), harvestGhostPaywall()];
const manifest = { harvested: new Date().toISOString().slice(0, 10), specimens: {} };

for (const spec of specs) {
  fs.writeFileSync(path.join(OUT, spec.file), spec.data);
  const golden = goldenFor(spec, spec.data);
  fs.writeFileSync(path.join(OUT, spec.file + '.golden.json'), JSON.stringify(golden, null, 2) + '\n');
  manifest.specimens[spec.file] = { source: spec.source, kind: spec.kind, bytes: spec.data.length };
  console.log(`harvested ${spec.file}  (${spec.data.length}b from ${spec.source})`);
}
fs.writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log('manifest + goldens written to src/test/fixtures/bodies/');
