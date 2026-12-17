// USER JOURNEY TESTS — issue #3: auto-delete read articles more than a
// week old (readAt authoritative, publishedAt fallback for legacy records).
// Run: node src/test/test-prune.mjs
import { DOMParser } from 'linkedom';
import {
  makeInitialState, parseFeed,
  Handlers, READ_ARTICLE_TTL_MS,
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

const RSS = `<?xml version="1.0"?><rss version="2.0"><channel><title>Feed</title><link>https://f.example.com</link>
<item><title>Newest</title><link>https://f.example.com/3</link><pubDate>Tue, 24 Nov 2026 06:00:00 GMT</pubDate><description>three</description></item>
<item><title>Middle</title><link>https://f.example.com/2</link><pubDate>Mon, 23 Nov 2026 06:00:00 GMT</pubDate><description>two</description></item>
<item><title>Oldest</title><link>https://f.example.com/1</link><pubDate>Sun, 22 Nov 2026 06:00:00 GMT</pubDate><description>one</description></item>
</channel></rss>`;

const syncedState = () => {
  let state = makeInitialState();
  const env = makeEnv();
  state = apply(state, Handlers.onAddFeed(state, env, 'https://f.example.com/feed'));
  state = apply(state, Handlers.onFeedSynced(state, env, state.feeds[0].id,
    { ok: true, feed: parseFeed(RSS, 'https://f.example.com/feed', DOMParser) }));
  return state;
};

// ---------- readAt is stamped on read, cleared on unread ----------
{
  let state = syncedState();
  const env = makeEnv();
  const art = state.articles[0];

  state = apply(state, Handlers.onMarkArticleRead(state, env, art.id, true));
  check('mark read stamps readAt', state.articles[0].readAt === NOW, `readAt=${state.articles[0].readAt}`);

  state = apply(state, Handlers.onMarkArticleRead(state, env, art.id, false));
  check('mark unread clears readAt', state.articles[0].readAt === null);

  state = apply(state, Handlers.onMarkAllBelowRead(state, env, art.id));
  check('mark-all-below stamps readAt on every target',
    state.articles.every((a) => a.read && a.readAt === NOW));
}

// ---------- prune: read + older than a week ----------
{
  let state = syncedState();
  const env = makeEnv();
  const [newest, middle, oldest] = state.articles;

  // newest read just now (kept), middle read 8 days ago (pruned),
  // oldest read recently but published >1 week... published 7 days ago
  // exactly at the boundary — keep it to assert the boundary.
  state = apply(state, Handlers.onMarkArticleRead(state, env, newest.id, true));
  state = {
    ...state,
    articles: state.articles.map((a) =>
      a.id === middle.id ? { ...a, read: true, readAt: NOW - READ_ARTICLE_TTL_MS - 1000 } :
      a.id === oldest.id ? { ...a, read: true, readAt: NOW - READ_ARTICLE_TTL_MS } : a),
  };

  const pruned = Handlers.onPruneReadArticles(state, env);
  check('old read article pruned', pruned.articles.length === 2, `kept=${pruned.articles.length}`);
  check('pruned count reported', pruned.prunedReadCount === 1, `count=${pruned.prunedReadCount}`);
  check('boundary article kept (exactly a week is fine)',
    pruned.articles.some((a) => a.id === oldest.id));
  check('unread article kept', pruned.articles.some((a) => a.id === newest.id));

  // idempotent: nothing to prune the second time
  const again = Handlers.onPruneReadArticles(apply(state, pruned), env);
  check('prune is idempotent', !again.articles, JSON.stringify(Object.keys(again)));
}

// ---------- prune: legacy record without readAt falls back to publishedAt ----------
{
  let state = syncedState();
  const env = makeEnv();
  // simulate legacy data: read but no readAt, published 10 days ago
  state = {
    ...state,
    articles: state.articles.map((a, i) => i === 0
      ? { ...a, read: true, readAt: null, publishedAt: NOW - 10 * 24 * 3600 * 1000 }
      : a),
  };
  const pruned = Handlers.onPruneReadArticles(state, env);
  check('legacy read article pruned via publishedAt fallback', pruned.articles.length === 2);
}

// ---------- onSyncDone runs the prune and reports in the toast ----------
{
  let state = syncedState();
  const env = makeEnv();
  const art = state.articles[0];
  state = apply(state, Handlers.onMarkArticleRead(state, env, art.id, true));
  state = {
    ...state,
    articles: state.articles.map((a) =>
      a.id === art.id ? { ...a, readAt: NOW - 8 * 24 * 3600 * 1000 } : a),
  };
  const done = Handlers.onSyncDone(state, env, { errors: 0 });
  check('onSyncDone prunes old read articles', done.articles.length === 2, `kept=${done.articles.length}`);
  check('toast mentions removal', /removed 1 old read article/.test(done.toast), done.toast);

  const clean = Handlers.onSyncDone(apply(state, done), env, { errors: 0 });
  check('no removal -> plain toast', clean.toast === 'Sync finished — all feeds up to date', clean.toast);
}

// ---------- merge preserves readAt across re-syncs ----------
{
  let state = syncedState();
  const env = makeEnv();
  const art = state.articles[0];
  state = apply(state, Handlers.onMarkArticleRead(state, env, art.id, true));

  // re-sync same feed; the merged record must keep readAt
  state = apply(state, Handlers.onFeedSynced(state, env, state.feeds[0].id,
    { ok: true, feed: parseFeed(RSS, 'https://f.example.com/feed', DOMParser), mergeItems: [] }));
  const after = state.articles.find((a) => a.id === art.id);
  check('re-sync preserves readAt', after.readAt === NOW && after.read === true);
}

console.log(failures === 0 ? 'ALL CHECKS PASSED' : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
