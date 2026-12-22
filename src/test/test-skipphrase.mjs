// USER JOURNEY TESTS — per-feed skip phrases (2026-12-07 backlog item 3).
// Long-press a feed -> set a phrase; articles whose TITLE contains it are
// marked read and never get download intention: retroactively on FIRST set,
// and at every sync ingest. Run: node src/test/test-skipphrase.mjs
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

const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);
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

const FEED_URL = 'https://f.example.com/feed';
const RSS = `<?xml version="1.0"?><rss version="2.0"><channel><title>Feed</title><link>https://f.example.com</link>
<item><title>Daily News</title><link>https://f.example.com/a</link><pubDate>Sat, 05 Dec 2026 06:00:00 GMT</pubDate><description>a</description></item>
<item><title>Sponsored: gadget roundup</title><link>https://f.example.com/b</link><pubDate>Fri, 04 Dec 2026 06:00:00 GMT</pubDate><description>b</description></item>
<item><title>SPONSORED weekly deals</title><link>https://f.example.com/c</link><pubDate>Thu, 03 Dec 2026 06:00:00 GMT</pubDate><description>c</description></item>
</channel></rss>`;

const syncedState = () => {
  let state = makeInitialState();
  const env = makeEnv();
  state = apply(state, Handlers.onAddFeed(state, env, FEED_URL));
  state = apply(state, Handlers.onFeedSynced(state, env, state.feeds[0].id,
    { ok: true, feed: parseFeed(RSS, FEED_URL, DOMParser) }));
  return state;
};
const art = (state, title) => state.articles.find((a) => a.title === title);

// ---------- First-set sweep ----------
{
  const env = makeEnv();
  let state = syncedState();
  // One matching article is already read (must keep its readAt), one is pending
  // with explicit intent (refused to 'none'; per 2026-12-21 cache-leak rule,
  // moving to 'none' strips full content and image bookkeeping).
  state = apply(state, Handlers.onMarkArticleRead(state, env, art(state, 'SPONSORED weekly deals').id));
  state = {
    ...state,
    articles: state.articles.map((a) =>
      a.title === 'Sponsored: gadget roundup'
        ? { ...a, dlState: 'pending', intentAt: NOW, contentHTML: '<p>feed content</p>', contentStatus: 'full' }
        : a),
  };

  state = apply(state, Handlers.onSetSkipPhrase(state, env, state.feeds[0].id, 'sponsored'));
  check('phrase stored on the feed', state.feeds[0].skipPhrase === 'sponsored');
  check('modal closed after save', state.skipPhraseModal === null);
  check('matching UNREAD article marked read', art(state, 'Sponsored: gadget roundup').read === true);
  check('sweep stamps readAt', art(state, 'Sponsored: gadget roundup').readAt === NOW);
  check('pending download refused strips full content (cache-leak rule)',
    art(state, 'Sponsored: gadget roundup').dlState === 'none'
    && art(state, 'Sponsored: gadget roundup').contentHTML === ''
    && art(state, 'Sponsored: gadget roundup').contentStatus === 'summary');
  check('intentAt cleared on refused download', !art(state, 'Sponsored: gadget roundup').intentAt);
  check('case-insensitive match (SPONSORED)', art(state, 'SPONSORED weekly deals').read === true);
  check('already-read match keeps its readAt', art(state, 'SPONSORED weekly deals').readAt === NOW);
  check('non-matching article untouched', art(state, 'Daily News').read === false);
  check('sweep count in toast', /marked 1 article read/.test(state.toast || ''), state.toast);
}

// ---------- Changing the phrase does NOT re-sweep; next sync applies it ----------
{
  const env = makeEnv();
  let state = syncedState();
  state = apply(state, Handlers.onSetSkipPhrase(state, env, state.feeds[0].id, 'gadget'));
  check('first set sweeps the gadget article', art(state, 'Sponsored: gadget roundup').read === true);
  // Change to a phrase that matches a still-unread article: no re-sweep.
  state = apply(state, Handlers.onSetSkipPhrase(state, env, state.feeds[0].id, 'daily'));
  check('change does not re-sweep unread matches', art(state, 'Daily News').read === false);
  check('phrase updated', state.feeds[0].skipPhrase === 'daily');
  // The next sync's ingest applies the new phrase to the stored record.
  state = apply(state, Handlers.onFeedSynced(state, env, state.feeds[0].id,
    { ok: true, feed: parseFeed(RSS, FEED_URL, DOMParser) }));
  check('next sync ingest marks the stored match read', art(state, 'Daily News').read === true);
  check('ingest removes download intention', art(state, 'Daily News').dlState === 'none');
}

// ---------- Ingest skip on a fresh sync (phrase set before articles exist) ----------
{
  const env = makeEnv();
  let state = makeInitialState();
  state = apply(state, Handlers.onAddFeed(state, env, FEED_URL));
  // Feed has no articles yet — first set stores the phrase with an empty sweep.
  state = apply(state, Handlers.onSetSkipPhrase(state, env, state.feeds[0].id, 'Sponsored'));
  check('first set on empty feed stores phrase', state.feeds[0].skipPhrase === 'Sponsored');
  state = apply(state, Handlers.onFeedSynced(state, env, state.feeds[0].id,
    { ok: true, feed: parseFeed(RSS, FEED_URL, DOMParser) }));
  check('fresh ingest: matching item read', art(state, 'Sponsored: gadget roundup').read === true);
  check('fresh ingest: matching item gets NO download intention',
    art(state, 'Sponsored: gadget roundup').dlState === 'none');
  check('fresh ingest: non-matching item stays unread+pending',
    art(state, 'Daily News').read === false && art(state, 'Daily News').dlState === 'pending');
}

// ---------- Clearing the phrase stops skipping ----------
{
  const env = makeEnv();
  let state = syncedState();
  state = apply(state, Handlers.onSetSkipPhrase(state, env, state.feeds[0].id, 'sponsored'));
  state = apply(state, Handlers.onSetSkipPhrase(state, env, state.feeds[0].id, ''));
  check('clear removes the phrase', state.feeds[0].skipPhrase === null);
  check('clear toast', /cleared/.test(state.toast || ''), state.toast);
  state = apply(state, Handlers.onFeedSynced(state, env, state.feeds[0].id,
    { ok: true, feed: parseFeed(RSS, FEED_URL, DOMParser) }));
  check('cleared phrase: re-merge does not re-mark (read stays as it was)',
    art(state, 'Sponsored: gadget roundup').read === true);
}

// ---------- Modal open/close + props ----------
{
  const env = makeEnv();
  let state = syncedState();
  state = apply(state, Handlers.onOpenSkipPhraseModal(state, env, state.feeds[0].id));
  let props = getProps(state, env);
  check('modal open in props', props.skipPhraseModal?.feedId === state.feeds[0].id);
  check('modal carries feed title', (props.skipPhraseModal?.feedTitle || '').length > 0);
  state = apply(state, Handlers.onSetSkipPhrase(state, env, state.feeds[0].id, 'deals'));
  props = getProps(state, env);
  check('save closed the modal', props.skipPhraseModal === null);
  check('feed prop exposes the phrase', props.feeds[0].skipPhrase === 'deals');
  // Reopening the modal prefills the current phrase.
  state = apply(state, Handlers.onOpenSkipPhraseModal(state, env, state.feeds[0].id));
  check('modal phrase prefills from feed', getProps(state, env).skipPhraseModal?.phrase === 'deals');
  state = apply(state, Handlers.onCloseSkipPhraseModal(state, env));
  check('modal close clears props', getProps(state, env).skipPhraseModal === null);
}

// ---------- Regression: intentAt (explicit download request) survives re-merge ----------
{
  const env = makeEnv();
  let state = syncedState();
  const id = art(state, 'Daily News').id;
  // intent only applies to failed/none states: remove first, then re-intend.
  state = apply(state, Handlers.onSetDownloadIntent(state, env, id, false, false));
  state = apply(state, Handlers.onSetDownloadIntent(state, env, id, true, false));
  check('intent stamps intentAt', !!state.articles.find((a) => a.id === id).intentAt);
  state = apply(state, Handlers.onFeedSynced(state, env, state.feeds[0].id,
    { ok: true, feed: parseFeed(RSS, FEED_URL, DOMParser) }));
  check('intentAt survives the sync merge',
    !!state.articles.find((a) => a.id === id).intentAt);
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
