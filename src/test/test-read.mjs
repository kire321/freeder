// USER JOURNEY TESTS — read/unread behavior, article list props, gestures, settings
// Run: node src/test/test-read.mjs
import { DOMParser } from 'linkedom';
import {
  makeInitialState, parseFeed,
  Handlers, getProps,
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

// ---------- Read is explicit only ----------
{
  let state = syncedState();
  const env = makeEnv();
  const newest = state.articles.find((a) => a.title === 'Newest');

  state = apply(state, Handlers.onOpenArticle(state, env, newest.id));
  check('opening an article shows it in props', getProps(state, env).currentArticle?.id === newest.id);
  check('OPENING DOES NOT mark read (explicit only)', state.articles.find((a) => a.id === newest.id).read === false);

  state = apply(state, Handlers.onMarkArticleRead(state, env, newest.id));
  check('explicit mark-read sets read', state.articles.find((a) => a.id === newest.id).read === true);

  state = apply(state, Handlers.onMarkArticleRead(state, env, newest.id, false));
  check('mark-read can be toggled back to unread', state.articles.find((a) => a.id === newest.id).read === false);
}

// ---------- List ordering & show-read toggle ----------
{
  let state = syncedState();
  const env = makeEnv();
  const newest = state.articles.find((a) => a.title === 'Newest');
  const oldest = state.articles.find((a) => a.title === 'Oldest');

  let props = getProps(state, env);
  check('article list sorted newest first', props.articles[0].title === 'Newest' && props.articles[2].title === 'Oldest');
  check('all articles listed while showRead is on', props.articles.length === 3);

  state = apply(state, Handlers.onMarkArticleRead(state, env, newest.id));
  state = apply(state, Handlers.onToggleShowRead(state, env));
  props = getProps(state, env);
  check('show-read off hides read articles', props.articles.length === 2 &&
    !props.articles.some((a) => a.title === 'Newest'));
  check('showRead flag exposed to view', props.showRead === false);

  state = apply(state, Handlers.onToggleShowRead(state, env));
  props = getProps(state, env);
  check('toggle back on shows everything again', props.articles.length === 3);

  // Read state is per-article and independent
  state = apply(state, Handlers.onMarkArticleRead(state, env, oldest.id));
  props = getProps({ ...state, showRead: false }, env);
  check('only the two read articles are hidden', props.articles.length === 1 && props.articles[0].title === 'Middle');
}

// ---------- Mark all below ----------
{
  let state = syncedState();
  const env = makeEnv();
  const middle = state.articles.find((a) => a.title === 'Middle');

  // Long-press menu opens, then "mark all below"
  state = apply(state, Handlers.onLongPressArticle(state, env, middle.id));
  check('long-press opens the action menu for that article', propsHasMenu(state, middle.id));
  state = apply(state, Handlers.onMarkAllBelowRead(state, env, middle.id));
  const props = getProps(state, env);
  const isRead = (t) => props.articles.find((a) => a.title === t)?.read;
  check('mark-all-below marks the pressed article and everything older',
    isRead('Middle') === true && isRead('Oldest') === true && isRead('Newest') === false);
  check('action menu closes after marking', !getProps(state, env).actionMenu);

  // With show-read off, "below" is computed on the VISIBLE list
  let state2 = syncedState();
  state2 = apply(state2, Handlers.onMarkArticleRead(state2, env, state2.articles.find((a) => a.title === 'Oldest').id));
  state2 = apply(state2, Handlers.onToggleShowRead(state2, env));
  state2 = apply(state2, Handlers.onMarkAllBelowRead(state2, env, state2.articles.find((a) => a.title === 'Middle').id));
  const p2 = getProps(state2, env);
  check('mark-all-below respects the filtered visible list (hidden read items not re-marked)',
    p2.articles.length === 1);

  // 2026-12-08: read status is a toggle — the unread counterparts.
  let state3 = syncedState();
  state3 = apply(state3, Handlers.onMarkArticleRead(state3, env, state3.articles.find((a) => a.title === 'Oldest').id));
  state3 = apply(state3, Handlers.onMarkArticleRead(state3, env, state3.articles.find((a) => a.title === 'Middle').id));
  state3 = apply(state3, Handlers.onMarkAllBelowUnread(state3, env, state3.articles.find((a) => a.title === 'Middle').id));
  const p3 = getProps(state3, env);
  const readOf = (t) => p3.articles.find((a) => a.title === t)?.read;
  check('mark-all-below-unread unmarks the pressed article and everything older',
    readOf('Middle') === false && readOf('Oldest') === false && readOf('Newest') === false);
  // NB: getProps articles are view-props (no readAt) — read readAt off state.
  const readAtOfRaw = (t) => state3.articles.find((a) => a.title === t)?.readAt;
  check('unmarking clears readAt', readAtOfRaw('Middle') === null && readAtOfRaw('Oldest') === null);
  check('action menu closes after unmarking', !getProps(state3, env).actionMenu);
  // Single-article toggle via onMarkArticleRead(..., false)
  let state4 = syncedState();
  state4 = apply(state4, Handlers.onMarkArticleRead(state4, env, state4.articles.find((a) => a.title === 'Newest').id));
  state4 = apply(state4, Handlers.onMarkArticleRead(state4, env, state4.articles.find((a) => a.title === 'Newest').id, false));
  const newest4 = state4.articles.find((a) => a.title === 'Newest');
  check('single mark-unread clears read + readAt', newest4.read === false && newest4.readAt === null);
}

function propsHasMenu(state, articleId) {
  const p = getProps(state, makeEnv());
  return p.actionMenu && p.actionMenu.articleId === articleId;
}

// ---------- Delete feed from the long-press action menu ----------
{
  let state = syncedState();
  const env = makeEnv();
  const middle = state.articles.find((a) => a.title === 'Middle');
  state = apply(state, Handlers.onLongPressArticle(state, env, middle.id));
  state = apply(state, Handlers.onDeleteFeedFromMenu(state, env, middle.id));
  const props = getProps(state, env);
  check('delete-feed-from-menu removes the feed', props.feeds.length === 0);
  check('delete-feed-from-menu removes all its articles', props.articles.length === 0);
  check('delete-feed-from-menu closes the menu', !props.actionMenu);
  check('delete-feed-from-menu clears any open article', props.currentArticle == null);
  check('delete-feed-from-menu toasts the feed title', (state.toast || '').includes('Deleted feed'));

  // Unknown article: menu still closes, nothing else happens
  let state2 = syncedState();
  state2 = apply(state2, Handlers.onDeleteFeedFromMenu(state2, env, 'no-such-id'));
  check('delete-feed-from-menu with unknown article just closes the menu',
    getProps(state2, env).feeds.length === 1 && !getProps(state2, env).actionMenu);
}

// ---------- Navigation / back ----------
{
  let state = syncedState();
  const env = makeEnv();
  const newest = state.articles.find((a) => a.title === 'Newest');
  state = apply(state, Handlers.onOpenArticle(state, env, newest.id));
  check('system back returns to the article list',
    getProps(apply(state, Handlers.onBack(state, env)), env).currentArticle === null);
  // Back on the list is a no-op (stays on list)
  const s1 = apply(state, Handlers.onBack(state, env));
  const backAgain = apply(s1, Handlers.onBack(s1, env));
  check('back on the list does not leave the app', getProps(backAgain, env).currentArticle === null);
}

// ---------- Settings drawer ----------
{
  let state = makeInitialState();
  const env = makeEnv();
  state = apply(state, Handlers.onOpenSettings(state, env));
  check('settings drawer opens', getProps(state, env).settingsOpen === true);
  state = apply(state, Handlers.onCloseSettings(state, env));
  check('settings drawer closes', getProps(state, env).settingsOpen === false);

  state = apply(state, Handlers.onSetProxyUrl(state, env, 'https://proxy.example.com/?url='));
  check('proxy url setting stored', getProps(state, env).proxyUrl === 'https://proxy.example.com/?url=');

  state = apply(state, Handlers.onSetProxyUrl(state, env, '  '));
  check('blank proxy url means direct fetching', getProps(state, env).proxyUrl === '');
}

// ---------- Sync state props ----------
{
  let state = syncedState();
  const env = makeEnv();
  state = apply(state, Handlers.onSyncStart(state, env));
  let props = getProps(state, env);
  check('sync progress exposed while syncing', props.isSyncing === true && props.syncProgress.done <= props.syncProgress.total);
  state = apply(state, Handlers.onSyncProgress(state, env, { done: 3, total: 10, label: 'Fetching acoup.blog…' }));
  props = getProps(state, env);
  check('sync progress label exposed', props.syncProgress.done === 3 && props.syncProgress.label.includes('acoup'));
  state = apply(state, Handlers.onSyncDone(state, env, { errors: 2 }));
  props = getProps(state, env);
  check('sync done clears syncing + stamps lastSync', props.isSyncing === false && state.lastSync === NOW);
  check('sync done toast reports errors', (state.toast || '').includes('2'));
}

// ---------- Feed filter (2026-12-05 backlog item 3): sidebar tap filters the list ----------
{
  const RSS_A = `<?xml version="1.0"?><rss version="2.0"><channel><title>Feed A</title><link>https://a.example.com</link>
<item><title>A1</title><link>https://a.example.com/1</link><pubDate>Tue, 24 Nov 2026 06:00:00 GMT</pubDate><description>a1</description></item>
<item><title>A2</title><link>https://a.example.com/2</link><pubDate>Mon, 23 Nov 2026 06:00:00 GMT</pubDate><description>a2</description></item>
</channel></rss>`;
  const RSS_B = `<?xml version="1.0"?><rss version="2.0"><channel><title>Feed B</title><link>https://b.example.com</link>
<item><title>B1</title><link>https://b.example.com/1</link><pubDate>Tue, 24 Nov 2026 05:00:00 GMT</pubDate><description>b1</description></item>
</channel></rss>`;
  let state = makeInitialState();
  const env = makeEnv();
  state = apply(state, Handlers.onAddFeed(state, env, 'https://a.example.com/feed'));
  state = apply(state, Handlers.onAddFeed(state, env, 'https://b.example.com/feed'));
  const [fa, fb] = state.feeds;
  state = apply(state, Handlers.onFeedSynced(state, env, fa.id, { ok: true, feed: parseFeed(RSS_A, 'https://a.example.com/feed', DOMParser) }));
  state = apply(state, Handlers.onFeedSynced(state, env, fb.id, { ok: true, feed: parseFeed(RSS_B, 'https://b.example.com/feed', DOMParser) }));
  check('setup: 3 articles total', state.articles.length === 3, `${state.articles.length}`);

  // open the settings drawer first, like a real sidebar tap
  state = apply(state, Handlers.onOpenSettings(state, env));
  check('setup: drawer open', state.settingsOpen === true);

  state = apply(state, Handlers.onToggleFeedFilter(state, env, fa.id));
  let props = getProps(state, env);
  check('filter set to feed A', props.feedFilter === fa.id && props.feedFilterTitle === 'Feed A');
  check('selecting closes the drawer so the list is visible', state.settingsOpen === false);
  check('list shows only feed A articles',
    props.articles.length === 2 && props.articles.every((a) => a.feedId === fa.id),
    props.articles.map((a) => a.title).join(','));
  check('counts stay global while filtered', props.counts.articles === 3 && props.counts.feeds === 2);

  // tapping feed B switches the filter rather than stacking
  state = apply(state, Handlers.onToggleFeedFilter(state, env, fb.id));
  props = getProps(state, env);
  check('tapping another feed switches the filter',
    props.articles.length === 1 && props.articles[0].feedId === fb.id);

  // tapping the same feed again clears the filter
  state = apply(state, Handlers.onToggleFeedFilter(state, env, fb.id));
  props = getProps(state, env);
  check('tapping the same feed again clears the filter',
    props.feedFilter === null && props.articles.length === 3);
  check('clearing via drawer keeps drawer state', state.settingsOpen === false);

  // feed filter composes with the read filter
  state = apply(state, Handlers.onToggleFeedFilter(state, env, fa.id));
  state = apply(state, Handlers.onMarkArticleRead(state, env, state.articles.find((a) => a.title === 'A1').id));
  state = apply(state, Handlers.onToggleShowRead(state, env)); // hide read
  props = getProps(state, env);
  check('filter composes with hide-read',
    props.articles.length === 1 && props.articles[0].title === 'A2',
    props.articles.map((a) => a.title).join(','));

  // clearing while the drawer is open keeps it open (user stays in the sidebar)
  state = apply(state, Handlers.onOpenSettings(state, env));
  state = apply(state, Handlers.onToggleFeedFilter(state, env, fb.id));
  check('reselect from open drawer closes it', state.settingsOpen === false);
  state = apply(state, Handlers.onOpenSettings(state, env));
  state = apply(state, Handlers.onToggleFeedFilter(state, env, fb.id));
  check('clearing from the drawer keeps it open',
    state.feedFilter === null && state.settingsOpen === true);

  // deleting the filtered feed clears the filter (else a dead empty list)
  state = apply(state, Handlers.onCloseSettings(state, env));
  state = apply(state, Handlers.onToggleFeedFilter(state, env, fa.id));
  state = apply(state, Handlers.onToggleShowRead(state, env));
  state = apply(state, Handlers.onDeleteFeed(state, env, fa.id));
  props = getProps(state, env);
  check('deleting the filtered feed clears the filter',
    props.feedFilter === null && props.articles.length === 1 && props.articles[0].feedId === fb.id);
}

// ---------- Empty-state screen selection (2026-12-07 backlog item 2) ----------
{
  const env = makeEnv();
  // Fresh install: no feeds, no proxy -> onboarding.
  const fresh = makeInitialState();
  check('fresh install -> onboarding empty state', getProps(fresh, env).emptyState === 'onboarding');
  // Feeds but no proxy -> still onboarding even with an empty visible list
  // (setup incomplete; must NOT fall through to caught-up).
  const noProxyBase = syncedState();
  const noProxy = {
    ...noProxyBase,
    articles: noProxyBase.articles.map((a) => ({ ...a, read: true, readAt: NOW })),
    showRead: false,
  };
  check('feeds but no proxy, empty list -> onboarding', getProps(noProxy, env).emptyState === 'onboarding');
  // Feeds + proxy but nothing read-filtered visible -> caught-up.
  const withProxy = apply(syncedState(), Handlers.onSetProxyUrl(syncedState(), env, 'http://p.example.com/{url}'));
  const allRead = {
    ...withProxy,
    articles: withProxy.articles.map((a) => ({ ...a, read: true, readAt: NOW })),
    showRead: false,
  };
  check('feeds+proxy, all read, unread filter -> caught-up', getProps(allRead, env).emptyState === 'caught-up');
  // Feeds + proxy + zero articles at all (edge: nothing synced yet) -> caught-up.
  const noArticles = { ...withProxy, articles: [] };
  check('feeds+proxy, zero articles -> caught-up', getProps(noArticles, env).emptyState === 'caught-up');
  // Visible articles present -> no empty state at all.
  check('visible articles -> emptyState null', getProps(withProxy, env).emptyState === null);
  // Notices (e.g. an errored feed) suppress the empty screen.
  const errored = { ...noArticles, feeds: noArticles.feeds.map((f) => ({ ...f, status: 'error', error: 'boom' })) };
  check('notices present -> emptyState null', getProps(errored, env).emptyState === null);
}

// ---------- Mark all above (2026-12-09) ----------
{
  let state = syncedState();
  const env = makeEnv();
  const middle = state.articles.find((a) => a.title === 'Middle');

  state = apply(state, Handlers.onLongPressArticle(state, env, middle.id));
  check('long-press opens the action menu for that article', propsHasMenu(state, middle.id));
  state = apply(state, Handlers.onMarkAllAboveRead(state, env, middle.id));
  const props = getProps(state, env);
  const isRead = (t) => props.articles.find((a) => a.title === t)?.read;
  check('mark-all-above marks the pressed article and everything newer',
    isRead('Middle') === true && isRead('Newest') === true && isRead('Oldest') === false);
  check('action menu closes after mark-all-above', !props.actionMenu);

  // Toggle back: unread variants target the same above-set
  state = apply(state, Handlers.onMarkAllAboveUnread(state, env, middle.id));
  const props2 = getProps(state, env);
  const readOf = (t) => props2.articles.find((a) => a.title === t)?.read;
  check('mark-all-above-unread unmarks the pressed article and everything newer',
    readOf('Middle') === false && readOf('Newest') === false && readOf('Oldest') === false);

  // Above respects the VISIBLE list (show-read off): the read "Newest" card
  // is hidden, so pressing "Middle" only marks Middle.
  let state3 = syncedState();
  state3 = apply(state3, Handlers.onMarkArticleRead(state3, env, state3.articles.find((a) => a.title === 'Newest').id));
  state3 = apply(state3, Handlers.onToggleShowRead(state3, env));
  state3 = apply(state3, Handlers.onMarkAllAboveRead(state3, env, state3.articles.find((a) => a.title === 'Middle').id));
  const p3 = getProps(state3, env);
  check('mark-all-above respects the filtered visible list',
    p3.articles.length === 1 && p3.articles[0].title === 'Oldest');
}

// ---------- getProps view-object caching (2026-12-09 list perf) ----------
// The list renders hundreds of cards; the React memo on ArticleCard only
// works if getProps returns IDENTICAL view objects for unchanged articles.
{
  let state = syncedState();
  const env = makeEnv();
  const before = getProps(state, env);
  const identityBefore = new Map(before.articles.map((a) => [a.id, a]));
  // An unrelated state change (settings drawer open) must not rebuild cards
  state = apply(state, Handlers.onOpenSettings(state, env));
  const after = getProps(state, env);
  check('unchanged articles keep identical view objects across renders',
    after.articles.every((a) => identityBefore.get(a.id) === a));
  // A touched article gets a fresh view object; untouched ones stay identical
  const middleId = state.articles.find((a) => a.title === 'Middle').id;
  state = apply(state, Handlers.onMarkArticleRead(state, env, middleId));
  const changed = getProps(state, env);
  check('a changed article gets a fresh view object, untouched ones keep theirs',
    changed.articles.find((a) => a.id === middleId) !== identityBefore.get(middleId)
      && changed.articles.filter((a) => a.id !== middleId).every((a) => identityBefore.get(a.id) === a));
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
