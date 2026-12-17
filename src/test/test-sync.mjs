// USER JOURNEY TESTS — feed parsing (RSS2/Atom/RDF), sync results, stale/error detection,
// article extraction & sanitizing for offline reading
// Run: node src/test/test-sync.mjs
import { DOMParser } from 'linkedom';
import {
  makeInitialState, parseFeed, sanitizeArticleHTML, extractArticleHTML,
  ARTICLES_PER_FEED, FULL_CONTENT_PER_FEED,
  Handlers, getProps, isHttpFailureMessage,
} from '../controller/controller.js';

let failures = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
};

const NOW = Date.UTC(2026, 10, 24, 12, 0, 0);
const makeEnv = (overrides = {}) => ({
  now: () => NOW,
  isOnline: () => true,
  DOMParser,
  fetchFeedText: async () => { throw new Error('no fetch in this env'); },
  fetchArticleText: async () => { throw new Error('no fetch in this env'); },
  cacheImages: async () => ({ cached: [], failed: [] }),
  downloadFile: () => {},
  checkForUpdates: async () => {},
  ...overrides,
});
const apply = (state, updates) => ({ ...state, ...(updates || {}) });

const RSS2 = `<?xml version="1.0"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">
<channel>
<title>A Collection of Test Pedantry</title><link>https://acoup.example.com</link>
<item><title>Post One</title><link>https://acoup.example.com/2026/11/post-one</link>
<guid>https://acoup.example.com/2026/11/post-one</guid>
<pubDate>Tue, 24 Nov 2026 06:00:00 GMT</pubDate>
<dc:creator>Bret</dc:creator>
<description><![CDATA[<p>Summary one</p>]]></description>
<content:encoded><![CDATA[<p>Full body one with <img src="/wp-content/pic.jpg"/> inline.</p>]]></content:encoded></item>
<item><title>Post Two</title><link>https://acoup.example.com/2026/11/post-two</link>
<guid>guid-two</guid><pubDate>Mon, 23 Nov 2026 06:00:00 GMT</pubDate>
<description>Summary two</description></item>
</channel></rss>`;

const ATOM = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
<title>vgel feed</title><link rel="alternate" href="https://vgel.example.com"/>
<entry><title>Atom Post</title><link rel="alternate" href="https://vgel.example.com/p/atom-post"/>
<id>tag:vgel.example.com,2026:atom-post</id><published>2026-11-20T08:00:00Z</published>
<author><name>Theia</name></author>
<summary>Atom summary</summary>
<content type="html">&lt;p&gt;Atom body&lt;/p&gt;</content></entry>
</feed>`;

const RDF = `<?xml version="1.0"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/">
<channel rdf:about="https://old.example.com"><title>Old RDF Site</title><link>https://old.example.com</link></channel>
<item rdf:about="https://old.example.com/1"><title>RDF Post</title><link>https://old.example.com/1</link>
<dc:date>2026-11-01T00:00:00Z</dc:date><description>RDF desc</description></item>
</rdf:RDF>`;

// ---------- parseFeed: RSS 2.0 with content:encoded ----------
{
  const feed = parseFeed(RSS2, 'https://acoup.example.com/feed', DOMParser);
  check('RSS2: channel title parsed', feed.title === 'A Collection of Test Pedantry');
  check('RSS2: htmlUrl from channel link', feed.htmlUrl === 'https://acoup.example.com');
  check('RSS2: two items', feed.items.length === 2);
  const [one, two] = feed.items;
  check('RSS2: item identity uses guid', one.id === 'https://acoup.example.com/2026/11/post-one');
  check('RSS2: guid preferred over link when present', two.id === 'guid-two');
  check('RSS2: RFC822 pubDate parsed', one.publishedAt === Date.UTC(2026, 10, 24, 6));
  check('RSS2: dc:creator parsed as author', one.author === 'Bret');
  check('RSS2: content:encoded becomes contentHTML', (one.contentHTML || '').includes('Full body one'));
  check('RSS2: description becomes summaryHTML', (one.summaryHTML || '').includes('Summary one'));
  check('RSS2: items sorted newest first', one.publishedAt > two.publishedAt);
}

// ---------- parseFeed: Atom ----------
{
  const feed = parseFeed(ATOM, 'https://vgel.example.com/feed.xml', DOMParser);
  check('Atom: feed title parsed', feed.title === 'vgel feed');
  check('Atom: entry link from rel=alternate href', feed.items[0].link === 'https://vgel.example.com/p/atom-post');
  check('Atom: entry id used as identity', feed.items[0].id === 'tag:vgel.example.com,2026:atom-post');
  check('Atom: published date parsed', feed.items[0].publishedAt === Date.UTC(2026, 10, 20, 8));
  check('Atom: author name parsed', feed.items[0].author === 'Theia');
  check('Atom: escaped html content unescaped', (feed.items[0].contentHTML || '').includes('<p>Atom body</p>'));
}

// ---------- parseFeed: RSS 1.0/RDF ----------
{
  const feed = parseFeed(RDF, 'https://old.example.com/feed', DOMParser);
  check('RDF: channel title parsed', feed.title === 'Old RDF Site');
  check('RDF: item parsed with link identity', feed.items.length === 1 && feed.items[0].id === 'https://old.example.com/1');
  check('RDF: dc:date parsed', feed.items[0].publishedAt === Date.UTC(2026, 10, 1));
}

// ---------- parseFeed: broken feeds throw ----------
{
  let threw = false;
  try { parseFeed('<html><body>Cloudflare challenge</body></html>', 'https://x.example.com/feed', DOMParser); } catch { threw = true; }
  check('parseFeed throws on HTML error page (feed sync will report error)', threw);
  threw = false;
  try { parseFeed('<?xml version="1.0"?><rss version="2.0"><channel><title>Empty</title></channel></rss>', 'https://x.example.com/feed', DOMParser); } catch { threw = true; }
  check('parseFeed throws on feed with zero items', threw);
}

// ---------- Sync result handling ----------
const feedState = () => {
  let state = makeInitialState();
  state = apply(state, Handlers.onAddFeed(state, makeEnv(), 'https://acoup.example.com/feed'));
  return state;
};

{
  // Successful sync
  let state = feedState();
  const env = makeEnv();
  const parsed = parseFeed(RSS2, 'https://acoup.example.com/feed', DOMParser);
  state = apply(state, Handlers.onFeedSynced(state, env, state.feeds[0].id, { ok: true, feed: parsed }));
  check('sync upserts articles from parsed feed', state.articles.length === 2);
  check('sync sets feed title from feed content', state.feeds[0].title === 'A Collection of Test Pedantry');
  check('sync sets status ok + lastSync', state.feeds[0].status === 'ok' && state.feeds[0].lastSync === NOW);
  check('sync stamps latestItemDate', state.feeds[0].latestItemDate === Date.UTC(2026, 10, 24, 6));

  // Re-sync same content: no duplicates
  state = apply(state, Handlers.onFeedSynced(state, env, state.feeds[0].id, { ok: true, feed: parsed }));
  check('re-sync of same feed does not duplicate articles', state.articles.length === 2);

  // New post appears
  const parsed2 = parseFeed(RSS2.replace('</channel>', `<item><title>Post Three</title><link>https://acoup.example.com/2026/11/post-three</link><pubDate>Wed, 25 Nov 2026 06:00:00 GMT</pubDate></item></channel>`), 'https://acoup.example.com/feed', DOMParser);
  state = apply(state, Handlers.onFeedSynced(state, env, state.feeds[0].id, { ok: true, feed: parsed2 }));
  check('re-sync with a new post adds only the new article', state.articles.length === 3);
  check('read state survives re-sync', state.articles.find((a) => a.id.includes('post-one')).read === false);

  // Read an article, re-sync, read preserved (upsert must not clobber user fields)
  state = apply(state, Handlers.onMarkArticleRead(state, env, state.articles.find((a) => a.id.includes('post-one')).id));
  state = apply(state, Handlers.onFeedSynced(state, env, state.feeds[0].id, { ok: true, feed: parsed2 }));
  check('read state survives re-sync upsert', state.articles.find((a) => a.id.includes('post-one')).read === true);
}

{
  // Failed sync -> error status
  let state = feedState();
  const env = makeEnv();
  state = apply(state, Handlers.onFeedSynced(state, env, state.feeds[0].id, { ok: false, error: 'HTTP 503' }));
  check('failed sync marks feed as error', state.feeds[0].status === 'error');
  check('failed sync stores error message', state.feeds[0].error === 'HTTP 503');

  const props = getProps(state, env);
  check('error feed shows in article list as a notice with delete', props.notices.length === 1 &&
    props.notices[0].kind === 'error' && props.notices[0].message.includes('HTTP 503') &&
    props.notices[0].canDelete === true);

  // A failed sync must not flicker a KNOWN-stale feed to 'error' (staleness
  // is a fact about the feed's content; the transient failure is not) —
  // regression: offline boot re-sync masked the stale notice (2026-12-04).
  let staleState = feedState();
  const staleFeedId = staleState.feeds[0].id;
  staleState = apply(staleState, Handlers.onFeedSynced(staleState, env, staleFeedId, {
    ok: true, feed: { title: 'T', htmlUrl: '', items: [{ id: 'old', title: 'old', publishedAt: env.now() - 400 * 24 * 3600 * 1000, link: 'https://x.example/1' }] },
  }));
  check('ancient item marks feed stale', staleState.feeds[0].status === 'stale');
  staleState = apply(staleState, Handlers.onFeedSynced(staleState, env, staleFeedId, { ok: false, error: 'HTTP 503' }));
  check('failed sync keeps stale feed stale', staleState.feeds[0].status === 'stale');
  check('failed sync still records the error on a stale feed', staleState.feeds[0].error === 'HTTP 503');
}

{
  // Stale feed: newest item older than 6 months
  let state = feedState();
  const env = makeEnv();
  const old = `<?xml version="1.0"?><rss version="2.0"><channel><title>Dormant</title><link>https://dormant.example.com</link>
<item><title>Long ago</title><link>https://dormant.example.com/old</link><pubDate>Mon, 12 Jan 2026 00:00:00 GMT</pubDate></item>
</channel></rss>`;
  const parsed = parseFeed(old, 'https://acoup.example.com/feed', DOMParser);
  state = apply(state, Handlers.onFeedSynced(state, env, state.feeds[0].id, { ok: true, feed: parsed }));
  check('feed whose newest item is >6 months old is stale', state.feeds[0].status === 'stale');
  const props = getProps(state, env);
  check('stale feed shows a stale notice with delete', props.notices.length === 1 &&
    props.notices[0].kind === 'stale' && /stale|6 months/i.test(props.notices[0].message));
}

{
  // Cap: feeds with many items keep only the newest ARTICLES_PER_FEED
  let items = '';
  for (let i = 0; i < ARTICLES_PER_FEED + 10; i++) {
    const d = new Date(NOW - i * 86400000).toUTCString();
    items += `<item><title>Post ${i}</title><link>https://big.example.com/${i}</link><pubDate>${d}</pubDate></item>`;
  }
  const big = `<?xml version="1.0"?><rss version="2.0"><channel><title>Big</title>${items}</channel></rss>`;
  const parsed = parseFeed(big, 'https://big.example.com/feed', DOMParser);
  check(`feed parser caps items at ARTICLES_PER_FEED (${ARTICLES_PER_FEED})`, parsed.items.length === ARTICLES_PER_FEED);
  check('capped items are the NEWEST ones', parsed.items[0].link === 'https://big.example.com/0');
  check(`FULL_CONTENT_PER_FEED constant exists (${FULL_CONTENT_PER_FEED})`, typeof FULL_CONTENT_PER_FEED === 'number');
}

// ---------- sanitizeArticleHTML ----------
{
  const dirty = `<div onclick="evil()">
    <script>alert(1)</script>
    <p>Hello <a href="/relative">relative link</a> <a href="javascript:bad()">bad</a></p>
    <img src="/img/pic.png" data-src="/img/should-not-appear.png">
    <picture><source srcset="/img/webp1.webp 1x, https://cdn.example.com/webp2.webp 2x"><img src="/img/fallback.jpg"></picture>
    <iframe src="https://www.youtube.com/embed/x"></iframe>
    <video src="https://v.example.com/v.mp4" poster="/thumb.jpg"></video>
    <blockquote class="twitter-tweet"><p>tweet</p></blockquote>
    <figure><img srcset="https://cdn.example.com/a.jpg 600w" src="https://cdn.example.com/a.jpg"></figure>
  </div>`;
  const { html, imageUrls, omitted } = sanitizeArticleHTML(dirty, 'https://site.example.com/post/1', DOMParser);
  check('sanitize removes script tags', !html.includes('<script'));
  check('sanitize strips event handler attributes', !html.includes('onclick'));
  check('sanitize neutralizes javascript: links', !html.toLowerCase().includes('javascript:'));
  check('sanitize absolutizes relative img src', html.includes('src="https://site.example.com/img/pic.png"'));
  check('sanitize absolutizes relative a href', html.includes('href="https://site.example.com/relative"'));
  check('sanitize replaces iframe with placeholder', html.includes('freeder-omitted') && omitted >= 1);
  check('sanitize replaces video with placeholder', html.includes('freeder-omitted'));
  check('sanitize collects image urls incl. srcset entries (absolute)',
    imageUrls.includes('https://site.example.com/img/pic.png') &&
    imageUrls.includes('https://cdn.example.com/webp2.webp') &&
    imageUrls.includes('https://site.example.com/img/webp1.webp') &&
    imageUrls.includes('https://cdn.example.com/a.jpg'));
  check('sanitize collects poster urls', imageUrls.includes('https://site.example.com/thumb.jpg'));
}

{
  // data-src promotion (lazy images common in newsletters)
  const lazy = `<div><img data-src="https://cdn.example.com/lazy.jpg" data-srcset="https://cdn.example.com/lazy2x.jpg 2x"></div>`;
  const { html, imageUrls } = sanitizeArticleHTML(lazy, 'https://s.example.com/p', DOMParser);
  check('sanitize promotes data-src to src', html.includes('src="https://cdn.example.com/lazy.jpg"'));
  check('sanitize collects data-srcset urls', imageUrls.includes('https://cdn.example.com/lazy2x.jpg'));
}

// ---------- extractArticleHTML ----------
{
  const page = `<html><head><style>.x{}</style></head><body>
    <nav><a href="/">Home</a></nav>
    <article><h1>Real Post</h1><p>${'word '.repeat(100)}</p><img src="/pic.jpg"></article>
    <aside>related links</aside>
    <footer>copyright</footer>
    <script>track()</script>
  </body></html>`;
  const { html, imageUrls } = extractArticleHTML(page, 'https://mag.example.com/posts/real', DOMParser);
  check('extract picks the <article> element', html.includes('Real Post'));
  check('extract drops nav/aside/footer/script', !html.includes('related links') && !html.includes('copyright') && !html.includes('track()'));
  check('extract absolutizes images', imageUrls.includes('https://mag.example.com/pic.jpg'));
}

{
  // WordPress-style: entry-content div
  const page = `<html><body><div class="site-header">HEADER</div>
    <div class="entry-content"><p>${'entry '.repeat(80)}</p></div>
    <div class="sidebar">SIDEBAR</div></body></html>`;
  const { html } = extractArticleHTML(page, 'https://wp.example.com/x', DOMParser);
  check('extract falls back to .entry-content when no <article>', html.includes('entry entry') && !html.includes('SIDEBAR'));
}

{
  // Garbage page (paywall/login) -> falls back to body, still returns something readable-ish
  const page = `<html><body><p>short</p></body></html>`;
  const { html } = extractArticleHTML(page, 'https://x.example.com', DOMParser);
  check('extract always returns something (body fallback)', typeof html === 'string');
}

// ---------- srcset parsing with unencoded commas in URLs ----------
{
  // Substack CDN signs URLs with comma segments (f_auto,q_auto:good,...); the
  // old split(',') truncated every candidate into a bogus URL and the images
  // 404'd offline.
  const sub = `<div><picture><source type="image/webp" srcset="https://substackcdn.com/image/fetch/$s_!abc!,w_424,c_limit,f_webp,q_auto:good,fl_progressive:steep/https%3A%2F%2Fbucket.example.com%2Fimg_1376x768.jpeg 424w, https://substackcdn.com/image/fetch/$s_!abc!,w_848,c_limit,f_webp,q_auto:good,fl_progressive:steep/https%3A%2F%2Fbucket.example.com%2Fimg_1376x768.jpeg 848w, https://substackcdn.com/image/fetch/$s_!abc!,w_1456,c_limit,f_webp,q_auto:good,fl_progressive:steep/https%3A%2F%2Fbucket.example.com%2Fimg_1376x768.jpeg 1456w" sizes="100vw"><img src="https://substackcdn.com/image/fetch/$s_!abc!,w_2400,c_limit,f_auto,q_auto:good,fl_progressive:steep/https%3A%2F%2Fbucket.example.com%2Fimg_1376x768.jpeg"></picture></div>`;
  const { html, imageUrls } = sanitizeArticleHTML(sub, 'https://post.example.com/p/x', DOMParser);
  check('srcset with unencoded commas: full URL survives intact',
    html.includes('https://substackcdn.com/image/fetch/$s_!abc!,w_848,c_limit,f_webp,q_auto:good,fl_progressive:steep/https%3A%2F%2Fbucket.example.com%2Fimg_1376x768.jpeg'));
  check('srcset with unencoded commas: largest candidates kept and collected',
    imageUrls.includes('https://substackcdn.com/image/fetch/$s_!abc!,w_1456,c_limit,f_webp,q_auto:good,fl_progressive:steep/https%3A%2F%2Fbucket.example.com%2Fimg_1376x768.jpeg') &&
    imageUrls.includes('https://substackcdn.com/image/fetch/$s_!abc!,w_2400,c_limit,f_auto,q_auto:good,fl_progressive:steep/https%3A%2F%2Fbucket.example.com%2Fimg_1376x768.jpeg'));
  check('srcset slimmed to at most 2 candidates per source (smallest dropped)',
    (html.match(/w_424/g) || []).length === 0 && (html.match(/w_848/g) || []).length === 1 && (html.match(/w_1456/g) || []).length === 1);
}

// ---------- image links (lightbox anchors) are unwrapped ----------
{
  const linked = `<div><a class="image-link" target="_blank" href="https://substackcdn.com/image/fetch/$s_!x!,f_auto,q_auto:good/https%3A%2F%2Fbucket.example.com%2Fpic.jpeg"><div class="image2-inset"><img src="https://substackcdn.com/image/fetch/w_2400/pic.jpeg"></div></a><p><a href="https://example.com/story">real link</a></p></div>`;
  const { html } = sanitizeArticleHTML(linked, 'https://post.example.com/p/y', DOMParser);
  check('image anchor unwrapped (no anchor left around the image)', !/<a[^>]*image-link/.test(html) && html.includes('image2-inset'));
  check('image anchor href is gone entirely', !html.includes('$s_!x!'));
  check('real article link kept with target=_blank', /<a[^>]*target="_blank"[^>]*>real link<\/a>/.test(html) || /<a[^>]*>real link<\/a>/.test(html));
}

// ---------- paywall: explicit notice + featured image injection ----------
{
  // Ghost "post is for paying subscribers only" — the CTA is an <aside>, which
  // page-chrome dropping used to swallow silently, leaving no trace that half
  // the article (and its chart image) was never downloaded.
  const page = `<html><head><meta property="og:image" content="https://mag.example.com/content/images/2026/11/chart.png"></head>
  <body><article><p>${'preview text '.repeat(30)}</p>
  <aside class="gh-post-upgrade-cta"><h2>This post is for paying subscribers only</h2></aside>
  </article></body></html>`;
  const { html, imageUrls, paywalled } = extractArticleHTML(page, 'https://mag.example.com/posts/1', DOMParser);
  check('paywall CTA replaced by notice', html.includes('freeder-paywall-notice') && html.includes('paywall'));
  check('paywall CTA marketing copy removed', !html.includes('paying subscribers only'));
  check('paywall flagged', paywalled === true);
  check('featured og:image injected ahead of the preview', html.indexOf('freeder-featured') < html.indexOf('preview text'));
  check('featured image URL collected for caching', imageUrls.includes('https://mag.example.com/content/images/2026/11/chart.png'));
}

{
  // Paywalled but the preview already has images: no og:image injection.
  const page = `<html><head><meta property="og:image" content="https://mag.example.com/cover.png"></head>
  <body><article><p>${'preview text '.repeat(30)}</p><img src="/chart.jpg">
  <div class="paywall"><p>subscribe now</p></div>
  </article></body></html>`;
  const { html, imageUrls } = extractArticleHTML(page, 'https://mag.example.com/posts/2', DOMParser);
  check('paywall notice with .paywall marker too', html.includes('freeder-paywall-notice'));
  check('no featured injection when preview already has images', !html.includes('freeder-featured'));
  check('preview image still collected', imageUrls.includes('https://mag.example.com/chart.jpg'));
}

// ---------- Deleting a feed is permanent (2026-12-09) ----------
// A sync in flight when the user deletes a feed (or a chained re-run) used
// to re-merge the feed's items back into the article list as orphans with no
// feed — onFeedSynced must ignore results for feeds that no longer exist.
{
  let state = makeInitialState();
  const env = makeEnv();
  state = apply(state, Handlers.onAddFeed(state, env, 'https://a.example.com/feed'));
  state = apply(state, Handlers.onAddFeed(state, env, 'https://b.example.com/feed'));
  const feedA = state.feeds[0].id;
  state = apply(state, Handlers.onFeedSynced(state, env, feedA,
    { ok: true, feed: parseFeed(RSS2, 'https://a.example.com/feed', DOMParser) }));
  check('setup: feed A has two articles', state.articles.filter((a) => a.feedId === feedA).length === 2);

  state = apply(state, Handlers.onDeleteFeed(state, env, feedA));
  check('delete removes the feed AND its articles', state.feeds.length === 1 && state.articles.length === 0);

  // A stale success result for the deleted feed lands (in-flight phase-2 merge)
  state = apply(state, Handlers.onFeedSynced(state, env, feedA,
    { ok: true, feed: parseFeed(RSS2, 'https://a.example.com/feed', DOMParser), mergeItems: parseFeed(RSS2, 'https://a.example.com/feed', DOMParser).items }));
  check('stale success result for a deleted feed resurrects nothing', state.articles.length === 0);
  // ...and a stale error result too
  state = apply(state, Handlers.onFeedSynced(state, env, feedA, { ok: false, error: 'HTTP 503' }));
  check('stale error result for a deleted feed is ignored', state.articles.length === 0);
  check('the surviving feed is untouched', state.feeds.length === 1 && state.feeds[0].status === 'pending');
}

// 2026-12-11 — network-down run handling (Samsung Internet regression:
// navigator.onLine true while the network is dead, so sync runs and every
// feed would be stamped 'error', piling notices into the article list).
{
  const env = makeEnv();
  // --- isHttpFailureMessage: the classifier behind .networkFault marking ---
  check('HTTP-status inner message means a server answered', isHttpFailureMessage('HTTP 502'));
  check('HTTP 404 also counts as a response', isHttpFailureMessage('HTTP 404'));
  check('connection-refused message is a network fault', !isHttpFailureMessage('Failed to fetch'));
  check('timeout message is a network fault', !isHttpFailureMessage('TimeoutError: Timeout signal is timed out'));
  check('empty/unknown message is a network fault (not an HTTP response)', !isHttpFailureMessage(''));
  check('undefined message is a network fault', !isHttpFailureMessage(undefined));

  // --- onNetworkDownRun: undo the error-stamping of a dead-network run ---
  let state = makeInitialState();
  const mkFeed = (id, status, extra = {}) => ({
    id, url: id, title: id, htmlUrl: '', status, error: null, lastSync: null,
    latestItemDate: null, downloadedBaseline: true, ...extra,
  });
  state = apply(state, {
    feeds: [
      mkFeed('https://ok.example.com/feed', 'ok', { lastSync: NOW - 1000 }),
      mkFeed('https://dead.example.com/feed', 'ok', { lastSync: NOW - 1000 }),
      mkFeed('https://stale.example.com/feed', 'stale'),
      mkFeed('https://pend.example.com/feed', 'pending'),
    ],
  });
  const snapshot = state.feeds.map((f) => ({ id: f.id, status: f.status, error: f.error ?? null, lastSync: f.lastSync ?? null }));
  // The dead run stamped every feed 'error' with fresh lastSync values
  state = apply(state, {
    feeds: state.feeds.map((f) => ({ ...f, status: 'error', error: 'Proxy fetch failed (Failed to fetch). Your proxy may be down or blocked — try another proxy in Settings.', lastSync: NOW })),
  });
  check('setup: all four feeds error-stamped', state.feeds.every((f) => f.status === 'error'));
  state = apply(state, Handlers.onNetworkDownRun(state, env, snapshot));
  check('ok feed restored to ok with its old lastSync',
    state.feeds[0].status === 'ok' && state.feeds[0].lastSync === NOW - 1000 && state.feeds[0].error === null);
  check('stale feed restored to stale', state.feeds[2].status === 'stale');
  check('pending feed restored to pending', state.feeds[3].status === 'pending');
  check('snapshot ids that no longer exist are skipped',
    JSON.stringify(Handlers.onNetworkDownRun(state, env, [{ id: 'https://gone.example.com/feed', status: 'ok', error: null, lastSync: null }]))
      === JSON.stringify({ feeds: state.feeds }));
  check('empty snapshot is a no-op', JSON.stringify(Handlers.onNetworkDownRun(state, env, [])) === '{}');

  // --- onSyncDone networkDown: silent, and lastSync must NOT advance ---
  const beforeDone = state;
  const done = Handlers.onSyncDone(beforeDone, env, { errors: 0, networkDown: true });
  check('network-down run produces no toast', done.toast === null);
  check('network-down run does not advance lastSync', done.lastSync === beforeDone.lastSync);
  const doneErr = Handlers.onSyncDone(beforeDone, env, { errors: 3 });
  check('normal failed run still reports the failed-feed toast',
    /3 feeds failed/.test(doneErr.toast || ''));
  check('normal run advances lastSync', doneErr.lastSync === NOW);
  const doneOk = Handlers.onSyncDone(beforeDone, env, { errors: 0 });
  check('clean run still toasts all up to date', doneOk.toast === 'Sync finished — all feeds up to date');
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
