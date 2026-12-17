// USER JOURNEY TESTS — feeds, OPML import/export, add/delete feed
// Run: node src/test/test-feeds.mjs
import { DOMParser } from 'linkedom';
import {
  makeInitialState, parseOPML, buildOPML, parseFeed,
  Handlers, getProps,
} from '../controller/controller.js';

let failures = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
};

const makeEnv = (overrides = {}) => ({
  now: () => Date.UTC(2026, 10, 24, 12, 0, 0), // fixed "now"
  isOnline: () => true,
  DOMParser,
  fetchFeedText: async () => { throw new Error('not implemented in this env'); },
  fetchArticleText: async () => { throw new Error('not implemented in this env'); },
  cacheImages: async () => ({ cached: [], failed: [] }),
  downloadFile: () => {},
  checkForUpdates: async () => {},
  ...overrides,
});

const apply = (state, updates) => ({ ...state, ...(updates || {}) });

const SAMPLE_OPML = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.0"><body>
<outline type="rss" text="A Blog" title="A Blog" xmlUrl="https://a.example.com/feed" htmlUrl="https://a.example.com"/>
<outline type="rss" text="B Blog" title="B Blog" xmlUrl="https://b.example.com/feed/" htmlUrl="https://b.example.com"/>
</body></opml>`;

// ---------- parseOPML ----------
{
  const feeds = parseOPML(SAMPLE_OPML, DOMParser);
  check('parseOPML extracts outlines with xmlUrl/title/htmlUrl', feeds.length === 2 &&
    feeds[0].xmlUrl === 'https://a.example.com/feed' && feeds[1].title === 'B Blog');
}

{
  let threw = false;
  try { parseOPML('<html><body>not opml</body></html>', DOMParser); } catch { threw = true; }
  check('parseOPML rejects non-OPML documents', threw);
}

// ---------- Double-encoded entities in text fields ----------
{
  // Sidecar (New Left Review) ships titles like `Nasser Elamine: &amp;ldquo;
  // Merchant State&amp;rdquo;` — one parse pass leaves the literal string
  // "&ldquo;" on screen.
  const xml = `<?xml version="1.0"?><rss version="2.0"><channel><title>Sidecar</title><link>https://nlr.example.com</link>
<item><title>Nasser Elamine: &amp;ldquo;Merchant State&amp;rdquo;</title><link>https://nlr.example.com/1</link><description>A &amp;amp; B</description></item>
</channel></rss>`;
  const feed = parseFeed(xml, 'https://nlr.example.com/feed', DOMParser);
  check('double-encoded quotes decoded in item title', feed.items[0].title === 'Nasser Elamine: \u201cMerchant State\u201d');
  check('single-encoded amp stays a bare ampersand', feed.items[0].summaryHTML === 'A & B');
  check('channel title unaffected when clean', feed.title === 'Sidecar');
}

// ---------- Import OPML ----------
{
  let state = makeInitialState();
  const env = makeEnv();
  state = apply(state, Handlers.onImportOPML(state, env, SAMPLE_OPML));
  check('import adds every feed from the OPML', state.feeds.length === 2);
  check('imported feeds start with pending status (sync happens after import)',
    state.feeds.every((f) => f.status === 'pending'));
  check('import toast reports count', (state.toast || '').includes('2'));

  // Import again — must dedupe by xmlUrl, not duplicate
  state = apply(state, Handlers.onImportOPML(state, env, SAMPLE_OPML));
  check('re-importing the same OPML dedupes by xmlUrl', state.feeds.length === 2);
  check('re-import toast reports 0 new feeds', (state.toast || '').includes('0 new'));

  const props = getProps(state, env);
  check('imported feeds appear in props with titles',
    props.feeds.length === 2 && props.feeds[0].title === 'A Blog');
}

// ---------- Add feed ----------
{
  let state = makeInitialState();
  const env = makeEnv({ isOnline: () => false }); // offline tablet
  state = apply(state, Handlers.onAddFeed(state, env, 'https://c.example.com/rss'));
  check('offline add feed stores it as pending', state.feeds.length === 1 &&
    state.feeds[0].status === 'pending' && state.feeds[0].url === 'https://c.example.com/rss');
  check('offline add feed toast says it will sync when online',
    (state.toast || '').toLowerCase().includes('offline'));

  // Online: still just pending — the Store triggers the actual sync
  const envOnline = makeEnv();
  let state2 = apply(makeInitialState(), Handlers.onAddFeed(makeInitialState(), envOnline, 'https://c.example.com/rss'));
  check('online add feed also stores as pending first (sync is async)',
    state2.feeds[0].status === 'pending');

  // Duplicate add
  state2 = apply(state2, Handlers.onAddFeed(state2, envOnline, 'https://c.example.com/rss'));
  check('adding the same feed URL twice dedupes', state2.feeds.length === 1 &&
    (state2.toast || '').includes('already'));

  // Normalize: trim whitespace (OPML files have trailing spaces in xmlUrl!)
  let state3 = apply(makeInitialState(), Handlers.onAddFeed(makeInitialState(), envOnline, '  https://d.example.com/feed '));
  check('add feed trims whitespace from URL', state3.feeds[0].url === 'https://d.example.com/feed');

  // Bogus URL rejected
  const before = makeInitialState();
  const after = apply(before, Handlers.onAddFeed(before, envOnline, 'not a url'));
  check('add feed rejects non-URL input', after.feeds.length === 0 && (after.toast || '').includes('valid'));
}

// ---------- needsAutoSync ----------
{
  const env = makeEnv();
  let state = makeInitialState();
  check('no feeds yet -> no auto sync', !state.feeds.some((f) => f.status === 'pending'));

  state = apply(state, Handlers.onAddFeed(state, env, 'https://c.example.com/rss'));
  state = apply(state, Handlers.onSyncDone(state, env, { errors: 0 }));
  check('freshly synced -> no auto sync needed',
    !(env.now() - state.lastSync > 3600 * 1000));

  // Simulate time passing: env.now is fixed, so pass an explicit now
  const oldSync = makeInitialState();
  const aged = { ...oldSync, feeds: [{ id: 'x', url: 'u', title: 't', status: 'ok' }], lastSync: env.now() - 2 * 3600 * 1000 };
  check('last sync over an hour ago -> auto sync due', Handlers.needsAutoSync(aged, env));
  const recent = { ...aged, lastSync: env.now() - 30 * 60 * 1000 };
  check('last sync under an hour ago -> no auto sync', !Handlers.needsAutoSync(recent, env));
  const offlineEnv = makeEnv({ isOnline: () => false });
  check('auto sync never fires while offline', !Handlers.needsAutoSync(aged, offlineEnv));
  check('pending feeds force auto sync even without hour gap',
    Handlers.needsAutoSync(apply(makeInitialState(), Handlers.onAddFeed(makeInitialState(), env, 'https://c.example.com/rss')), env));
}

// ---------- Delete feed ----------
{
  let state = makeInitialState();
  const env = makeEnv();
  state = apply(state, Handlers.onImportOPML(state, env, SAMPLE_OPML));
  const feedA = state.feeds[0];
  state = {
    ...state,
    articles: [
      { id: 'a1', feedId: feedA.id, title: 'A1', publishedAt: 1, read: false, contentStatus: 'full' },
      { id: 'b1', feedId: state.feeds[1].id, title: 'B1', publishedAt: 2, read: false, contentStatus: 'full' },
    ],
  };
  state = apply(state, Handlers.onDeleteFeed(state, env, feedA.id));
  check('delete feed removes the feed', state.feeds.length === 1 && state.feeds[0].id !== feedA.id);
  check('delete feed removes that feed\'s articles', state.articles.length === 1 && state.articles[0].id === 'b1');
  check('delete feed toast names the feed', (state.toast || '').includes('A Blog'));
}

// ---------- Export OPML roundtrip ----------
{
  let state = makeInitialState();
  const env = makeEnv();
  state = apply(state, Handlers.onImportOPML(state, env, SAMPLE_OPML));
  let downloaded = null;
  const envDl = makeEnv({ downloadFile: (name, content) => { downloaded = { name, content }; } });
  state = apply(state, Handlers.onExportOPML(state, envDl));
  check('export downloads an .opml file', downloaded && /\.opml$/i.test(downloaded.name));
  const reparsed = parseOPML(downloaded.content, DOMParser);
  check('exported OPML roundtrips through parseOPML with same urls',
    reparsed.length === 2 && reparsed[0].xmlUrl === 'https://a.example.com/feed' &&
    reparsed[1].xmlUrl === 'https://b.example.com/feed/');
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
