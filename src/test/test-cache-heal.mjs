// USER JOURNEY / UNIT TESTS — 2026-12-21 image bugs, cache-leak rule, healing,
// reading-position memory and article-level skip phrase (features #4 & #5).
// Run: node src/test/test-cache-heal.mjs
import { DOMParser } from 'linkedom';
import {
  makeInitialState, parseFeed, Handlers, normalizeLoadedState, getProps,
  MAX_IMAGES_PER_ARTICLE,
} from '../controller/controller.js';
import { collectPrimaryFirstImageUrls } from '../shared/article-extract.js';

let failures = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
};
const apply = (state, updates) => ({ ...state, ...(updates || {}) });
const NOW = Date.UTC(2026, 11, 21, 12, 0, 0);
const env = () => ({
  now: () => NOW, isOnline: () => true, DOMParser,
  fetchFeedText: async () => { throw new Error('no fetch'); },
  fetchArticleText: async () => { throw new Error('no fetch'); },
  cacheImages: async () => ({ cached: [], failed: [] }),
  downloadFile: () => {}, checkForUpdates: async () => {},
});
const FEED_URL = 'https://f.example.com/feed';

// ---------------------------------------------------------------------------
// Bug #1: primary `src` of EVERY image survives the per-article URL cap even
// when each <img> also carries two srcset candidates (3 URLs per image).
// Pre-fix MAX=30 with interleaved src+srcset starved every <img> after the 10th.
{
  const n = 50;
  const imgs = Array.from({ length: n }, (_, i) =>
    `<img src="https://img.example.com/p${i}.jpg" srcset="https://img.example.com/p${i}.jpg 1x, https://img.example.com/p${i}-2x.jpg 2x">`).join('');
  const all = collectPrimaryFirstImageUrls(`<div>${imgs}</div>`, 'https://f.example.com/a', DOMParser);
  check('collects all primary src URLs first', all.slice(0, n).every((u, i) => u === `https://img.example.com/p${i}.jpg`));
  check('MAX_IMAGES_PER_ARTICLE raised to cover image-rich articles', MAX_IMAGES_PER_ARTICLE >= 120);
  const capped = all.slice(0, MAX_IMAGES_PER_ARTICLE);
  check('every primary src fits inside cap for 50 images (previously 10)', n === 50
    && capped.filter((u) => !u.includes('-2x')).length >= n
    && Array.from({ length: n }, (_, i) => `https://img.example.com/p${i}.jpg`).every((u) => capped.includes(u)),
  `capped=${capped.length}`);
  check('dedupes repeated URLs and ignores non-http', collectPrimaryFirstImageUrls(
    '<img src="data:image/png;base64,xx"><img src="https://a.example.com/1.png"><img src="https://a.example.com/1.png">',
    'https://f.example.com/', DOMParser).join(',') === 'https://a.example.com/1.png');
}

// ---------------------------------------------------------------------------
// Bug #3 + healing: 'none' articles never keep downloaded/feed-full text or
// image bookkeeping — at load (normalizeLoadedState), on boot healing
// (onHealDownloadState), and on later feed re-merges (onFeedSynced).
{
  const legacyNone = {
    id: 'f::none', feedId: FEED_URL, title: 'Legacy None', link: 'https://f.example.com/n',
    summaryHTML: '<p>summary</p>', contentHTML: '<p>full text that leaked</p>', contentStatus: 'full',
    imageUrls: ['https://img.example.com/a.png'], fetchedAt: NOW - 1000, intentAt: NOW - 2000,
    dlState: 'none', publishedAt: NOW - 3600_000, read: true,
  };
  const offlineArt = {
    ...legacyNone, id: 'f::off', dlState: 'offline', contentHTML: '<p>kept offline</p>',
    imageUrls: ['https://img.example.com/a.png'], scrollPos: 640,
  };
  const inProg = { ...legacyNone, id: 'f::prog', dlState: 'in-progress', contentHTML: '<p>partial</p>' };
  const norm = normalizeLoadedState([{ id: FEED_URL, url: FEED_URL, title: 'F' }], [legacyNone, offlineArt, inProg]).articles;
  const nNone = norm.find((a) => a.id === 'f::none');
  check('load migration strips legacy none full content',
    nNone.contentHTML === '' && nNone.contentStatus === 'summary' && nNone.imageUrls.length === 0
    && nNone.fetchedAt === null && nNone.intentAt === null);
  check('load migration preserves offline full content + scrollPos',
    norm.find((a) => a.id === 'f::off').contentHTML === '<p>kept offline</p>'
    && norm.find((a) => a.id === 'f::off').scrollPos === 640);
  check('load migration requeues interrupted in-progress to pending',
    norm.find((a) => a.id === 'f::prog').dlState === 'pending');

  // Boot healing on an already-loaded in-memory state
  const base = { ...makeInitialState(), articles: [legacyNone, offlineArt, inProg] };
  const healed = apply(base, Handlers.onHealDownloadState(base, env()));
  const hNone = healed.articles.find((a) => a.id === 'f::none');
  check('onHealDownloadState strips legacy none content immediately on boot',
    hNone.contentHTML === '' && hNone.imageUrls.length === 0 && hNone.contentStatus === 'summary');
  check('onHealDownloadState requeues in-progress to pending',
    healed.articles.find((a) => a.id === 'f::prog').dlState === 'pending');
  check('onHealDownloadState leaves offline content intact',
    healed.articles.find((a) => a.id === 'f::off').contentHTML === '<p>kept offline</p>');

  // Idempotent: clean state returns {} (Store.apply ignores empty updates).
  const clean = apply(base, healed);
  const second = Handlers.onHealDownloadState(clean, env());
  check('onHealDownloadState idempotent (no churn on clean state)', Object.keys(second).length === 0);

  // Re-merge via sync must NOT re-land feed-provided content:encoded on 'none'.
  const xml = `<?xml version="1.0"?><rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>F</title><link>https://f.example.com</link><item><title>Legacy None</title><link>https://f.example.com/n</link><guid>n</guid><description>summary</description><content:encoded><![CDATA[<p>re-landed full text</p>]]></content:encoded></item></channel></rss>`;
  let s = { ...makeInitialState(), feeds: [{ id: FEED_URL, url: FEED_URL, title: 'F', downloadedBaseline: true, importedAt: 0, status: 'ok' }], articles: [hNone] };
  s = apply(s, Handlers.onFeedSynced(s, env(), FEED_URL, { ok: true, feed: parseFeed(xml, FEED_URL, DOMParser) }));
  check('sync merge does NOT re-land contentHTML on none articles',
    s.articles[0].contentHTML === '' && s.articles[0].contentStatus === 'summary');
}

// ---------------------------------------------------------------------------
// Feature #5: article long-press skip phrase — modal prefilled with article
// title, saves to the article's feed, feed-row modal unchanged.
{
  const feed = { id: FEED_URL, url: FEED_URL, title: 'My Feed', status: 'ok', skipPhrase: null, downloadedBaseline: true };
  const a = { id: 'a1', feedId: FEED_URL, title: 'Comics: Episode 42 of a long title', link: 'https://f.example.com/1', summaryHTML: '<p>s</p>', contentHTML: '', imageUrls: [], dlState: 'offline', read: false, publishedAt: NOW - 1000 };
  let s = { ...makeInitialState(), feeds: [feed], articles: [a], actionMenu: { articleId: 'a1' } };
  const e = env();
  s = apply(s, Handlers.onOpenArticleSkipPhrase(s, e, 'a1'));
  const p = getProps(s, e);
  check('article skip-phrase opens modal and closes action menu', !!s.skipPhraseModal && s.actionMenu === null && !s.currentArticleId);
  check('article skip-phrase modal initialValue is article title',
    p.skipPhraseModal?.initialValue === 'Comics: Episode 42 of a long title' && p.skipPhraseModal?.fromArticle === true
    && p.skipPhraseModal?.feedId === FEED_URL && p.skipPhraseModal?.feedTitle === 'My Feed');

  // User edits title down to 'Comics:' and saves -> feed phrase set + sweep.
  const targetPhrase = 'Comics:';
  const matching2 = { ...a, id: 'a2', title: 'Comics: Episode 43' };
  s = apply(s, { articles: [a, matching2] });
  s = apply(s, Handlers.onSetSkipPhrase(s, e, FEED_URL, `  ${targetPhrase}  `));
  check('saving article-prefilled phrase stores phrase on feed', s.feeds[0].skipPhrase === 'Comics:');
  check('saving article-prefilled phrase closes modal', s.skipPhraseModal === null);
  check('first-set sweep marks matching unread titles read',
    s.articles.find((x) => x.id === 'a1').read === true && s.articles.find((x) => x.id === 'a2').read === true);

  // Feed-row modal path still prefills existing phrase.
  s = apply(s, Handlers.onOpenSkipPhraseModal(s, e, FEED_URL));
  const pFeed = getProps(s, e);
  check('feed-row skip-phrase modal prefills current phrase',
    pFeed.skipPhraseModal?.initialValue === 'Comics:' && pFeed.skipPhraseModal?.fromArticle === false);
}

// ---------------------------------------------------------------------------
// Feature #4: reading-position memory — handler, getProps, dedupe, survival
// across feed merges, normalizeLoadedState, and navigation.
{
  const feed = { id: FEED_URL, url: FEED_URL, title: 'F', status: 'ok', downloadedBaseline: true, importedAt: 0 };
  const artRec = {
    id: 's1', feedId: FEED_URL, title: 'Long read', link: 'https://f.example.com/s1',
    summaryHTML: '<p>s</p>', contentHTML: '<p>body</p>', contentStatus: 'full', imageUrls: [],
    dlState: 'offline', read: false, publishedAt: NOW - 1000,
  };
  let s = { ...makeInitialState(), feeds: [feed], articles: [artRec], currentArticleId: 's1' };
  const e = env();
  s = apply(s, Handlers.onSaveArticleScroll(s, e, 's1', 1234.7));
  check('saves rounded integer scrollPos', s.articles[0].scrollPos === 1235);
  const noop = Handlers.onSaveArticleScroll(s, e, 's1', 1238);
  check('sub-6px scroll jitter returns empty update (no re-render storm)', Object.keys(noop).length === 0);
  s = apply(s, Handlers.onOpenArticle(s, e, 's1'));
  check('getProps exposes currentArticle.scrollPos for reader restore', getProps(s, e).currentArticle.scrollPos === 1235);
  // Feed re-merge keeps scrollPos.
  const xml = `<?xml version="1.0"?><rss version="2.0"><channel><title>F</title><link>https://f.example.com</link><item><title>Long read</title><link>https://f.example.com/s1</link><guid>https://f.example.com/s1</guid><description>s</description></item></channel></rss>`;
  // Ensure merge targets this article id (feedId::item.id).
  s.articles[0] = { ...s.articles[0], id: `${FEED_URL}::https://f.example.com/s1` };
  s = apply(s, Handlers.onFeedSynced(s, e, FEED_URL, { ok: true, feed: parseFeed(xml, FEED_URL, DOMParser) }));
  check('scrollPos survives feed re-merge', s.articles[0].scrollPos === 1235, String(s.articles[0].scrollPos));
  check('scrollPos survives normalizeLoadedState', normalizeLoadedState([feed], s.articles).articles[0].scrollPos === 1235);
  s = apply(s, Handlers.onBack(s, e));
  check('scrollPos survives onBack', s.articles[0].scrollPos === 1235 && s.currentArticleId === null);
}

// ---------------------------------------------------------------------------
// Native cache payload guard (native-image-cache.ts): reject 0-byte opaque
// bodies, HTML challenge pages and JSON error bodies before writing to disk.
{
  const { isPlausibleImageBytes } = await import('../model/native-image-cache.ts');
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(32).fill(1)]);
  const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(32).fill(1)]);
  const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50, ...new Array(24).fill(0)]);
  check('native magic-byte check accepts PNG/JPEG/WebP', isPlausibleImageBytes(png, 'image/png') && isPlausibleImageBytes(jpg, 'image/jpeg') && isPlausibleImageBytes(webp, 'image/webp'));
  check('native magic-byte check rejects 0-byte / empty opaque bodies', !isPlausibleImageBytes(new Uint8Array(0), '') && !isPlausibleImageBytes(new Uint8Array(4), 'image/png'));
  check('native magic-byte check rejects HTML error pages even with 200 content-type',
    !isPlausibleImageBytes(new TextEncoder().encode('<html><body>Proxy error challenge</body></html>'), 'text/html'));
  check('native magic-byte check rejects JSON error payloads',
    !isPlausibleImageBytes(new TextEncoder().encode('{"error":"rate limited","code":429,"detail":"too many requests"}'), 'application/json'));
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
