// Unit test for the OTA bootloader's __OTA_VERSION__ injection and the
// APK-precedence guard ("newer APK beats old staged OTA", 2026-12-22).
// Regression: a single html.replace('__OTA_VERSION__', ...) replaced the
// comment mention first, leaving `var APK_VERSION = '__OTA_VERSION__'` in the
// built HTML (APK_VERSION parsed as 0, so staged OTA always beat the APK).
// Quoting the token would nest quotes and likewise parse first segment as 0.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const otaVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'ota-version.json'), 'utf8')).version;

// Source-level guard: the code token must be unquoted.
const srcHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
assert.match(srcHtml, /var APK_VERSION = __OTA_VERSION__;/, 'index.html must use an unquoted __OTA_VERSION__ token');
assert.ok(!/var APK_VERSION = ['"]/.test(srcHtml), 'APK_VERSION must not quote the placeholder token');

// Build the real web bundle in an isolated temp dir so transformIndexHtml runs.
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'freeder-ota-test-'));
try {
  await build({
    root: ROOT,
    logLevel: 'error',
    build: { outDir, emptyOutDir: true },
  });
  const html = fs.readFileSync(path.join(outDir, 'index.html'), 'utf8');
  assert.ok(!html.includes('__OTA_VERSION__'), 'built index.html must not contain any leftover __OTA_VERSION__ token');
  assert.ok(
    html.includes(`var APK_VERSION = ${JSON.stringify(otaVersion)};`),
    `built index.html must contain var APK_VERSION = "${otaVersion}";`,
  );

  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map((m) => m[1])
    .filter((s) => s.includes('var APK_VERSION'));
  assert.equal(scripts.length, 1, 'expected exactly one inline bootloader script');

  function runBoot(stagedVersion) {
    const files = new Map([
      ['ota/current/index.html', '<html></html>'],
      ['ota/current/version.txt', stagedVersion],
      // Present so a staged-newer boot does not take the rollback branch.
      ['ota/confirmed.json', '1'],
    ]);
    let navigated = null;
    const store = new Map();
    const FS = {
      stat({ path: p }) {
        return files.has(p) ? Promise.resolve({ type: 'file' }) : Promise.reject(new Error('ENOENT'));
      },
      readFile({ path: p }) {
        return files.has(p) ? Promise.resolve({ data: files.get(p) }) : Promise.reject(new Error('ENOENT'));
      },
      writeFile({ path: p, data }) {
        files.set(p, data);
        return Promise.resolve();
      },
      deleteFile({ path: p }) {
        files.delete(p);
        return Promise.resolve();
      },
      rmdir({ path: p, recursive }) {
        for (const k of [...files.keys()]) {
          if (k === p || (recursive && k.startsWith(p + '/'))) files.delete(k);
        }
        return Promise.resolve();
      },
    };
    const sandbox = {
      window: {
        Capacitor: { isNativePlatform: () => true, Plugins: { Filesystem: FS } },
      },
      location: { pathname: '/', replace(t) { navigated = t; } },
      localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) },
      console: { warn() {} },
      Promise, String, JSON, Date, Math, parseInt, isNaN,
    };
    vm.runInNewContext(scripts[0], sandbox);
    return new Promise((resolve) => setTimeout(() => resolve({ navigated, kept: files.has('ota/current/index.html') }), 25));
  }

  const parts = otaVersion.split('.').map(Number);
  const older = [...parts]; older[older.length - 1] -= 1;
  const newer = [...parts]; newer[newer.length - 1] += 1;

  const rOlder = await runBoot(older.join('.'));
  assert.deepEqual(rOlder, { navigated: 'app.html', kept: false }, 'older staged OTA must be discarded in favor of APK');
  const rEqual = await runBoot(otaVersion);
  assert.deepEqual(rEqual, { navigated: 'app.html', kept: false }, 'equal staged OTA must be discarded in favor of APK');
  const rNewer = await runBoot(newer.join('.'));
  assert.deepEqual(rNewer, { navigated: '/_ota/index.html', kept: true }, 'newer staged OTA must win over APK');

  console.log(`test-ota-bootloader: OK (APK_VERSION=${otaVersion}; older/equal discarded, newer staged boots)`);
} finally {
  fs.rmSync(outDir, { recursive: true, force: true });
}
