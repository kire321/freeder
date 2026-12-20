// Regression tests for native-files.ts save ordering, retry, and partial-failure behavior.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const mockSource = `
export const Directory = { Data: 'DATA' };
export const Encoding = { UTF8: 'utf8' };
export const state = {
  files: new Map(),
  dirs: new Set(['/', '/freeder-state']),
  failWrites: [], // {match: string, times: number}
  readdirFailures: 0,
  renames: [],
};
export const Filesystem = {
  async mkdir({ path }) { state.dirs.add('/' + path); },
  async writeFile({ path, data }) {
    const p = '/' + path;
    for (const f of state.failWrites) {
      if (p.endsWith(f.match) && f.times > 0) { f.times--; throw new Error('simulated write failure: ' + p); }
    }
    if (!state.dirs.has(p.slice(0, p.lastIndexOf('/')) || '/')) throw new Error('parent dir missing: ' + p);
    state.files.set(p, data);
  },
  async readFile({ path }) {
    const p = '/' + path;
    if (!state.files.has(p)) throw new Error('File does not exist');
    return { data: state.files.get(p) };
  },
  async readdir({ path }) {
    if (state.readdirFailures > 0) { state.readdirFailures--; throw new Error('simulated readdir failure'); }
    const prefix = '/' + path + '/';
    const out = [];
    for (const k of state.files.keys()) if (k.startsWith(prefix) && !k.slice(prefix.length).includes('/')) out.push(k.slice(prefix.length));
    for (const d of state.dirs) if (d.startsWith(prefix) && d !== '/' + path && !d.slice(prefix.length).includes('/')) out.push({ name: d.slice(prefix.length) });
    return { files: out };
  },
  async deleteFile({ path }) { state.files.delete('/' + path); },
  async stat({ path }) {
    const p = '/' + path;
    if (state.files.has(p)) return { type: 'file', size: state.files.get(p).length };
    if (state.dirs.has(p)) return { type: 'directory' };
    throw new Error('does not exist');
  },
  async rename({ from, to }) {
    const a = '/' + from, b = '/' + to;
    state.renames.push([a, b]);
    state.files.set(b, state.files.get(a));
    state.files.delete(a);
  },
};
`;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freeder-native-save-'));
const mockPath = path.join(dir, 'mock-fs.mjs');
fs.writeFileSync(mockPath, mockSource);
const outfile = path.join(dir, 'native-files.mjs');
await build({
  entryPoints: ['src/model/native-files.ts'],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile,
  plugins: [{
    name: 'mock-capacitor',
    setup(b) {
      b.onResolve({ filter: /^@capacitor\/filesystem$/ }, () => ({ path: mockPath, external: true }));
      b.onResolve({ filter: /^@capacitor\/core$/ }, () => ({ path: 'core', namespace: 'mock' }));
      b.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({ contents: 'export const Capacitor = { isNativePlatform: () => true, getPlatform: () => "android" };' }));
    },
  }],
});
const { savePersisted, readRaw: loadPersisted, probeStorage } = await import(pathToFileURL(outfile).href);
const { state } = await import(pathToFileURL(mockPath).href);

let passed = 0;
const test = async (name, fn) => { await fn(); passed++; console.log('  ok', name); };

const feed = (id) => ({ id, url: 'https://example.com/' + id, title: id, addedAt: 1 });
const art = (id, over = {}) => ({ id, feedId: 'f1', title: id, link: 'https://example.com/' + id, publishedAt: 100, read: false, content: 'body', ...over });

await test('fresh save writes feeds, meta, and articles; loadPersisted reads them back', async () => {
  state.files.clear(); state.dirs = new Set(['/', '/freeder-state']);
  await savePersisted({ feeds: [feed('f1')], articles: [art('a1'), art('a2')], meta: { proxyUrl: 'https://p/?url=', showRead: true, lastSync: 5, keepUrls: [], imageSizes: {}, verifiedImages: {} } });
  assert.equal(JSON.parse(state.files.get('/freeder-state/meta.json')).proxyUrl, 'https://p/?url=');
  assert.equal(state.files.size >= 4, true);
  const loaded = await loadPersisted();
  assert.equal(loaded.feeds.length, 1);
  assert.equal(loaded.articles.length, 2);
  assert.equal(loaded.meta.proxyUrl, 'https://p/?url=');
});

await test('failed meta write is retried on next save (not marked as already-saved)', async () => {
  const before = state.files.get('/freeder-state/meta.json');
  const nextMeta = { proxyUrl: 'https://new-proxy/?url=', showRead: true, lastSync: 6, keepUrls: [], imageSizes: {}, verifiedImages: {} };
  state.failWrites = [{ match: 'meta.json', times: 1 }];
  await assert.rejects(() => savePersisted({ feeds: [feed('f1')], articles: [art('a1'), art('a2')], meta: nextMeta }), /simulated write failure/);
  assert.equal(state.files.get('/freeder-state/meta.json'), before, 'meta unchanged after failed write');
  state.failWrites = [];
  await savePersisted({ feeds: [feed('f1')], articles: [art('a1'), art('a2')], meta: nextMeta }); // same meta content again — must still write
  assert.equal(JSON.parse(state.files.get('/freeder-state/meta.json')).proxyUrl, 'https://new-proxy/?url=');
});

await test('feeds/meta still persist even when an article write fails, and failed article retries next save', async () => {
  state.failWrites = [{ match: '', times: 0 }];
  // Fail writes to any hash file (articles/) once, for one specific article only
  const beforeCount = state.files.size;
  // Add a new article a3 whose write fails once
  const realFiles = new Map(state.files);
  let failedOnce = false;
  const origWrite = (await import(pathToFileURL(mockPath).href)).Filesystem.writeFile;
  const { Filesystem } = await import(pathToFileURL(mockPath).href);
  const meta3 = { proxyUrl: 'https://p3/?url=', showRead: true, lastSync: 7, keepUrls: [], imageSizes: {}, verifiedImages: {} };
  Filesystem.writeFile = async (opts) => {
    if (!failedOnce && opts.data.includes('"a3"')) { failedOnce = true; throw new Error('disk full'); }
    return origWrite(opts);
  };
  await assert.rejects(() => savePersisted({ feeds: [feed('f1')], articles: [art('a1'), art('a2'), art('a3')], meta: meta3 }), /disk full/);
  Filesystem.writeFile = origWrite;
  assert.equal(JSON.parse(state.files.get('/freeder-state/meta.json')).proxyUrl, 'https://p3/?url=', 'meta saved despite article failure');
  const afterFail = await loadPersisted();
  assert.equal(afterFail.articles.some((a) => a.id === 'a3'), false, 'a3 not yet on disk');
  await savePersisted({ feeds: [feed('f1')], articles: [art('a1'), art('a2'), art('a3')], meta: meta3 });
  const afterRetry = await loadPersisted();
  assert.equal(afterRetry.articles.some((a) => a.id === 'a3'), true, 'a3 retried and written on next save');
  assert.ok(beforeCount > 0 && realFiles.size > 0);
});

await test('readdir failure never triggers deletions and still saves feeds/meta, then cleanup recovers', async () => {
  // Seed a stale orphan file
  state.files.set('/freeder-state/articles/deadbeef.json', JSON.stringify(art('stale')));
  state.readdirFailures = 5;
  await savePersisted({ feeds: [feed('f1')], articles: [art('a1'), art('a2')], meta: { proxyUrl: 'https://p4/?url=', showRead: true, lastSync: 8, keepUrls: [], imageSizes: {}, verifiedImages: {} } });
  assert.equal(state.files.has('/freeder-state/articles/deadbeef.json'), true, 'stale file NOT deleted when listing failed');
  assert.equal(JSON.parse(state.files.get('/freeder-state/meta.json')).proxyUrl, 'https://p4/?url=', 'meta saved despite readdir failure');
  state.readdirFailures = 0;
  await savePersisted({ feeds: [feed('f1')], articles: [art('a1'), art('a2')], meta: { proxyUrl: 'https://p4/?url=', showRead: true, lastSync: 8, keepUrls: [], imageSizes: {}, verifiedImages: {} } });
  assert.equal(state.files.has('/freeder-state/articles/deadbeef.json'), false, 'stale file cleaned once listing works');

});

await test('probeStorage reports ok on healthy dir and failure detail on write errors', async () => {
  const ok = await probeStorage();
  assert.equal(ok.ok, true);
  state.failWrites = [{ match: '.write-probe.json', times: 1 }];
  const bad = await probeStorage();
  assert.equal(bad.ok, false);
  assert.match(bad.detail, /simulated write failure/);
  state.failWrites = [];
});

fs.rmSync(dir, { recursive: true, force: true });
console.log(`native-save: ${passed} tests passed`);
