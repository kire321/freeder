// USER JOURNEY TESTS — issue #4 (AntennaPod-style download states):
//   pending / in-progress / failed / offline / none
// plus the migration defaults that prevent mass downloads on OPML import.
// Run: node src/test/test-downloads.mjs
import { DOMParser } from 'linkedom';
import {
  makeInitialState, parseFeed, parseOPML,
  Handlers, normalizeLoadedState, READ_ARTICLE_TTL_MS, DOWNLOAD_TTL_MS,
} from '../controller/controller.js';

let failures = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
};

const NOW = Date.UTC(2026, 10, 29, 12, 0, 0);
const makeEnv = (overrides = {}) => ({
  now: () => NOW,
  isOnline: () => true,
  DOMParser,
  fetchFeedText: async () => { throw new Error('no fetch'); },
  fetchArticleText: async () => { throw new Error('no fetch'); },
  cacheImages: async () => ({ cached: [], failed: [] }),
  downloadFile: () => {},
  checkForUpdates: async () => {},
  ...overrides,
});
const apply = (state, updates) => ({ ...state, ...(updates || {}) });

const RSS = (items) => `<?xml version="1.0"?><rss version="2.0"><channel><title>Feed</title><link>https://f.example.com</link>${items}</channel></rss>`;
const itemAt = (title, pubDate, extra = '') =>
  `<item><title>${title}</title><link>https://f.example.com/${title}</link><pubDate>${pubDate}</pubDate><description>${title} summary</description>${extra}</item>`;
const item = (title, day, extra = '') => itemAt(title, `Mon, ${day} Nov 2026 08:00:00 GMT`, extra);

// ---------- migration: old state normalizes to 'none', not mass-download ----------
{
  const feeds = [{ id: 'u1', url: 'https://f.example.com/feed', title: 'F', status: 'ok' }];
  const articles = [
    { id: 'u1::a', feedId: 'u1', title: 'A', publishedAt: NOW - 1000 },
    { id: 'u1::b', feedId: 'u1', title: 'B', publishedAt: NOW - 2000, dlState: 'in-progress' },
    { id: 'u1::c', feedId: 'u1', title: 'C', publishedAt: NOW - 3000, dlState: 'offline' },
  ];
  const m = normalizeLoadedState(feeds, articles);
  check('legacy article defaults to none', m.articles[0].dlState === 'none', m.articles[0].dlState);
  check('interrupted download becomes pending', m.articles[1].dlState === 'pending', m.articles[1].dlState);
  check('known state survives migration', m.articles[2].dlState === 'offline');
  check('legacy feed counts as established', m.feeds[0].downloadedBaseline === true);

  // old state + junk dlState value
  const m2 = normalizeLoadedState([], [{ id: 'x', dlState: 'bogus' }]);
  check('junk dlState -> none', m2.articles[0].dlState === 'none');

  // importedAt migration: feeds stored by pre-v3.8 builds have none; lastSync
  // is the proxy for when the current feed set was built (import backlog
  // published before it must never get download intent).
  const m3 = normalizeLoadedState([{ id: 'u9', url: 'u', status: 'ok', lastSync: 12345 }], []);
  check('legacy feed backfills importedAt from lastSync', m3.feeds[0].importedAt === 12345, `${m3.feeds[0].importedAt}`);
  const m4 = normalizeLoadedState([{ id: 'u9', url: 'u', status: 'ok', lastSync: 12345, importedAt: 999 }], []);
  check('existing importedAt preserved', m4.feeds[0].importedAt === 999);
  const m5 = normalizeLoadedState([{ id: 'u9', url: 'u', status: 'pending' }], []);
  check('never-synced feed gets importedAt 0 (gate inactive)', m5.feeds[0].importedAt === 0);
}

// ---------- hand-added feed: first sync creates articles 'pending' ----------
{
  let state = makeInitialState();
  const env = makeEnv();
  state = apply(state, Handlers.onAddFeed(state, env, 'https://f.example.com/feed'));
  state = apply(state, Handlers.onFeedSynced(state, env, state.feeds[0].id,
    { ok: true, feed: parseFeed(RSS(item('One', 28) + item('Two', 27)), 'https://f.example.com/feed', DOMParser) }));
  check('hand-added feed: articles pending',
    state.articles.every((a) => a.dlState === 'pending'),
    state.articles.map((a) => a.dlState).join(','));
}

// ---------- OPML-imported feed: first sync 'none', later new items 'pending' ----------
{
  const OPML = `<?xml version="1.0"?><opml version="1.0"><body>
    <outline text="F" xmlUrl="https://f.example.com/feed" htmlUrl="https://f.example.com"/></body></opml>`;
  let state = makeInitialState();
  const env = makeEnv();
  state = apply(state, Handlers.onImportOPML(state, env, OPML));
  check('imported feed starts without baseline', state.feeds[0].downloadedBaseline === false);
  check('import stamps importedAt', state.feeds[0].importedAt === NOW, `${state.feeds[0].importedAt}`);
  const parsed = parseFeed(RSS(item('One', 28) + item('Two', 27)), 'https://f.example.com/feed', DOMParser);
  state = apply(state, Handlers.onFeedSynced(state, env, state.feeds[0].id, { ok: true, feed: parsed }));
  check('baseline sync ingests none (no mass download)',
    state.articles.length === 2 && state.articles.every((a) => a.dlState === 'none'),
    state.articles.map((a) => `${a.title}:${a.dlState}`).join(','));
  // The baseline flip happens in onSyncDone (after the run's merges), not in
  // onFeedSynced — the sync engine's phase 2 would otherwise read baseline=true
  // and mass-download an import's first sync.
  check('baseline sync does NOT mark feed established yet', state.feeds[0].downloadedBaseline === false);
  state = apply(state, Handlers.onSyncDone(state, env, { errors: 0 }));
  check('onSyncDone marks feed established', state.feeds[0].downloadedBaseline === true);
  // Later sync brings: 'Three' published AFTER the import (a genuinely new
  // post), and 'Backlog' published BEFORE the import that the per-sync cap
  // held back until now (the wiped-state re-import scenario — pre-v3.8 these
  // post-flip batches mass-downloaded: 100 => 200 => 300 articles).
  const parsed2 = parseFeed(RSS(
    item('One', 28) + item('Two', 27)
    + itemAt('Backlog', 'Thu, 26 Nov 2026 08:00:00 GMT')
    + itemAt('Three', 'Mon, 29 Nov 2026 15:00:00 GMT'),
  ), 'https://f.example.com/feed', DOMParser);
  state = apply(state, Handlers.onImportOPML(state, env, OPML)); // re-import adds nothing
  state = apply(state, Handlers.onFeedSynced(state, env, state.feeds[0].id, { ok: true, feed: parsed2 }));
  check('established feed: item published AFTER import goes pending',
    state.articles.find((a) => a.title === 'Three')?.dlState === 'pending',
    state.articles.map((a) => `${a.title}:${a.dlState}`).join(','));
  check('pre-import backlog stays none even after the flip',
    state.articles.find((a) => a.title === 'Backlog')?.dlState === 'none',
    state.articles.map((a) => `${a.title}:${a.dlState}`).join(','));
  check('baseline articles stay none', state.articles.find((a) => a.title === 'One')?.dlState === 'none');
}

// ---------- feed-provided full content is offline immediately ----------
{
  let state = makeInitialState();
  const env = makeEnv();
  state = apply(state, Handlers.onAddFeed(state, env, 'https://f.example.com/feed'));
  const withContent = RSS(item('Full', 28, '<content:encoded xmlns:content="http://purl.org/rss/1.0/modules/content/"><![CDATA[<p>body</p>]]></content:encoded>'));
  state = apply(state, Handlers.onFeedSynced(state, env, state.feeds[0].id,
    { ok: true, feed: parseFeed(withContent, 'https://f.example.com/feed', DOMParser) }));
  check('feed-full article is offline, not pending', state.articles[0].dlState === 'offline', state.articles[0].dlState);
}

// ---------- OPML-imported feed: feed-full articles must NOT mass-download ----------
// User report 2026-12-01: wiped state + OPML re-import downloaded 100 articles
// (~700 images) because the feed-full branch ignored downloadedBaseline.
{
  const OPML = `<?xml version="1.0"?><opml version="1.0"><body>
    <outline text="F" xmlUrl="https://f.example.com/feed" htmlUrl="https://f.example.com"/></body></opml>`;
  // NB: no self-closing '/>' inside the CDATA — linkedom's XML parser drops
  // the second item when it sees one there.
  const enc = '<content:encoded xmlns:content="http://purl.org/rss/1.0/modules/content/"><![CDATA[<p>body</p><img src="https://f.example.com/i.png">]]></content:encoded>';
  const withContent = (t, d) => item(t, d, enc);
  const withContentAt = (t, pubDate) => itemAt(t, pubDate, enc);
  let state = makeInitialState();
  const env = makeEnv();
  state = apply(state, Handlers.onImportOPML(state, env, OPML));
  // first sync (pre-baseline) with feed-provided full content
  state = apply(state, Handlers.onFeedSynced(state, env, state.feeds[0].id,
    { ok: true, feed: parseFeed(RSS(withContent('One', 28) + withContent('Two', 27)), 'https://f.example.com/feed', DOMParser) }));
  check('import baseline sync: feed-full articles are none, not offline',
    state.articles.length === 2 && state.articles.every((a) => a.dlState === 'none'),
    state.articles.map((a) => `${a.title}:${a.dlState}`).join(','));
  check('import baseline sync: feed full text NOT kept on none articles (2026-12-21 cache-leak rule)',
    state.articles.every((a) => a.contentStatus === 'summary' && a.contentHTML === '' && a.summaryHTML.length > 0));
  check('import baseline sync: fetchedAt stays null (not downloaded by us)',
    state.articles.every((a) => a.fetchedAt === null));
  state = apply(state, Handlers.onSyncDone(state, env, { errors: 0 }));
  // later sync: 'Three' published AFTER the import; 'Backlog' published
  // BEFORE it but held back by the per-sync cap until now
  const parsed2 = parseFeed(RSS(
    withContent('One', 28) + withContent('Two', 27)
    + withContentAt('Backlog', 'Thu, 26 Nov 2026 08:00:00 GMT')
    + withContentAt('Three', 'Mon, 29 Nov 2026 15:00:00 GMT'),
  ), 'https://f.example.com/feed', DOMParser);
  state = apply(state, Handlers.onFeedSynced(state, env, state.feeds[0].id, { ok: true, feed: parsed2 }));
  check('established feed: feed-full item published AFTER import goes offline',
    state.articles.find((a) => a.title === 'Three')?.dlState === 'offline',
    state.articles.map((a) => `${a.title}:${a.dlState}`).join(','));
  check('pre-import feed-full backlog stays none even after the flip',
    state.articles.find((a) => a.title === 'Backlog')?.dlState === 'none',
    state.articles.map((a) => `${a.title}:${a.dlState}`).join(','));
  check('import-era articles stay none after baseline flip',
    state.articles.filter((a) => a.title === 'One' || a.title === 'Two').every((a) => a.dlState === 'none'));
}

// ---------- 'none' articles never re-land feed content on re-sync ----------
// User report 2026-12-01: removed download intention (this + all below), then
// a sync re-landed feed-provided content:encoded on every stripped article —
// it looked exactly like a re-download.
{
  let state = makeInitialState();
  const env = makeEnv();
  state = apply(state, Handlers.onAddFeed(state, env, 'https://f.example.com/feed'));
  const enc = '<content:encoded xmlns:content="http://purl.org/rss/1.0/modules/content/"><![CDATA[<p>body</p>]]></content:encoded>';
  const parsed = parseFeed(RSS(item('One', 28, enc)), 'https://f.example.com/feed', DOMParser);
  state = apply(state, Handlers.onFeedSynced(state, env, state.feeds[0].id, { ok: true, feed: parsed }));
  const id = state.articles[0].id;
  check('setup: feed-full article offline', state.articles[0].dlState === 'offline');
  state = apply(state, Handlers.onSetDownloadIntent(state, env, id, false, false));
  check('setup: remove intent strips content',
    state.articles[0].dlState === 'none' && state.articles[0].contentHTML === ''
      && state.articles[0].contentStatus === 'summary' && state.articles[0].fetchedAt === null);
  state = apply(state, Handlers.onFeedSynced(state, env, state.feeds[0].id, { ok: true, feed: parsed }));
  const a = state.articles[0];
  check('re-sync does NOT re-land feed content on a none article',
    a.dlState === 'none' && a.contentHTML === '' && a.contentStatus === 'summary',
    `dl=${a.dlState} status=${a.contentStatus} html="${a.contentHTML.slice(0, 25)}"`);
  check('summary still refreshes from the feed', a.summaryHTML.includes('One summary'));
  // explicit re-download still works
  state = apply(state, Handlers.onSetDownloadIntent(state, env, id, true, false));
  state = apply(state, Handlers.onDownloadStart(state, env, id));
  state = apply(state, Handlers.onArticleContent(state, env, id, { html: '<p>fetched body</p>', status: 'full' }));
  state = apply(state, Handlers.onFeedSynced(state, env, state.feeds[0].id, { ok: true, feed: parsed }));
  check('explicit re-download survives the next re-sync',
    state.articles[0].dlState === 'offline' && state.articles[0].contentHTML.length > 0,
    `${state.articles[0].dlState} html="${state.articles[0].contentHTML.slice(0, 25)}"`);
}

// ---------- intent: add (single + below), remove (single + below) ----------
{
  let state = makeInitialState();
  const env = makeEnv();
  state = apply(state, Handlers.onAddFeed(state, env, 'https://f.example.com/feed'));
  state = apply(state, Handlers.onFeedSynced(state, env, state.feeds[0].id,
    { ok: true, feed: parseFeed(RSS(item('One', 28) + item('Two', 27) + item('Three', 26)), 'https://f.example.com/feed', DOMParser) }));
  // all pending; simulate one failed and one offline
  const [one, two, three] = state.articles;
  state = apply(state, Handlers.onDownloadStart(state, env, two.id));
  state = apply(state, Handlers.onArticleContent(state, env, two.id, { status: 'failed' }));
  state = apply(state, Handlers.onDownloadStart(state, env, three.id));
  state = apply(state, Handlers.onArticleContent(state, env, three.id, { html: '<p>full body</p>', imageUrls: ['https://f.example.com/i.png'], status: 'full' }));
  check('setup states', one.dlState === undefined || one.dlState === 'pending',
    state.articles.map((a) => `${a.title}:${a.dlState}`).join(','));

  // remove intent: single, from offline -> content deleted
  state = apply(state, Handlers.onSetDownloadIntent(state, env, three.id, false, false));
  const t3 = state.articles.find((a) => a.id === three.id);
  check('remove intent: offline -> none', t3.dlState === 'none');
  check('remove intent deletes downloaded content',
    t3.contentHTML === '' && t3.imageUrls.length === 0 && t3.contentStatus === 'summary');
  check('action menu closed', state.actionMenu === null);

  // add intent: single, on failed -> pending
  state = apply(state, Handlers.onSetDownloadIntent(state, env, two.id, true, false));
  check('add intent: failed -> pending', state.articles.find((a) => a.id === two.id).dlState === 'pending');

  // add intent ignores offline articles
  state = apply(state, Handlers.onSetDownloadIntent(state, env, one.id, true, true));
  const t1 = state.articles.find((a) => a.id === one.id);
  check('add intent ignores pending article', t1.dlState === 'pending');

  // remove intent all-below: from the top card down -> everything none
  state = apply(state, Handlers.onSetDownloadIntent(state, env, one.id, false, true));
  check('remove all-below empties the queue',
    state.articles.every((a) => a.dlState === 'none'),
    state.articles.map((a) => `${a.title}:${a.dlState}`).join(','));

  // add intent all-below from the second card -> second+third pending, first stays none
  state = apply(state, Handlers.onSetDownloadIntent(state, env, two.id, true, true));
  check('add all-below from middle card',
    state.articles.find((a) => a.id === one.id).dlState === 'none'
      && state.articles.find((a) => a.id === two.id).dlState === 'pending'
      && state.articles.find((a) => a.id === three.id).dlState === 'pending');
}

// ---------- weekly prune strips old downloads (issue #4) ----------
{
  let state = makeInitialState();
  const env = makeEnv();
  state = apply(state, Handlers.onAddFeed(state, env, 'https://f.example.com/feed'));
  state = apply(state, Handlers.onFeedSynced(state, env, state.feeds[0].id,
    { ok: true, feed: parseFeed(RSS(item('Fresh', 28) + item('Old', 5)), 'https://f.example.com/feed', DOMParser) }));
  const [fresh, old] = state.articles;
  state = apply(state, Handlers.onDownloadStart(state, env, fresh.id));
  state = apply(state, Handlers.onArticleContent(state, env, fresh.id, { html: '<p>fresh</p>', status: 'full' }));
  state = apply(state, Handlers.onDownloadStart(state, env, old.id));
  state = apply(state, Handlers.onArticleContent(state, env, old.id, { html: '<p>old</p>', status: 'full' }));

  const pruned = Handlers.onPruneReadArticles(state, env);
  const pOld = pruned.articles.find((a) => a.id === old.id);
  const pFresh = pruned.articles.find((a) => a.id === fresh.id);
  check('week-old download stripped to none', pOld.dlState === 'none', pOld.dlState);
  check('stripped content deleted', pOld.contentHTML === '' && pOld.contentStatus === 'summary');
  check('stripped count reported', pruned.strippedDownloadCount === 1, `${pruned.strippedDownloadCount}`);
  check('recent download kept offline', pFresh.dlState === 'offline');
  check('both articles kept (only download removed)', pruned.articles.length === 2);
}

// ---------- failed is sticky across re-syncs ----------
{
  let state = makeInitialState();
  const env = makeEnv();
  state = apply(state, Handlers.onAddFeed(state, env, 'https://f.example.com/feed'));
  const parsed = parseFeed(RSS(item('One', 28)), 'https://f.example.com/feed', DOMParser);
  state = apply(state, Handlers.onFeedSynced(state, env, state.feeds[0].id, { ok: true, feed: parsed }));
  const id = state.articles[0].id;
  state = apply(state, Handlers.onDownloadStart(state, env, id));
  state = apply(state, Handlers.onArticleContent(state, env, id, { status: 'failed' }));
  check('download failed', state.articles[0].dlState === 'failed');
  // re-sync same payload: dlState must NOT reset to pending
  state = apply(state, Handlers.onFeedSynced(state, env, state.feeds[0].id, { ok: true, feed: parsed }));
  check('failed survives re-sync', state.articles[0].dlState === 'failed', state.articles[0].dlState);
}

// ---------- onArticleContent never flips dlState outside a download attempt ----------
{
  let state = makeInitialState();
  const env = makeEnv();
  state = apply(state, Handlers.onAddFeed(state, env, 'https://f.example.com/feed'));
  state = apply(state, Handlers.onFeedSynced(state, env, state.feeds[0].id,
    { ok: true, feed: parseFeed(RSS(item('One', 28)), 'https://f.example.com/feed', DOMParser) }));
  // 'none' article (import-style): prefetch test-rewrite path calls onArticleContent
  state = {
    ...state,
    feeds: state.feeds.map((f) => ({ ...f, downloadedBaseline: false })),
    articles: state.articles.map((a) => ({ ...a, dlState: 'none' })),
  };
  state = apply(state, Handlers.onArticleContent(state, env, state.articles[0].id,
    { html: '<p>rewritten</p><img src="/img-proxy/?url=x"/>', imageUrls: ['/img-proxy/?url=x'], status: 'full' }));
  check('prefetch rewrite leaves none alone', state.articles[0].dlState === 'none', state.articles[0].dlState);
}

// ---------- new articles that are NOT downloaded by default arrive READ ----------
// User decision 2026-12-05: a 'none' (not-downloaded) article is catalogue,
// not unread mail — only downloaded articles (offline/pending) start unread.
{
  // OPML import: baseline sync lands everything 'none' -> all read
  const OPML = `<?xml version="1.0"?><opml version="1.0"><body>
    <outline text="F" xmlUrl="https://f.example.com/feed" htmlUrl="https://f.example.com"/></body></opml>`;
  let state = makeInitialState();
  const env = makeEnv();
  state = apply(state, Handlers.onImportOPML(state, env, OPML));
  state = apply(state, Handlers.onFeedSynced(state, env, state.feeds[0].id,
    { ok: true, feed: parseFeed(RSS(item('One', 28) + item('Two', 27)), 'https://f.example.com/feed', DOMParser) }));
  check('import baseline: none articles arrive read',
    state.articles.every((a) => a.dlState === 'none' && a.read === true),
    state.articles.map((a) => `${a.title}:${a.dlState}:${a.read}`).join(','));
  check('import baseline: readAt stamped at ingest',
    state.articles.every((a) => a.readAt === NOW), state.articles.map((a) => `${a.readAt}`).join(','));
  check('import baseline: unread badge is zero', state.articles.filter((a) => !a.read).length === 0);
  state = apply(state, Handlers.onSyncDone(state, env, { errors: 0 }));
  const parsed2 = parseFeed(RSS(
    item('One', 28) + item('Two', 27) + itemAt('Backlog', 'Thu, 26 Nov 2026 08:00:00 GMT')
    + itemAt('Three', 'Mon, 29 Nov 2026 15:00:00 GMT'),
  ), 'https://f.example.com/feed', DOMParser);
  state = apply(state, Handlers.onFeedSynced(state, env, state.feeds[0].id, { ok: true, feed: parsed2 }));
  const three = state.articles.find((a) => a.title === 'Three');
  const backlog = state.articles.find((a) => a.title === 'Backlog');
  check('established feed: downloaded new item (pending) stays unread',
    three.dlState === 'pending' && three.read === false, `${three.dlState}:${three.read}`);
  check('pre-import backlog (none) arrives read',
    backlog.dlState === 'none' && backlog.read === true && backlog.readAt === NOW,
    `${backlog.dlState}:${backlog.read}:${backlog.readAt}`);
  // User marks a backlog article unread; the next re-sync must NOT re-read it.
  state = apply(state, Handlers.onMarkArticleRead(state, env, backlog.id, false));
  state = apply(state, Handlers.onFeedSynced(state, env, state.feeds[0].id, { ok: true, feed: parsed2 }));
  check('user-unread survives re-sync', state.articles.find((a) => a.id === backlog.id).read === false);
  // ...and marking it read again is respected too.
  state = apply(state, Handlers.onMarkArticleRead(state, env, backlog.id, true));
  state = apply(state, Handlers.onFeedSynced(state, env, state.feeds[0].id, { ok: true, feed: parsed2 }));
  check('user-read survives re-sync', state.articles.find((a) => a.id === backlog.id).read === true);
}

// Hand-added feed: first sync downloads everything ('pending') -> stays unread
{
  let state = makeInitialState();
  const env = makeEnv();
  state = apply(state, Handlers.onAddFeed(state, env, 'https://f.example.com/feed'));
  state = apply(state, Handlers.onFeedSynced(state, env, state.feeds[0].id,
    { ok: true, feed: parseFeed(RSS(item('One', 28) + item('Two', 27)), 'https://f.example.com/feed', DOMParser) }));
  check('hand-added feed: downloaded articles start unread',
    state.articles.every((a) => a.dlState === 'pending' && a.read === false && a.readAt === null),
    state.articles.map((a) => `${a.title}:${a.dlState}:${a.read}`).join(','));
}

// Established-feed article past the 7-day download-retention window -> 'none'
// at creation -> also read
{
  let state = makeInitialState();
  const env = makeEnv();
  state = apply(state, Handlers.onAddFeed(state, env, 'https://f.example.com/feed'));
  state = apply(state, Handlers.onSyncDone(state, env, { errors: 0 })); // baseline flip
  const parsed = parseFeed(RSS(
    item('Fresh', 28) + itemAt('Ancient', 'Mon, 05 Oct 2026 08:00:00 GMT'),
  ), 'https://f.example.com/feed', DOMParser);
  state = apply(state, Handlers.onFeedSynced(state, env, state.feeds[0].id, { ok: true, feed: parsed }));
  const ancient = state.articles.find((a) => a.title === 'Ancient');
  const fresh = state.articles.find((a) => a.title === 'Fresh');
  check('retention-window reject: none + read', ancient.dlState === 'none' && ancient.read === true);
  check('in-window download: pending + unread', fresh.dlState === 'pending' && fresh.read === false);
}

// ---------- content:encoded past the 7-day window ALSO lands 'none' + read ----------
// Regression (2026-12-30): the age gate previously covered only the non-contentHTML
// branch, so week-old Substack/WordPress items with content:encoded landed 'offline'
// + unread, then got stripped to 'none' ("Summary only") by the post-merge prune.
{
  let state = makeInitialState();
  const env = makeEnv();
  state = apply(state, Handlers.onAddFeed(state, env, 'https://f.example.com/feed'));
  state = apply(state, Handlers.onSyncDone(state, env, { errors: 0 })); // baseline flip
  const enc = (body) => `<content:encoded><![CDATA[<p>${body}</p>]]></content:encoded>`;
  const parsed = parseFeed(RSS(
    itemAt('EncFresh', 'Mon, 28 Nov 2026 08:00:00 GMT', enc('fresh full body')) +
    itemAt('EncOld', 'Sun, 20 Nov 2026 08:00:00 GMT', enc('eight-day-old full body')) +
    itemAt('EncAncient', 'Mon, 05 Oct 2026 08:00:00 GMT', enc('months-old full body'))
  ), 'https://f.example.com/feed', DOMParser);
  state = apply(state, Handlers.onFeedSynced(state, env, state.feeds[0].id, { ok: true, feed: parsed }));
  const byTitle = Object.fromEntries(state.articles.map((a) => [a.title, a]));
  check('content:encoded in-window item lands offline + unread',
    byTitle.EncFresh.dlState === 'offline' && byTitle.EncFresh.read === false);
  check('content:encoded 8-day-old item lands none + read + summary',
    byTitle.EncOld.dlState === 'none' && byTitle.EncOld.read === true && byTitle.EncOld.contentStatus === 'summary' && byTitle.EncOld.contentHTML === '',
    JSON.stringify({ dl: byTitle.EncOld.dlState, read: byTitle.EncOld.read }));
  check('content:encoded months-old item lands none + read',
    byTitle.EncAncient.dlState === 'none' && byTitle.EncAncient.read === true);
}

// ---------- explicit download intent (intentAt) ----------
{
  let state = makeInitialState();
  const env = makeEnv();
  state = apply(state, Handlers.onAddFeed(state, env, 'https://f.example.com/feed'));
  state = apply(state, Handlers.onFeedSynced(state, env, state.feeds[0].id,
    { ok: true, feed: parseFeed(RSS(item('Old', 28)), 'https://f.example.com/feed', DOMParser) }));
  const id = state.articles[0].id;
  // intent only applies to failed/none — pull the auto-pending article
  // out of the queue first, as a real user flow would.
  state = apply(state, Handlers.onSetDownloadIntent(state, env, id, false, false));
  state = apply(state, Handlers.onSetDownloadIntent(state, env, id, true, false));
  check('explicit intent stamps intentAt', state.articles[0].intentAt === NOW, `${state.articles[0].intentAt}`);
  state = apply(state, Handlers.onSetDownloadIntent(state, env, id, false, false));
  check('remove intent clears intentAt', state.articles[0].intentAt === null && state.articles[0].dlState === 'none');
}

// ---------- retention refusal is non-destructive (sync.ts gate path) ----------
{
  // A pending backlog article past the window that holds FEED-PROVIDED
  // content: refusal must move it to 'none' WITHOUT stripping the content
  // (the old path ran the Remove-download transition and erased it).
  const art = {
    id: 'u1::old', feedId: 'u1', title: 'Old', link: 'https://f.example.com/old',
    publishedAt: NOW - DOWNLOAD_TTL_MS - 86400000,
    dlState: 'pending', contentHTML: '<p>feed body</p>', contentStatus: 'full',
    summaryHTML: '<p>feed body</p>', imageUrls: [], fetchedAt: null,
  };
  const state = { ...makeInitialState(), articles: [art] };
  const env = makeEnv();
  const out = apply(state, Handlers.onRetentionRefuse(state, env, art.id));
  const a = out.articles[0];
  check('retention refuse: pending -> none', a.dlState === 'none', a.dlState);
  check('retention refuse strips full content (2026-12-21 cache-leak rule)', a.contentHTML === '' && a.contentStatus === 'summary');
  check('retention refuse leaves no intentAt', a.intentAt === undefined || a.intentAt === null);
  // Only pending articles are affected — offline/failed/none untouched.
  const off = { ...art, id: 'u1::off', dlState: 'offline' };
  const out2 = apply({ ...state, articles: [off] }, Handlers.onRetentionRefuse({ ...state, articles: [off] }, env, 'u1::off'));
  check('retention refuse ignores non-pending article', out2.articles[0].dlState === 'offline');
}

// ---------- prune: explicit downloads age from fetchedAt ----------
{
  const mk = (id, extra) => ({
    id, feedId: 'u1', title: id, publishedAt: NOW - DOWNLOAD_TTL_MS * 4,
    dlState: 'offline', contentHTML: '<p>x</p>', contentStatus: 'full',
    summaryHTML: '<p>x</p>', imageUrls: [], ...extra,
  });
  const state = {
    ...makeInitialState(),
    articles: [
      // implicit backlog download, ancient publication -> stripped (old rule)
      mk('implicit'),
      // explicit download fetched recently -> kept even though ancient
      mk('explicit-new', { intentAt: NOW - 86400000, fetchedAt: NOW - 86400000 }),
      // explicit download fetched long ago -> stripped, intentAt cleared
      mk('explicit-old', { intentAt: NOW - DOWNLOAD_TTL_MS * 2, fetchedAt: NOW - DOWNLOAD_TTL_MS * 2 }),
    ],
  };
  const env = makeEnv();
  const out = apply(state, Handlers.onPruneReadArticles(state, env));
  const byId = Object.fromEntries(out.articles.map((a) => [a.id, a]));
  check('implicit ancient download stripped', byId.implicit.dlState === 'none');
  check('explicit recent download kept', byId['explicit-new'].dlState === 'offline');
  check('explicit ancient download stripped', byId['explicit-old'].dlState === 'none');
  check('strip clears intentAt', byId['explicit-old'].intentAt === null);
  check('strip count reported', out.strippedDownloadCount === 2, `${out.strippedDownloadCount}`);
}

// ---------- download intent scoping: "this and all above" (2026-12-09) ----------
{
  let state = makeInitialState();
  const env = makeEnv();
  state = apply(state, Handlers.onAddFeed(state, env, 'https://f.example.com/feed'));
  state = apply(state, Handlers.onFeedSynced(state, env, state.feeds[0].id,
    { ok: true, feed: parseFeed(RSS(item('One', 28) + item('Two', 27) + item('Three', 26)), 'https://f.example.com/feed', DOMParser) }));
  const [one, two, three] = state.articles;
  check('setup: hand-added feed ingests all pending',
    state.articles.every((a) => a.dlState === 'pending'));

  // remove all-above from the middle card: pressed + newer lose intent, older keeps it
  state = apply(state, Handlers.onSetDownloadIntent(state, env, two.id, false, 'above'));
  check('remove all-above empties pressed+newer only',
    state.articles.find((a) => a.id === one.id).dlState === 'none'
      && state.articles.find((a) => a.id === two.id).dlState === 'none'
      && state.articles.find((a) => a.id === three.id).dlState === 'pending');

  // legacy boolean 5th arg still maps to all-below (backward compat)
  state = apply(state, Handlers.onSetDownloadIntent(state, env, three.id, false, true));
  check('legacy boolean allBelow still works', state.articles.every((a) => a.dlState === 'none'));

  // add all-above from the OLDEST card: everything re-queues
  state = apply(state, Handlers.onSetDownloadIntent(state, env, three.id, true, 'above'));
  check('add all-above from the oldest card re-queues everything',
    state.articles.every((a) => a.dlState === 'pending'));
}

// 2026-12-11 — network-down backfill restore: a dead-network run (lying
// navigator.onLine) flipped the whole pending queue to sticky 'failed';
// onNetworkDownDownloads sends exactly those articles back to 'pending'.
{
  const env = makeEnv();
  let state = makeInitialState();
  const mkArt = (id, dlState) => ({
    id, feedId: 'feed', title: id, link: `https://x.example.com/${id}`,
    publishedAt: NOW - 1000, dlState, contentHTML: '', contentStatus: 'none',
    read: false, readAt: null, fetchedAt: null, intentAt: null,
  });
  state = apply(state, {
    feeds: [{ id: 'feed', url: 'https://x.example.com/feed', title: 'x', htmlUrl: '', status: 'ok', error: null, lastSync: null, latestItemDate: null, downloadedBaseline: true }],
    articles: [mkArt('a', 'failed'), mkArt('b', 'in-progress'), mkArt('c', 'offline'), mkArt('d', 'none')],
  });
  state = apply(state, Handlers.onNetworkDownDownloads(state, env, ['a', 'b']));
  check('failed download restored to pending', state.articles.find((a) => a.id === 'a').dlState === 'pending');
  check('in-progress download restored to pending', state.articles.find((a) => a.id === 'b').dlState === 'pending');
  check('offline article untouched by the restore', state.articles.find((a) => a.id === 'c').dlState === 'offline');
  check('none article untouched by the restore', state.articles.find((a) => a.id === 'd').dlState === 'none');
  check('empty id list is a no-op', JSON.stringify(Handlers.onNetworkDownDownloads(state, env, [])) === '{}');
}

console.log(failures === 0 ? 'ALL CHECKS PASSED' : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
