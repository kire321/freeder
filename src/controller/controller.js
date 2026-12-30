// freeder controller — ALL business logic. Pure ESM, no DOM access.
// User actions -> Handlers[event](state, env, ...args) -> partial state updates.
// The View renders only what getProps(state, env) returns.
// DOM-dependent operations (XML/HTML parsing) receive their DOMParser via env.

import { sanitizeArticleHTML, extractArticleHTML } from '../shared/article-extract.js';

export const ARTICLES_PER_FEED = 25;
export const FULL_CONTENT_PER_FEED = 10;
// 2026-12-21: was 30 — but an <img> carries BOTH src and 2 slimmed srcset
// candidates (up to 3 URLs per rendered image), so 30 URLs starved every
// <img> past roughly the 10th one on image-rich articles. 120 URLs covers
// full galleries while the byte budget still bounds total cache size.
export const MAX_IMAGES_PER_ARTICLE = 120;
export const STALE_MS = 183 * 24 * 3600 * 1000; // ~6 months
export const AUTOSYNC_MS = 3600 * 1000; // auto-sync when back online after 1h
// Issue #3: read articles are auto-deleted once they have been read for
// more than a week (readAt; legacy records fall back to publishedAt).
export const READ_ARTICLE_TTL_MS = 7 * 24 * 3600 * 1000;
// Issue #4 (2026-11-29 redesign, AntennaPod-style): downloaded content is
// kept for one week of ARTICLE AGE (publishedAt; fallback readAt/fetchedAt),
// then stripped and the article moves to 'none'.
export const DOWNLOAD_TTL_MS = 7 * 24 * 3600 * 1000;
// Per-article download state machine (dlState):
//   'pending'     — user wants it offline; sync engine works the queue
//   'in-progress' — being fetched right now
//   'failed'      — fetch failed; sticky until user re-intends
//   'offline'     — full content + images cached
//   'none'        — not scheduled (metadata + summary only)
export const DOWNLOAD_STATES = ['pending', 'in-progress', 'failed', 'offline', 'none'];

// ---------------------------------------------------------------------------
// State

// One-time migration for state saved by versions without the download
// state machine (issue #4): every article defaults to 'none' (not
// scheduled — an old install must not suddenly mass-download its back
// catalog), an interrupted 'in-progress' becomes 'pending', and feeds
// without the baseline flag count as established (new items on later
// syncs go 'pending' normally). Pure — db.loadPersisted applies it, and
// the unit tests exercise it directly.
// Fetch-failure classification (2026-12-11). The sync engine must
// distinguish "the network itself is down" from "a server answered with an
// error": a device whose Wi-Fi is associated but has no working internet
// reports navigator.onLine === true on Android browsers (Samsung Internet
// included — the user's 2026-12-11 regression report), so navigator.onLine
// alone cannot gate syncing. The inner fetch error carries the distinction:
// an "HTTP <status>" message means a response WAS received (the network
// works; the proxy/upstream/feed is at fault), anything else (connection
// refused, DNS failure, timeout) means the browser never reached a server.
// sync.ts marks thrown errors with .networkFault explicitly; anything
// unmarked is treated as NOT a network fault — conservative, because a
// wrongly suppressed feed error is worse than a redundant offline notice.
export function isHttpFailureMessage(message) {
  return /^HTTP \d{3}/.test(String(message || ''));
}

// Cache-leak invariant (user bug #3, 2026-12-21): an article NOT marked for
// download ('none') must never keep downloaded full text or cached-image
// bookkeeping on disk or render it in the reader. Only the feed summary
// survives as a preview. Supersedes the 2026-12-01/06 "keep feed content on
// none" rule that let OPML-imported backlog and refused downloads read in
// full offline without a download chip.
// Transient stash (module-level, NEVER persisted) of feed-provided inline
// full content for articles that land on dlState 'none'. The cache-leak rule
// strips full content from 'none' articles at merge time — but when the user
// EXPLICITLY downloads such an article, the feed copy it originally arrived
// with satisfies the download without a separate page fetch (full-text feeds
// like Grizzle/Substack, probe A). Cleared at the start of every syncAll; a
// restart empties it and the queue falls back to a real page fetch.
const feedInlineContent = new Map();
const FEED_INLINE_MAX_ENTRIES = 500;
const FEED_INLINE_MAX_BYTES = 512 * 1024;
export function rememberFeedInlineContent(id, html) {
  if (typeof html !== 'string' || html.length === 0 || html.length > FEED_INLINE_MAX_BYTES) return;
  if (feedInlineContent.size >= FEED_INLINE_MAX_ENTRIES) {
    feedInlineContent.delete(feedInlineContent.keys().next().value);
  }
  feedInlineContent.set(id, html);
}
export function peekFeedInlineContent(id) { return feedInlineContent.get(id); }
export function consumeFeedInlineContent(id) { feedInlineContent.delete(id); }
export function clearFeedInlineContent() { feedInlineContent.clear(); }

function stripNoneDownloadFields(rec) {
  return {
    ...rec,
    contentHTML: '',
    imageUrls: [],
    contentStatus: rec.summaryHTML ? 'summary' : 'none',
    fetchedAt: null,
    intentAt: null,
  };
}

export function normalizeLoadedState(feeds, articles) {
  return {
    feeds: (feeds || []).map((f) => ({
      ...f,
      downloadedBaseline: f.downloadedBaseline !== false,
      // Import-backlog gate migration (2026-12-01): feeds stored by earlier
      // builds have no importedAt. Their lastSync is the closest proxy for
      // "when the current feed set was (re)built" — articles published before
      // it are import backlog and must not retroactively get download intent.
      // Feeds that never synced get 0 = gate inactive (their baseline flip
      // logic already keeps first-sync ingest at 'none').
      importedAt: f.importedAt ?? f.lastSync ?? 0,
    })),
    articles: (articles || []).map((a) => {
      const dlState = a.dlState === 'in-progress' ? 'pending' : (DOWNLOAD_STATES.includes(a.dlState) ? a.dlState : 'none');
      const base = { ...a, dlState, scrollPos: Number(a.scrollPos) || 0 };
      return dlState === 'none' ? stripNoneDownloadFields(base) : base;
    }),
  };
}

export function makeInitialState() {
  return {
    feeds: [], // {id, url, title, htmlUrl, status: pending|ok|error|stale, error, lastSync, latestItemDate}
    articles: [], // see onFeedSynced for shape
    showRead: true,
    feedFilter: null, // feedId when the article list is filtered to one feed (backlog item 3)
    currentArticleId: null,
    settingsOpen: false,
    isSyncing: false,
    syncProgress: { done: 0, total: 0, label: '' },
    lastSync: null,
    toast: null,
    proxyUrl: '',
    actionMenu: null, // {articleId}
    skipPhraseModal: null, // feedId while the skip-phrase dialog is open
  };
}

// ---------------------------------------------------------------------------
// Small helpers

function elsByLocal(root, name) {
  // querySelectorAll('*') + localName filter: namespace-agnostic and works in
  // both browsers and linkedom (whose Element.getElementsByTagName('*') misbehaves
  // AND whose localName keeps the prefix, e.g. "dc:creator" — hence the suffix match)
  return [...root.querySelectorAll('*')].filter((e) =>
    e.localName === name || (e.localName && e.localName.endsWith(':' + name)));
}

function text(el) {
  return el ? (el.textContent || '').trim() : '';
}

// Second-pass entity decode for plain-text fields. Some feeds (New Left
// Review's Sidecar) double-encode their titles: the XML carries
// `&amp;ldquo;`, which parses to the literal string "&ldquo;" — we'd show the
// entity verbatim. A correct feed encodes a literal "&" as `&amp;`, which
// parses to "&" and is left alone here (no trailing `name;` pattern). A truly
// intended literal "&ldquo;" would arrive as `&amp;ldquo;` → "&ldquo;" and
// would decode — indistinguishable from the bug, and the bug is the common
// case. HTML content fields are NOT run through this: entities there are
// decoded by the browser at render time.
const TEXT_ENTITIES = {
  quot: '"', amp: '&', apos: "'", lt: '<', gt: '>',
  nbsp: '\u00a0', iexcl: '\u00a1', cent: '\u00a2', pound: '\u00a3', curren: '\u00a4',
  yen: '\u00a5', brvbar: '\u00a6', sect: '\u00a7', uml: '\u00a8', copy: '\u00a9',
  ordf: '\u00aa', laquo: '\u00ab', not: '\u00ac', shy: '\u00ad', reg: '\u00ae',
  macr: '\u00af', deg: '\u00b0', plusmn: '\u00b1', sup2: '\u00b2', sup3: '\u00b3',
  acute: '\u00b4', micro: '\u00b5', para: '\u00b6', middot: '\u00b7', cedil: '\u00b8',
  sup1: '\u00b9', ordm: '\u00ba', raquo: '\u00bb', frac14: '\u00bc', frac12: '\u00bd',
  frac34: '\u00be', iquest: '\u00bf', times: '\u00d7', divide: '\u00f7',
  ndash: '\u2013', mdash: '\u2014', lsquo: '\u2018', rsquo: '\u2019', sbquo: '\u201a',
  ldquo: '\u201c', rdquo: '\u201d', bdquo: '\u201e', dagger: '\u2020', Dagger: '\u2021',
  bull: '\u2022', hellip: '\u2026', permil: '\u2030', prime: '\u2032', Prime: '\u2033',
  lsaquo: '\u2039', rsaquo: '\u203a', oline: '\u203e', frasl: '\u2044', euro: '\u20ac',
  trade: '\u2122', larr: '\u2190', uarr: '\u2191', rarr: '\u2192', darr: '\u2193',
  harr: '\u2194', minus: '\u2212', lowast: '\u2217', radic: '\u221a', infin: '\u221e',
  cap: '\u2229', cup: '\u222a', ne: '\u2260', equiv: '\u2261', le: '\u2264', ge: '\u2265',
  sum: '\u2211', prod: '\u220f', part: '\u2202', int: '\u222b', asymp: '\u2248',
  oplus: '\u2295', otimes: '\u2297', perp: '\u22a5', sdot: '\u22c5',
  lceil: '\u2308', rceil: '\u2309', lfloor: '\u230a', rfloor: '\u230b',
  hearts: '\u2665', diams: '\u2666', clubs: '\u2663', spades: '\u2660',
  Alpha: '\u0391', Beta: '\u0392', Gamma: '\u0393', Delta: '\u0394',
  Epsilon: '\u0395', Zeta: '\u0396', Eta: '\u0397', Theta: '\u0398',
  Iota: '\u0399', Kappa: '\u039a', Lambda: '\u039b', Mu: '\u039c', Nu: '\u039d',
  Xi: '\u039e', Omicron: '\u039f', Pi: '\u03a0', Rho: '\u03a1', Sigma: '\u03a3',
  Tau: '\u03a4', Upsilon: '\u03a5', Phi: '\u03a6', Chi: '\u03a7', Psi: '\u03a8',
  Omega: '\u03a9', alpha: '\u03b1', beta: '\u03b2', gamma: '\u03b3', delta: '\u03b4',
  epsilon: '\u03b5', zeta: '\u03b6', eta: '\u03b7', theta: '\u03b8', iota: '\u03b9',
  kappa: '\u03ba', lambda: '\u03bb', mu: '\u03bc', nu: '\u03bd', xi: '\u03be',
  omicron: '\u03bf', pi: '\u03c0', rho: '\u03c1', sigmaf: '\u03c2', sigma: '\u03c3',
  tau: '\u03c4', upsilon: '\u03c5', phi: '\u03c6', chi: '\u03c7', psi: '\u03c8',
  omega: '\u03c9', thetasym: '\u03d1', upsih: '\u03d2', piv: '\u03d6',
};

function decodeTextEntities(s) {
  if (typeof s !== 'string' || !s.includes('&')) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]*);/g, (m, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X'
        ? parseInt(body.slice(2), 16)
        : parseInt(body.slice(1), 10);
      if (Number.isFinite(code) && code >= 0x20 && code <= 0x10FFFF) {
        try { return String.fromCodePoint(code); } catch { return m; }
      }
      return m;
    }
    return Object.prototype.hasOwnProperty.call(TEXT_ENTITIES, body) ? TEXT_ENTITIES[body] : m;
  });
}

function parseDate(s) {
  if (!s) return null;
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : t;
}

function escapeXml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function stripTags(html) {
  return String(html || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

function normalizeFeedUrl(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  let u;
  try { u = new URL(trimmed); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  return u.href;
}

// ---------------------------------------------------------------------------
// OPML

export function parseOPML(xmlText, DOMParserImpl) {
  const doc = new DOMParserImpl().parseFromString(xmlText, 'text/xml');
  const rootEl = doc.documentElement;
  if (!rootEl || rootEl.localName !== 'opml') throw new Error('Not an OPML file');
  const outlines = elsByLocal(doc, 'outline').filter((o) => o.getAttribute('xmlUrl'));
  if (outlines.length === 0) throw new Error('No feeds found in OPML file');
  return outlines.map((o) => ({
    title: o.getAttribute('title') || o.getAttribute('text') || o.getAttribute('xmlUrl'),
    xmlUrl: (o.getAttribute('xmlUrl') || '').trim(),
    htmlUrl: (o.getAttribute('htmlUrl') || '').trim(),
  })).filter((f) => f.xmlUrl);
}

export function buildOPML(feeds) {
  const outlines = feeds.map((f) =>
    `    <outline type="rss" text="${escapeXml(f.title)}" title="${escapeXml(f.title)}" xmlUrl="${escapeXml(f.url)}" htmlUrl="${escapeXml(f.htmlUrl || '')}"/>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0">
  <head><title>freeder subscriptions</title></head>
  <body>
${outlines}
  </body>
</opml>
`;
}

// ---------------------------------------------------------------------------
// Feed parsing (RSS 2.0, RSS 1.0/RDF, Atom)

function parseItemRSS(item) {
  const title = decodeTextEntities(text(elsByLocal(item, 'title')[0]));
  const link = text(elsByLocal(item, 'link')[0]);
  const guid = text(elsByLocal(item, 'guid')[0]);
  const encoded = elsByLocal(item, 'encoded')[0]; // content:encoded
  const description = decodeTextEntities(text(elsByLocal(item, 'description')[0]));
  const author = decodeTextEntities(
    text(elsByLocal(item, 'creator')[0]) || // dc:creator
    text(elsByLocal(item, 'author')[0]) ||
    text(elsByLocal(item, 'managingEditor')[0]));
  const dateStr =
    text(elsByLocal(item, 'pubDate')[0]) ||
    text(elsByLocal(item, 'date')[0]) || // dc:date
    text(elsByLocal(item, 'published')[0]) ||
    text(elsByLocal(item, 'updated')[0]);
  const enclosure = elsByLocal(item, 'enclosure')
    .map((e) => e.getAttribute('url')).find((u) => u && /\.(jpe?g|png|gif|webp|avif)(\?|$)/i.test(u));
  const mediaContent = elsByLocal(item, 'content')
    .map((e) => e.getAttribute('url'))
    .find((u) => u && /^(https?:)?\/\//.test(u));

  const contentHTML = encoded ? (encoded.textContent || '').trim() : '';
  let summaryHTML = description;
  // Some feeds put the comic/image ONLY in a media enclosure
  if (enclosure && !(contentHTML + summaryHTML).includes(enclosure)) {
    const img = `<p><img src="${enclosure}" alt=""></p>`;
    summaryHTML = (summaryHTML || '') + img;
  } else if (mediaContent && !(contentHTML + summaryHTML).includes(mediaContent)) {
    summaryHTML = (summaryHTML || '') + `<p><img src="${mediaContent}" alt=""></p>`;
  }
  return { title, link, guid, contentHTML, summaryHTML, author, publishedAt: parseDate(dateStr) };
}

function parseEntryAtom(entry) {
  const title = decodeTextEntities(text(elsByLocal(entry, 'title')[0]));
  const links = elsByLocal(entry, 'link');
  const alt = links.find((l) => !l.getAttribute('rel') || l.getAttribute('rel') === 'alternate') || links[0];
  const link = alt ? (alt.getAttribute('href') || '') : '';
  const guid = text(elsByLocal(entry, 'id')[0]);
  const authorEl = elsByLocal(entry, 'author')[0];
  const author = authorEl ? decodeTextEntities(text(elsByLocal(authorEl, 'name')[0])) : '';
  const contentEl = elsByLocal(entry, 'content')[0];
  let contentHTML = '';
  if (contentEl) {
    if (contentEl.childElementCount > 0 && (contentEl.getAttribute('type') || '').includes('xhtml')) {
      contentHTML = contentEl.innerHTML || '';
    } else {
      contentHTML = (contentEl.textContent || '').trim();
    }
  }
  const summaryHTML = decodeTextEntities(text(elsByLocal(entry, 'summary')[0]));
  const dateStr =
    text(elsByLocal(entry, 'published')[0]) ||
    text(elsByLocal(entry, 'updated')[0]) ||
    text(elsByLocal(entry, 'issued')[0]);
  return { title, link, guid, contentHTML, summaryHTML, author, publishedAt: parseDate(dateStr) };
}

export function parseFeed(xmlText, feedUrl, DOMParserImpl) {
  const doc = new DOMParserImpl().parseFromString(xmlText, 'text/xml');
  if (!doc || !doc.documentElement) throw new Error('Could not parse feed XML');
  if (doc.getElementsByTagName('parsererror').length > 0) throw new Error('Malformed feed XML');
  const root = doc.documentElement;
  if (root.localName === 'html' || root.localName === 'body') throw new Error('Feed URL returned an HTML page, not a feed');

  let title;
  let htmlUrl;
  let rawItems = [];

  if (root.localName === 'feed') {
    // Atom
    title = decodeTextEntities(text(elsByLocal(root, 'title')[0]));
    const alt = elsByLocal(root, 'link').find((l) => !l.getAttribute('rel') || l.getAttribute('rel') === 'alternate');
    htmlUrl = alt ? (alt.getAttribute('href') || '') : '';
    rawItems = elsByLocal(root, 'entry').map(parseEntryAtom);
  } else if (root.localName === 'RDF' || (root.localName && root.localName.endsWith(':RDF'))) {
    // RSS 1.0/RDF — items live under the ROOT, not inside channel
    const channel = elsByLocal(root, 'channel')[0];
    title = channel ? text(elsByLocal(channel, 'title')[0]) : '';
    htmlUrl = channel ? text(elsByLocal(channel, 'link')[0]) : '';
    rawItems = elsByLocal(root, 'item').map(parseItemRSS);
  } else {
    // RSS 2.0
    const channel = elsByLocal(root, 'channel')[0];
    if (!channel) throw new Error('Feed has no channel element');
    title = decodeTextEntities(text(elsByLocal(channel, 'title')[0]));
    htmlUrl = text(elsByLocal(channel, 'link')[0]);
    rawItems = elsByLocal(channel, 'item').map(parseItemRSS);
  }

  const items = rawItems
    .map((it) => ({
      id: it.guid || it.link || it.title,
      title: it.title || '(untitled)',
      link: it.link || '',
      author: it.author || '',
      publishedAt: it.publishedAt,
      summaryHTML: it.summaryHTML || '',
      contentHTML: it.contentHTML || '',
    }))
    .filter((it) => it.id && (it.link || it.title))
    .sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0))
    .slice(0, ARTICLES_PER_FEED);
  // Some payloads carry the same item more than once (repeated <item> blocks,
  // or unescaped embedded XML that re-declares items). Uniq by computed id so
  // downstream merges never see a duplicate in one payload.
  const seenItemIds = new Set();
  const uniqueItems = items.filter((it) => (seenItemIds.has(it.id) ? false : (seenItemIds.add(it.id), true)));

  if (uniqueItems.length === 0) throw new Error('Feed contains no articles');
  return { title: title || feedUrl, htmlUrl, items: uniqueItems };
}

// ---------------------------------------------------------------------------
// getProps

function sortedArticles(state) {
  return [...state.articles].sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0));
}

function visibleArticles(state) {
  let sorted = sortedArticles(state);
  // Feed filter (backlog item 3): sidebar feed tap restricts the list to one
  // feed. Applied BEFORE the read filter so both compose.
  if (state.feedFilter) sorted = sorted.filter((a) => a.feedId === state.feedFilter);
  return state.showRead ? sorted : sorted.filter((a) => !a.read);
}

// getProps perf (2026-12-09): building list view-props used to re-run a
// tag-strip regex over EVERY article's full HTML on EVERY render — with
// hundreds of downloaded articles that is tens of MB of regex per render,
// and the list froze while scrolling/toggling on the Tab A7. Article records
// are immutable (any change creates a new record object), so a WeakMap keyed
// by the record caches the view object per VERSION; unchanged articles keep
// referential identity across renders, which lets React.memo skip their
// cards when something unrelated changes. feedTitle is part of the validity
// check because a feed rename alone must refresh its articles' cards.
const articleViewCache = new WeakMap();

function articleViewProps(a, feedTitle) {
  const cached = articleViewCache.get(a);
  if (cached && cached.feedTitle === feedTitle) return cached;
  // List-card thumbnail is an online preview from the feed summary (SW never
  // caches preview requests — lesson #35). Do NOT read it from imageUrls:
  // 'none' articles have imageUrls stripped by the cache-leak rule, and their
  // list cards should still show their summary thumbnail when online.
  let summaryThumb = null;
  const sumHtml = String(a.summaryHTML || '').slice(0, 16384);
  const m = /<img\b[^>]*\bsrc=["']([^"']+)["']/i.exec(sumHtml);
  if (m && /^https?:\/\//i.test(m[1])) summaryThumb = m[1];
  const thumb = (a.imageUrls || [])[0] || summaryThumb || null;
  const view = {
    id: a.id,
    feedId: a.feedId,
    feedTitle,
    title: a.title,
    publishedAt: a.publishedAt,
    read: !!a.read,
    dlState: a.dlState || 'none',
    hasContent: a.contentStatus === 'full',
    imageCount: thumb ? Math.max(1, (a.imageUrls || []).length) : 0,
    thumb,
    // The excerpt shows at most 200 chars — stripping a bounded prefix of the
    // HTML is enough, and guards against pathological multi-MB single-tag
    // bodies that would otherwise make the regex cost unbounded.
    excerpt: stripTags(String(a.summaryHTML || a.contentHTML || '').slice(0, 16384)).slice(0, 200),
  };
  articleViewCache.set(a, view);
  return view;
}

export function getProps(state, env) {
  const feedById = Object.fromEntries(state.feeds.map((f) => [f.id, f]));
  const articles = visibleArticles(state).map((a) => articleViewProps(a, feedById[a.feedId]?.title || ''));

  const notices = state.feeds
    .filter((f) => f.status === 'error' || f.status === 'stale' || f.status === 'pending')
    .map((f) => ({
      feedId: f.id,
      feedTitle: f.title,
      kind: f.status,
      message: f.status === 'error'
        ? `Couldn't sync: ${f.error || 'unknown error'}`
        : f.status === 'stale'
          ? 'No new articles in over 6 months'
          : 'Waiting for network — will sync when you\'re online',
      canDelete: true,
    }))
    .sort((a, b) => {
      const rank = { error: 0, pending: 1, stale: 2 };
      return rank[a.kind] - rank[b.kind] || a.feedTitle.localeCompare(b.feedTitle);
    });

  // Empty-state screen selection (2026-12-07 backlog item 2): the onboarding
  // pitch (import OPML / set a proxy) belongs ONLY before setup is complete —
  // no feeds or no proxy. Once feeds+proxy exist, an empty visible list just
  // means there's nothing unread: show a serene "all caught up" screen.
  const emptyState = articles.length === 0 && notices.length === 0
    ? (state.feeds.length === 0 || !state.proxyUrl ? 'onboarding' : 'caught-up')
    : null;

  const currentArticle = state.currentArticleId
    ? state.articles.find((a) => a.id === state.currentArticleId) || null
    : null;

  return {
    articles,
    notices,
    emptyState,
    // Capacitor migration: true in the native build — the view uses this to
    // hide browser-only chrome (Storage section, SW update flow).
    isNative: !!(env && env.isNative && env.isNative()),
    currentArticle: currentArticle
      ? { ...currentArticle, feedTitle: feedById[currentArticle.feedId]?.title || '' }
      : null,
    actionMenu: state.actionMenu,
    settingsOpen: state.settingsOpen,
    showRead: state.showRead,
    feedFilter: state.feedFilter,
    feedFilterTitle: state.feedFilter ? (feedById[state.feedFilter]?.title || '') : '',
    isSyncing: state.isSyncing,
    syncProgress: state.syncProgress,
    lastSync: state.lastSync,
    proxyUrl: state.proxyUrl,
    toast: state.toast,
    feeds: state.feeds.map((f) => ({
      id: f.id, title: f.title, url: f.url, status: f.status, error: f.error || null,
      lastSync: f.lastSync, latestItemDate: f.latestItemDate,
      skipPhrase: f.skipPhrase || null,
      articleCount: state.articles.filter((a) => a.feedId === f.id).length,
    })),
    // Skip-phrase modal: null when closed. Opened from a feed row (state is
    // the feedId string) it prefills the feed's current phrase; opened from
    // the article long-press menu (state is {feedId, prefill, fromArticle}) it
    // prefills with the article's title by default (feature #5, 2026-12-21).
    skipPhraseModal: (() => {
      const m = state.skipPhraseModal;
      if (!m) return null;
      const feedId = typeof m === 'string' ? m : m.feedId;
      const f = feedById[feedId];
      const phrase = f?.skipPhrase || '';
      const isArt = typeof m === 'object' && !!m.fromArticle;
      return {
        feedId,
        feedTitle: f?.title || '',
        phrase,
        initialValue: isArt ? String(m.prefill ?? '') : phrase,
        fromArticle: isArt,
      };
    })(),
    counts: {
      feeds: state.feeds.length,
      articles: state.articles.length,
      unread: state.articles.filter((a) => !a.read).length,
    },
  };
}

// ---------------------------------------------------------------------------
// Handlers

export const Handlers = {
  // ----- OPML / feeds -----
  onImportOPML(state, env, xmlText) {
    const parsed = parseOPML(xmlText, env.DOMParser);
    const existing = new Set(state.feeds.map((f) => f.url));
    const fresh = parsed.filter((p) => p.xmlUrl && !existing.has(p.xmlUrl));
    const feeds = [
      ...state.feeds,
      ...fresh.map((p) => ({
        id: p.xmlUrl,
        url: p.xmlUrl,
        title: p.title,
        htmlUrl: p.htmlUrl || '',
        status: 'pending',
        error: null,
        lastSync: null,
        latestItemDate: null,
        // OPML-imported feeds do NOT mass-download (issue #4): their first
        // sync ingests metadata with dlState 'none'. After the baseline
        // sync, only items published AFTER the import go 'pending' — earlier
        // ones are cap-backlog and stay 'none' (import-backlog gate).
        downloadedBaseline: false,
        importedAt: env.now(),
      })),
    ];
    return {
      feeds,
      toast: `Imported ${fresh.length} new feed${fresh.length === 1 ? '' : 's'} (${parsed.length - fresh.length} skipped)`,
    };
  },

  onExportOPML(state, env) {
    env.downloadFile('freeder.opml', buildOPML(state.feeds));
    return { toast: `Exported ${state.feeds.length} feed${state.feeds.length === 1 ? '' : 's'}` };
  },

  onAddFeed(state, env, rawUrl) {
    const url = normalizeFeedUrl(rawUrl);
    if (!url) return { toast: 'Please enter a valid feed URL (https://…)' };
    if (state.feeds.some((f) => f.url === url)) return { toast: 'This feed is already in your list' };
    const feed = {
      id: url, url, title: url, htmlUrl: '', status: 'pending',
      error: null, lastSync: null, latestItemDate: null,
      // A feed added by hand downloads its articles right away (user
      // decision, issue #4): its first sync creates articles as 'pending'.
      downloadedBaseline: true,
    };
    const offline = !env.isOnline();
    return {
      feeds: [...state.feeds, feed],
      toast: offline
        ? 'Feed saved — you\'re offline, it will sync as soon as you\'re back online'
        : 'Feed added — syncing…',
    };
  },

  onDeleteFeed(state, env, feedId) {
    const feed = state.feeds.find((f) => f.id === feedId);
    if (!feed) return {};
    return {
      feeds: state.feeds.filter((f) => f.id !== feedId),
      articles: state.articles.filter((a) => a.feedId !== feedId),
      // A filter pointing at the deleted feed would leave a permanently
      // empty list — clear it.
      feedFilter: state.feedFilter === feedId ? null : state.feedFilter,
      toast: `Deleted feed "${feed.title}"`,
    };
  },

  // Long-press action menu entry: delete the feed the pressed article belongs
  // to. Closes the menu and clears any open article (it may belong to the
  // deleted feed).
  onDeleteFeedFromMenu(state, env, articleId) {
    const article = state.articles.find((a) => a.id === articleId);
    if (!article) return { actionMenu: null };
    return {
      ...Handlers.onDeleteFeed(state, env, article.feedId),
      actionMenu: null,
      currentArticleId: null,
    };
  },

  // ----- Sync -----
  onSyncStart(state, env) {
    if (state.isSyncing) return {};
    return {
      isSyncing: true,
      syncProgress: { done: 0, total: Math.max(1, state.feeds.length), label: 'Starting sync…' },
    };
  },

  onSyncProgress(state, env, progress) {
    return { syncProgress: { ...state.syncProgress, ...progress } };
  },

  onFeedSynced(state, env, feedId, result) {
    // Deleting a feed must be PERMANENT: a sync that was already in flight
    // when the user deleted the feed (or a chained re-run) would otherwise
    // re-merge the feed's items back into the article list as orphans with
    // no feed (user report 2026-12-09: "when I delete a feed, its articles
    // remain in the list"). Progress bookkeeping is unnecessary here — the
    // sync engine overwrites syncProgress with its own done/total counters
    // right after this handler returns.
    if (!state.feeds.some((f) => f.id === feedId)) return {};
    const now = env.now();
    const feeds = state.feeds.map((f) => {
      if (f.id !== feedId) return f;
      if (!result.ok) {
        // A fetch failure must not flicker a KNOWN-stale feed to 'error' —
        // staleness is a fact about the feed's content, not this sync
        // attempt (test-e2e-basic STEP 6: offline boot re-sync would
        // otherwise mask the stale notice behind a transient error).
        return { ...f, status: f.status === 'stale' ? 'stale' : 'error', error: result.error || 'unknown error', lastSync: now };
      }
      const items = result.feed.items || [];
      const latest = items.reduce((m, it) => Math.max(m, it.publishedAt || 0), 0) || null;
      const stale = latest ? (now - latest > STALE_MS) : true;
      // NB: 'downloadedBaseline' is NOT flipped here. The sync engine merges
      // in two phases (metadata first, items in a second onFeedSynced call
      // after all feeds are fetched) — flipping in this handler would make
      // phase 2 read baseline=true and mass-download an OPML import's first
      // sync. The flip happens in onSyncDone, after the run's merges.
      return {
        ...f,
        title: result.feed.title || f.title,
        htmlUrl: result.feed.htmlUrl || f.htmlUrl,
        status: stale ? 'stale' : 'ok',
        error: null,
        lastSync: now,
        latestItemDate: latest,
      };
    });

    let articles = [...state.articles];
    if (result.ok) {
      // Self-heal legacy duplicate ids: older merges could store the same
      // article id more than once (see below); collapse to the first record.
      const seenDedupe = new Set();
      articles = articles.filter((a) => (seenDedupe.has(a.id) ? false : (seenDedupe.add(a.id), true)));
      // Optional per-sync budget (set by the sync engine): ingest at most
      // maxNewItems of this feed's items this run. Items are newest-first, so
      // the slice keeps the freshest articles; the rest arrive on later syncs.
      // Staleness above still uses the FULL item list. The engine may instead
      // pass mergeItems explicitly (global newest-first selection across all
      // feeds in the run) — those bypass the maxNewItems slice.
      const mergeItems = result.mergeItems
        ? result.mergeItems
        : result.maxNewItems != null
          ? (result.feed.items || []).slice(0, Math.max(0, result.maxNewItems))
          : (result.feed.items || []);
      // Existing-lookup map MUST be updated as we push: a payload carrying the
      // same new id twice used to push two records (the map only held
      // pre-loop state), creating permanent duplicate article cards.
      const existingById = new Map(articles.map((a) => [a.id, a]));
      // Issue #4 (AntennaPod-style download states): a feed that hasn't
      // completed a baseline sync (fresh OPML import) ingests articles as
      // 'none' — this is what stops a first import from mass-downloading
      // hundreds of article pages and thousands of images. Established feeds
      // (and hand-added feeds) create articles as 'pending'.
      const feedRec = state.feeds.find((f) => f.id === feedId);
      const feedBaseline = feedRec?.downloadedBaseline !== false;
      // Import-backlog gate (user report 2026-12-01): the 100-new-articles
      // cap spreads an OPML import over MANY syncs, and downloadedBaseline
      // flips after the FIRST — so every post-flip batch took the "new item
      // on an established feed" path and mass-downloaded (v3.7 gated the
      // first sync only; articles 100→200→300 still downloaded). The
      // durable distinction is TIME: articles published BEFORE their feed
      // was OPML-imported are backlog and never get download intent; only
      // articles published after the import do. Hand-added feeds have no
      // importedAt and keep their issue-#4 behavior (first sync downloads
      // everything). Legacy feeds without importedAt were backfilled from
      // lastSync in normalizeLoadedState.
      const importedAt = feedRec?.importedAt || 0;
      // Skip phrase (2026-12-07 backlog item 3): articles whose title contains
      // the feed's phrase are marked read at ingest and never get download
      // intention — the merge below applies this to both new and re-merged
      // records, so a matching article can't slip in via any sync path.
      const skipPhrase = (feedRec?.skipPhrase || '').trim().toLowerCase();
      for (const item of mergeItems) {
        const id = `${feedId}::${item.id}`;
        const prev = existingById.get(id);
        // 'none' articles are metadata-only: a re-sync must NOT re-land
        // feed-provided content the user removed with "Remove download" (or
        // that the week-old-download prune stripped) — pre-fix the content
        // reappeared on the next sync and looked exactly like a re-download.
        const strippedNone = prev?.dlState === 'none';
        const afterImport = !importedAt || !!(item.publishedAt && item.publishedAt >= importedAt);
        // Sanitize feed-provided HTML up front: absolutize URLs, collect image
        // URLs, and swap iframes/videos/embeds for explicit placeholders.
        const clean = (html) => (html ? sanitizeArticleHTML(html, item.link || '', env.DOMParser) : null);
        const cleanSummary = clean(item.summaryHTML);
        const cleanContent = clean(item.contentHTML);
        const summaryHTML = cleanSummary ? cleanSummary.html : (prev?.summaryHTML && !item.summaryHTML ? prev.summaryHTML : '');
        const collected = new Set([...(cleanSummary?.imageUrls || []), ...(cleanContent?.imageUrls || [])]);
        // Feed-provided full content is already offline-available — but only
        // for feeds past their download baseline (established or hand-added)
        // AND published after the feed was added (import backlog excluded).
        // Without BOTH gates, an OPML re-import mass-downloaded 100 feed-full
        // articles + ~700 images per sync (user reports 2026-12-01).
        // Anything else starts per the feed's download baseline — but an
        // article already past the one-week retention window goes straight
        // to 'none': downloading it would just be pruned in the same run.
        // The age gate MUST cover BOTH branches (content:encoded included):
        // weekly read-cleanup deletes read articles, and the next sync sees
        // the feed's older items as "new". With content:encoded exempt from
        // the age gate they landed 'offline' + UNREAD and were then stripped
        // to 'none' ("Summary only") by the post-merge prune — week-old
        // articles resurrecting as unread after syncing (2026-12-30).
        const withinRetentionWindow = !item.publishedAt || now - item.publishedAt <= DOWNLOAD_TTL_MS;
        const newDlState = feedBaseline && afterImport && withinRetentionWindow
          ? (item.contentHTML ? 'offline' : 'pending')
          : 'none';
        const skipped = !!skipPhrase && (item.title || '').toLowerCase().includes(skipPhrase);
        const record = {
          id,
          feedId,
          title: item.title,
          link: item.link,
          author: item.author || '',
          publishedAt: item.publishedAt,
          summaryHTML,
          // Keep already-downloaded full content if the feed no longer provides it
          contentHTML: strippedNone
            ? prev.contentHTML
            : (prev?.contentHTML && prev.contentStatus === 'full' && !item.contentHTML
                ? prev.contentHTML
                : (cleanContent ? cleanContent.html : (prev?.contentHTML || ''))),
          contentStatus: strippedNone
            ? prev.contentStatus
            : (prev?.contentStatus === 'full' && !item.contentHTML
                ? 'full'
                : (item.contentHTML ? 'full' : (prev?.contentStatus || 'summary'))),
          imageUrls: [...new Set([...(prev?.imageUrls || []), ...collected])].slice(0, MAX_IMAGES_PER_ARTICLE),
          // New articles that are NOT downloaded by default arrive as READ
          // (user decision 2026-12-05): an article we chose not to download
          // is not "new unread mail" — it is catalogue. Only downloaded
          // articles (offline/pending) start unread. readAt is stamped at
          // ingest so the one-week read-prune measures from sync time, not
          // from a possibly-ancient publishedAt.
          read: skipped ? true : (prev ? !!prev.read : newDlState === 'none'),
          readAt: skipped
            ? (prev?.read ? (prev.readAt || now) : now)
            : (prev ? (prev.readAt || null) : (newDlState === 'none' ? now : null)),
          fetchedAt: prev?.fetchedAt || null,
          // intentAt (explicit user request, v3.14) must survive re-merges —
          // without it the very next sync drops the stamp and the retention
          // gate refuses an old article the user explicitly asked to download.
          intentAt: prev?.intentAt || null,
          // Per-article reading position (feature #4, 2026-12-21): survives
          // re-merges so background syncs never jump an open or saved article
          // back to the top.
          scrollPos: prev?.scrollPos || 0,
          dlState: skipped
            ? (prev && prev.dlState !== 'pending' ? prev.dlState : 'none')
            : (prev?.dlState ?? newDlState),
        };
        // Cache-leak guard (2026-12-21): any article landing on 'none' (new
        // backlog item, skipped download, or prior 'none') loses its full
        // content and image cache list so non-downloaded articles never keep
        // full text/images in storage or on screen.
        if (record.dlState === 'none') {
          // The feed's inline copy may still satisfy an EXPLICIT download:
          // stash it transiently (never persisted, never displayed) for the
          // download queue. Without this, full-text feeds lost their content
          // to the cache-leak strip and the queue re-fetched the page.
          if (cleanContent?.html) rememberFeedInlineContent(id, cleanContent.html);
          const stripped = stripNoneDownloadFields(record);
          record.contentHTML = stripped.contentHTML;
          record.imageUrls = stripped.imageUrls;
          record.contentStatus = stripped.contentStatus;
          record.fetchedAt = stripped.fetchedAt;
          record.intentAt = stripped.intentAt;
        }
        if (prev) {
          articles = articles.map((a) => (a.id === id ? record : a));
        } else {
          articles.push(record);
        }
        existingById.set(id, record);
      }
      // Prune to the newest ARTICLES_PER_FEED per feed
      const perFeed = new Map();
      for (const a of [...articles].sort((x, y) => (y.publishedAt || 0) - (x.publishedAt || 0))) {
        const list = perFeed.get(a.feedId) || [];
        if (list.length < ARTICLES_PER_FEED) { list.push(a.id); perFeed.set(a.feedId, list); }
      }
      const keep = new Set([...perFeed.values()].flat());
      articles = articles.filter((a) => keep.has(a.id));
    }

    const done = Math.min(state.syncProgress.total, state.syncProgress.done + 1);
    return {
      feeds,
      articles,
      syncProgress: { ...state.syncProgress, done, label: result.ok ? '' : `Failed: ${state.feeds.find((f) => f.id === feedId)?.title || feedId}` },
    };
  },

  onArticleContent(state, env, articleId, payload) {
    return {
      articles: state.articles.map((a) => {
        if (a.id !== articleId) return a;
        // A download attempt just finished (the engine marks the article
        // 'in-progress' before fetching): land it on its final state.
        // Articles NOT in a download attempt keep their dlState — otherwise
        // the image-prefetch test-rewrite path would flip 'none' articles to
        // 'offline' just because their summary contains an <img>.
        // 'none' articles are doubly protected: an intent REMOVAL stripped
        // their content, and a late-arriving prefetch rewrite / straggler
        // fetch must not resurrect it.
        if (a.dlState === 'none') return a;
        const dlState = a.dlState === 'in-progress'
          ? (payload.status === 'failed' && !a.contentHTML && !payload.html ? 'failed' : 'offline')
          : a.dlState;
        return {
          ...a,
          contentHTML: payload.html ?? a.contentHTML,
          imageUrls: payload.imageUrls ?? a.imageUrls,
          contentStatus: payload.status ?? 'full',
          fetchedAt: payload.status === 'failed' ? a.fetchedAt : env.now(),
          dlState,
        };
      }),
    };
  },

  // Engine marker: article download attempt starting.
  onDownloadStart(state, env, articleId) {
    return {
      articles: state.articles.map((a) => (a.id === articleId ? { ...a, dlState: 'in-progress' } : a)),
    };
  },

  // Issue #4: add/remove download intention from the long-press action menu.
  // intent=true  ('Download…'): only 'failed' and 'none' articles accept —
  // they move to 'pending' and the Store triggers a sync to work the queue.
  // intent=false ('Remove download…'): 'pending'/'in-progress'/'offline'
  // articles move to 'none'; an offline article's downloaded content is
  // deleted (summary stays — it came free with the feed).
  // scope='below'|'above' applies the action to this article and every article
  // below/above it in the visible (sorted) list, mirroring onMarkAllBelowRead.
  // (The 5th arg used to be a boolean allBelow — 'below' for true — and still
  // accepts it so older call sites/tests keep working.)
  onSetDownloadIntent(state, env, articleId, intent, scope = 'one') {
    if (scope === true) scope = 'below';
    if (scope === false) scope = 'one';
    let targets;
    if (scope === 'below' || scope === 'above') {
      const visible = visibleArticles(state);
      const idx = visible.findIndex((a) => a.id === articleId);
      if (idx === -1) return { actionMenu: null };
      targets = new Set(
        (scope === 'below' ? visible.slice(idx) : visible.slice(0, idx + 1)).map((a) => a.id),
      );
    } else {
      targets = new Set([articleId]);
    }
    const accepts = intent
      ? (s) => s === 'failed' || s === 'none'
      : (s) => s === 'pending' || s === 'in-progress' || s === 'offline';
    return {
      actionMenu: null,
      articles: state.articles.map((a) => {
        if (!targets.has(a.id) || !accepts(a.dlState || 'none')) return a;
        // intentAt marks an EXPLICIT user download request. It overrides the
        // one-week retention gate in sync.ts backfillContent (the user asked
        // for this specific article regardless of age) and makes prune use
        // fetchedAt instead of publishedAt as the retention clock.
        if (intent) return { ...a, dlState: 'pending', intentAt: env.now() };
        return {
          ...a,
          dlState: 'none',
          contentHTML: '',
          imageUrls: [],
          contentStatus: a.summaryHTML ? 'summary' : 'none',
          // Content is no longer ours (a re-sync may re-land feed-provided
          // content with status 'full' — fetchedAt is what distinguishes
          // 'downloaded by us' from 'came free with the feed').
          fetchedAt: null,
          intentAt: null,
        };
      }),
    };
  },

  // Retention-gate refusal from sync.ts backfillContent: an implicit
  // backlog download that is past the one-week window transitions to
  // 'none'. Per 2026-12-21 cache-leak rule, 'none' articles never retain
  // full content — strip contentHTML along with the download intent.
  onRetentionRefuse(state, env, articleId) {
    return {
      articles: state.articles.map((a) =>
        a.id === articleId && a.dlState === 'pending'
          ? stripNoneDownloadFields({ ...a, dlState: 'none' })
          : a,
      ),
    };
  },

  // Boot/update healing pass for past download states (2026-12-21 user
  // requirement): articles already saved by older builds as 'none' may hold
  // cached feed contentHTML; strip that content immediately so installing
  // the update visibly fixes non-downloaded articles without waiting for a
  // full feed sync. Interrupted 'in-progress' downloads requeue as 'pending'.
  onHealDownloadState(state, env) {
    let changed = false;
    const articles = (state.articles || []).map((a) => {
      if (a.dlState === 'in-progress') {
        changed = true;
        return { ...a, dlState: 'pending' };
      }
      if ((a.dlState || 'none') === 'none'
          && (a.contentHTML || (a.imageUrls && a.imageUrls.length) || a.fetchedAt || a.intentAt || a.contentStatus === 'full')) {
        changed = true;
        return stripNoneDownloadFields({ ...a, dlState: 'none' });
      }
      return a;
    });
    return changed ? { articles } : {};
  },

  // Weekly cleanup (issues #3 + #4), run at boot and after every sync:
  //  - read articles read more than a week ago are deleted outright (readAt
  //    authoritative; pre-readAt records fall back to publishedAt);
  //  - downloaded articles lose their download once their retention clock
  //    passes a week: implicit backlog downloads age from publishedAt
  //    (fallback readAt/fetchedAt); explicit user downloads (intentAt) age
  //    from fetchedAt (fallback publishedAt/readAt). Content is deleted
  //    and the article moves to 'none' — not scheduled for download.
  // Unread, recently-read, and recent downloads never prune.
  onPruneReadArticles(state, env) {
    const now = env.now();
    let removed = 0;   // read articles deleted outright
    let stripped = 0;  // old downloads deleted, article kept as 'none'
    const articles = state.articles
      .filter((a) => {
        if (!a.read) return true;
        const t = a.readAt || a.publishedAt || 0;
        if (now - t > READ_ARTICLE_TTL_MS) { removed++; return false; }
        return true;
      })
      .map((a) => {
        if (a.dlState !== 'offline') return a;
        // Explicit user downloads (intentAt) age from when we fetched them;
        // implicit backlog downloads age from publication. Both clocks
        // stop an old download from pinning storage forever.
        const age = a.intentAt
          ? a.fetchedAt || a.publishedAt || a.readAt || 0
          : a.publishedAt || a.readAt || a.fetchedAt || 0;
        if (!age || now - age <= DOWNLOAD_TTL_MS) return a;
        stripped++;
        return {
          ...a,
          dlState: 'none',
          contentHTML: '',
          imageUrls: [],
          contentStatus: a.summaryHTML ? 'summary' : 'none',
          fetchedAt: null,
          intentAt: null,
        };
      });
    if (removed === 0 && stripped === 0) return {};
    return {
      articles,
      prunedReadCount: removed,
      ...(stripped > 0 ? { strippedDownloadCount: stripped } : {}),
    };
  },

  onSyncDone(state, env, { errors = 0, networkDown = false } = {}) {
    const pruned = Handlers.onPruneReadArticles(state, env);
    // networkDown (2026-12-11): every attempted feed failed with a
    // browser-level network fault — nothing synced, so "Sync finished" (or
    // worse "N feeds failed, see notices") would be a lie. The run is
    // silent; a manual tap gets its explanation via the Store instead.
    const toast = networkDown
      ? null
      : errors > 0
        ? `Sync finished — ${errors} feed${errors === 1 ? '' : 's'} failed (see notices)`
        : 'Sync finished — all feeds up to date';
    return {
      ...pruned,
      // Issue #4: the sync engine merges in two phases (metadata first, item
      // merge later in the same run). Feeds that completed this run get their
      // 'downloadedBaseline' flip only NOW — after every merge of the run —
      // so a fresh OPML import's first sync ingests 'none' instead of
      // mass-downloading. Status 'ok' only; errored feeds retry as imports.
      feeds: state.feeds.map((f) =>
        f.status === 'ok' && f.downloadedBaseline === false ? { ...f, downloadedBaseline: true } : f),
      isSyncing: false,
      // A network-down run synced nothing: keep lastSync at its previous
      // value so the next boot/visibilitycheck auto-sync retries instead of
      // believing a fresh sync just happened.
      lastSync: networkDown ? state.lastSync : env.now(),
      syncProgress: { done: 0, total: 0, label: '' },
      toast: (() => {
        if (networkDown) return null;
        const notes = [
          pruned.prunedReadCount ? `removed ${pruned.prunedReadCount} old read article${pruned.prunedReadCount === 1 ? '' : 's'}` : '',
          pruned.strippedDownloadCount ? `freed ${pruned.strippedDownloadCount} week-old download${pruned.strippedDownloadCount === 1 ? '' : 's'}` : '',
        ].filter(Boolean);
        return notes.length > 0 ? `${toast} — ${notes.join(', ')}` : toast;
      })(),
    };
  },

  // 2026-12-11: a sync run in which EVERY attempted feed failed with a
  // browser-level network fault means the device has no working internet
  // even though navigator.onLine may report true (associated Wi-Fi with a
  // dead uplink looks "online" to Android browsers — the user's Samsung
  // Internet regression: boot/visibility auto-sync stamped every feed
  // 'error' and the notices piled up in front of the article list, the
  // exact 2026-12-07 complaint). The sync engine snapshots feed status
  // before a run and calls this to undo the error-stamping: feeds return
  // to their pre-run status/error/lastSync, so NO new notices appear.
  onNetworkDownRun(state, env, snapshot) {
    if (!Array.isArray(snapshot) || snapshot.length === 0) return {};
    const byId = new Map(snapshot.map((s) => [s.id, s]));
    return {
      feeds: state.feeds.map((f) => {
        const s = byId.get(f.id);
        // Snapshot ids that no longer exist (feed deleted mid-run) are
        // skipped by the map; everything else returns to pre-run values.
        return s ? { ...f, status: s.status, error: s.error, lastSync: s.lastSync } : f;
      }),
    };
  },

  // Backfill counterpart of onNetworkDownRun: candidates whose fetch died at
  // browser level went pending → in-progress → sticky 'failed' during a
  // dead-network run. Restore them to 'pending' so they retry when
  // connectivity actually returns — a transient Wi-Fi outage must not
  // permanently kill the user's download queue.
  onNetworkDownDownloads(state, env, articleIds) {
    const ids = new Set(articleIds || []);
    if (ids.size === 0) return {};
    return {
      articles: state.articles.map((a) => (ids.has(a.id) ? { ...a, dlState: 'pending' } : a)),
    };
  },

  needsAutoSync(state, env) {
    if (state.isSyncing || !env.isOnline() || state.feeds.length === 0) return false;
    if (state.feeds.some((f) => f.status === 'pending' || f.status === 'error')) return true;
    return !!state.lastSync && (env.now() - state.lastSync > AUTOSYNC_MS);
  },

  // ----- Read state (explicit only!) -----
  onToggleShowRead(state, env) {
    return { showRead: !state.showRead };
  },

  // Backlog item 3 (2026-12-05): tapping a feed in the sidebar filters the
  // article list to that feed; tapping it again clears the filter. Selecting
  // also closes the drawer so the user sees the filtered list immediately;
  // clearing from the filter bar keeps the drawer state as-is.
  onToggleFeedFilter(state, env, feedId) {
    const next = state.feedFilter === feedId ? null : feedId;
    return { feedFilter: next, settingsOpen: next ? false : state.settingsOpen };
  },

  // ----- Skip phrases (2026-12-07 backlog item 3) -----
  // Long-press a feed name in the sidebar -> modal to set a per-feed skip
  // phrase. Articles whose TITLE contains the phrase (case-insensitive) are
  // marked read and never get download intention — at ingest (onFeedSynced)
  // and, on FIRST set, retroactively across the feed's unread articles so
  // the user sees the phrase working.
  onOpenSkipPhraseModal(state, env, feedId) {
    return { skipPhraseModal: feedId };
  },

  // Feature #5 (2026-12-21): article long-press menu entry — same per-feed
  // skip-phrase setting, but prefilled with the pressed article's title so
  // the user can trim it down to a reusable skip phrase. Closes the action
  // menu so the modal opens cleanly on top.
  onOpenArticleSkipPhrase(state, env, articleId) {
    const article = (state.articles || []).find((a) => a.id === articleId);
    if (!article) return { actionMenu: null };
    return {
      actionMenu: null,
      skipPhraseModal: { feedId: article.feedId, prefill: article.title || '', fromArticle: true },
    };
  },

  onCloseSkipPhraseModal(state, env) {
    return { skipPhraseModal: null };
  },

  onSetSkipPhrase(state, env, feedId, rawPhrase) {
    const feed = state.feeds.find((f) => f.id === feedId);
    if (!feed) return { skipPhraseModal: null };
    const phrase = String(rawPhrase || '').trim();
    const isFirstSet = !feed.skipPhrase && !!phrase;
    let marked = 0;
    // First-time setup: sweep the feed's UNREAD articles. Changing an
    // existing phrase does NOT re-sweep — already-read articles stay read,
    // and newly matching ones are caught by the next sync's ingest skip.
    const articles = isFirstSet
      ? state.articles.map((a) => {
          if (a.feedId !== feedId || a.read) return a;
          if (!(a.title || '').toLowerCase().includes(phrase.toLowerCase())) return a;
          marked++;
          return {
            ...a,
            read: true,
            readAt: env.now(),
            // Skipped articles get no download intention: a queued download
            // moves to 'none' and, per the 2026-12-21 cache-leak rule, strips
            // full content along with intentAt (same as onRetentionRefuse).
            ...(a.dlState === 'pending'
              ? { dlState: 'none', intentAt: null, contentHTML: '', imageUrls: [], contentStatus: a.summaryHTML ? 'summary' : 'none', fetchedAt: null }
              : {}),
          };
        })
      : state.articles;
    return {
      feeds: state.feeds.map((f) => (f.id === feedId ? { ...f, skipPhrase: phrase || null } : f)),
      articles,
      skipPhraseModal: null,
      toast: !phrase
        ? 'Skip phrase cleared'
        : isFirstSet && marked > 0
          ? `Skip phrase set — marked ${marked} article${marked === 1 ? '' : 's'} read`
          : 'Skip phrase set',
    };
  },

  onMarkArticleRead(state, env, articleId, read = true) {
    return {
      articles: state.articles.map((a) => (a.id === articleId ? { ...a, read, readAt: read ? env.now() : null } : a)),
    };
  },

  // Feature #4 (2026-12-21): remember the reading position of an article so
  // reopening it later (even after an app restart) resumes right there.
  // Dedupes sub-6px jitter so scroll listeners never write per pixel.
  onSaveArticleScroll(state, env, articleId, scrollTop) {
    const y = Math.max(0, Math.round(Number(scrollTop) || 0));
    const a = (state.articles || []).find((x) => x.id === articleId);
    if (!a || Math.abs((a.scrollPos || 0) - y) < 6) return {};
    return {
      articles: state.articles.map((x) => (x.id === articleId ? { ...x, scrollPos: y } : x)),
    };
  },

  onLongPressArticle(state, env, articleId) {
    return { actionMenu: { articleId } };
  },

  onCloseActionMenu(state, env) {
    return { actionMenu: null };
  },

  onMarkAllBelowRead(state, env, articleId) {
    const visible = visibleArticles(state);
    const idx = visible.findIndex((a) => a.id === articleId);
    if (idx === -1) return { actionMenu: null };
    const targets = new Set(visible.slice(idx).map((a) => a.id));
    return {
      actionMenu: null,
      articles: state.articles.map((a) => (targets.has(a.id) ? { ...a, read: true, readAt: env.now() } : a)),
    };
  },

  // 2026-12-09: "...this and all ABOVE" variants (user request) — same toggle
  // semantics as the below variants, targeting the pressed article and every
  // article above it (newer) in the visible list.
  onMarkAllAboveRead(state, env, articleId) {
    const visible = visibleArticles(state);
    const idx = visible.findIndex((a) => a.id === articleId);
    if (idx === -1) return { actionMenu: null };
    const targets = new Set(visible.slice(0, idx + 1).map((a) => a.id));
    return {
      actionMenu: null,
      articles: state.articles.map((a) => (targets.has(a.id) ? { ...a, read: true, readAt: env.now() } : a)),
    };
  },

  onMarkAllAboveUnread(state, env, articleId) {
    const visible = visibleArticles(state);
    const idx = visible.findIndex((a) => a.id === articleId);
    if (idx === -1) return { actionMenu: null };
    const targets = new Set(visible.slice(0, idx + 1).map((a) => a.id));
    return {
      actionMenu: null,
      articles: state.articles.map((a) => (targets.has(a.id) ? { ...a, read: false, readAt: null } : a)),
    };
  },

  // 2026-12-08: read status is a TOGGLE — long-press on a read article offers
  // "Mark (this and all below) as unread" instead of the read variants.
  onMarkAllBelowUnread(state, env, articleId) {
    const visible = visibleArticles(state);
    const idx = visible.findIndex((a) => a.id === articleId);
    if (idx === -1) return { actionMenu: null };
    const targets = new Set(visible.slice(idx).map((a) => a.id));
    return {
      actionMenu: null,
      articles: state.articles.map((a) => (targets.has(a.id) ? { ...a, read: false, readAt: null } : a)),
    };
  },

  // ----- Navigation -----
  onOpenArticle(state, env, articleId) {
    return { currentArticleId: articleId, actionMenu: null };
  },

  onBack(state, env) {
    if (state.settingsOpen) return { settingsOpen: false };
    if (state.currentArticleId) return { currentArticleId: null };
    return {};
  },

  // ----- Settings -----
  onOpenSettings(state, env) {
    return { settingsOpen: true };
  },

  onCloseSettings(state, env) {
    return { settingsOpen: false };
  },

  onSetProxyUrl(state, env, url) {
    return { proxyUrl: String(url || '').trim() };
  },

  onCheckForUpdates(state, env) {
    // The Store wires env.checkForUpdates to the SW update flow and reloads.
    env.checkForUpdates();
    return { settingsOpen: false };
  },

  // ----- Toast -----
  onToast(state, env, message) {
    return { toast: message };
  },

  onClearToast(state, env) {
    return { toast: null };
  },
};

export { sanitizeArticleHTML, extractArticleHTML };
