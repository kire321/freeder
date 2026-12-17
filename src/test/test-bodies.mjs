// Golden-body tests for the HTML pipeline. The specimens in
// fixtures/bodies/ were harvested from real recordings (harvest-bodies.mjs)
// and never change; the .golden.json sidecars pin the exact output of the
// current pipeline. Any behavioral change to sanitize/extract/collect shows
// up here as a golden mismatch — with zero network, zero proxy, zero SW.
//
//   node src/test/test-bodies.mjs
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { DOMParser } from 'linkedom';
import { parseFeed } from '../controller/controller.js';
import { sanitizeArticleHTML, extractArticleHTML } from '../shared/article-extract.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIR = path.join(HERE, 'fixtures', 'bodies');

let pass = 0, fail = 0;
const ok = (cond, name, detail = '') => {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ' — ' + detail : ''}`); }
};
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const manifest = JSON.parse(fs.readFileSync(path.join(DIR, 'manifest.json'), 'utf8'));

for (const file of Object.keys(manifest.specimens)) {
  const spec = manifest.specimens[file];
  const golden = JSON.parse(fs.readFileSync(path.join(DIR, file + '.golden.json'), 'utf8'));
  const data = fs.readFileSync(path.join(DIR, file), 'utf8');
  console.log(`\n${file}  (${spec.kind}, from ${spec.source})`);

  if (spec.kind === 'feed-content') {
    const { html, imageUrls, omitted } = sanitizeArticleHTML(data, spec.source, DOMParser);
    ok(crypto.createHash('sha256').update(html).digest('hex') === golden.htmlSha256,
      'sanitized html matches golden sha256');
    ok(eq(imageUrls, golden.imageUrls), `imageUrls match golden (${golden.imageUrls.length} urls)`);
    ok(omitted === golden.omitted, `omitted count matches golden (${golden.omitted})`);
  }

  if (spec.kind === 'page') {
    const { html, imageUrls, omitted, paywalled } = extractArticleHTML(data, spec.source, DOMParser);
    ok(paywalled === golden.paywalled, `paywalled flag matches golden (${golden.paywalled})`);
    ok(crypto.createHash('sha256').update(html).digest('hex') === golden.htmlSha256,
      'extracted html matches golden sha256');
    ok(eq(imageUrls, golden.imageUrls), `imageUrls match golden (${golden.imageUrls.length} urls)`);
    ok(omitted === golden.omitted, `omitted count matches golden (${golden.omitted})`);
  }

  if (spec.kind === 'feed-item-xml') {
    const feed = parseFeed(`<rss version="2.0"><channel>${data}</channel></rss>`, spec.source, DOMParser);
    const item = (feed.items || []).find((i) => i.link === golden.link);
    ok(!!item, 'item parses from specimen xml');
    if (item) {
      ok(item.title === golden.title, 'double-encoded title decoded to golden');
      ok((item.summaryHTML || '').startsWith(golden.summaryHTMLPrefix.slice(0, 20)),
        'summary matches golden prefix');
      ok(!/&[a-z#][a-z0-9]*;/i.test(item.title), 'no literal entity survives in title');
    }
  }

  // Specimen-specific structural invariants (fail with a clear reason even
  // when the golden was regenerated, so a "refresh" can't silently weaken).
  if (file === 'grizzle-signed-srcset.html') {
    const { html } = sanitizeArticleHTML(data, spec.source, DOMParser);
    const intact = (golden.imageUrls || []).filter((u) => u.includes('f_auto,q_auto:good,fl_progressive:steep')).length;
    ok(intact > 0, `signed comma-URL candidates intact in srcsets (${intact})`);
    ok(!/srcset="[^"]*f_auto&q/i.test(html), 'no comma-encoded corruption (f_auto&q) in srcsets');
  }
  if (file === 'wordpress-srcset.html') {
    const doc = new DOMParser().parseFromString(`<div id="r">${sanitizeArticleHTML(data, spec.source, DOMParser).html}</div>`, 'text/html');
    const sets = [...doc.querySelectorAll('img[srcset]')].map((i) => i.getAttribute('srcset'));
    const counts = sets.map((s) => s.split(',').length);
    ok(sets.length > 0 && counts.every((c) => c <= 2), `every srcset slimmed to <=2 candidates (max seen: ${Math.max(0, ...counts)})`);
  }
  if (file === 'ghost-paywalled-page.html') {
    const { html, paywalled } = extractArticleHTML(data, spec.source, DOMParser);
    ok(paywalled, 'paywall detected on real Ghost page');
    ok(html.includes('freeder-paywall-notice'), 'paywall notice present in output');
    ok(html.includes('freeder-featured'), 'og:image featured figure injected');
    ok(!html.includes('gh-post-upgrade-cta'), 'ghost CTA stripped from output');
  }
  if (file === 'sidecar-double-encoded-item.xml') {
    ok(data.includes('&amp;ldquo;'), 'specimen still carries the double-encoded form');
  }
}

console.log(`\n${pass} PASS, ${fail} FAIL`);
if (fail) process.exit(1);
console.log('ALL BODY GOLDENS MATCH');
