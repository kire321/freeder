// OTA client — checks for, downloads, verifies and installs web-layer
// updates in the native (Capacitor) build. Lets web-layer fixes reach the
// phone without a full APK rebuild.
//
// Update channel: a GitHub release tagged `ota` on kire321/freeder holds
// manifest.json + the flat bundle files as release assets. The manifest is
// ECDSA-signed (P-256); only the public key below is baked into the app, so a
// compromised GitHub account cannot push a malicious bundle — signature
// verification fails and the update is skipped.
//
// Install layout (Directory.Data = files/):
//   ota/next/<path>     staging dir, fully written + hash-verified first
//   ota/current/<path>  the live update; atomically swapped via rename
//   ota/attempted.json  / ota/confirmed.json — see bootloader.ts for the
//                       boot-failure / auto-rollback state machine
//
// Verify-before-swap: every file's SHA-256 must match the signed manifest
// before the rename happens. A boot that crashes before app init rolls the
// update back (bootloader) and records the version in localStorage
// 'ota-rejected' so we never re-download a bundle the device can't boot.

import { Capacitor, CapacitorHttp } from '@capacitor/core';

declare const __OTA_VERSION__: string;
const CURRENT_VERSION = typeof __OTA_VERSION__ !== 'undefined' ? __OTA_VERSION__ : '0.0.0';

const RELEASE_BASE = 'https://github.com/kire321/freeder/releases/download/ota';
const MANIFEST_URL = `${RELEASE_BASE}/manifest.json`;
const CHECK_THROTTLE_MS = 6 * 60 * 60 * 1000;

// ECDSA P-256 public key (JWK) matching /mnt/agents/keystore/ota-signing-private.pem
const SIGNING_PUBLIC_KEY = {"kty":"EC","x":"LyQejZIzvX-sWLAgx8qQdz9FMXzUa3uCPcwIOmF3kvM","y":"RrdABC6I3sxAbOjFjmR9vVpzQLLg1ZhZXMTuPxiznTE","crv":"P-256"};

function versionTuple(v: string): number[] {
  return v.split('.').map((part) => {
    const m = part.match(/\d+/);
    return m ? parseInt(m[0], 10) : 0;
  });
}

export function compareVersions(a: string, b: string): number {
  const ta = versionTuple(a);
  const tb = versionTuple(b);
  for (let i = 0; i < Math.max(ta.length, tb.length); i++) {
    const d = (ta[i] || 0) - (tb[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

function toBase64(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function sha256Hex(buf: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function verifyManifest(manifest: any): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey(
      'jwk', SIGNING_PUBLIC_KEY as any,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false, ['verify'],
    );
    const payload = JSON.stringify({ version: manifest.version, files: manifest.files });
    return await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      fromBase64(manifest.signature).buffer as ArrayBuffer,
      new TextEncoder().encode(payload),
    );
  } catch (e) {
    console.warn('[OTA] signature verification error:', e);
    return false;
  }
}

async function fsRemove(Filesystem: any, path: string) {
  await Filesystem.deleteFile({ path, directory: 'DATA' as any }).catch(() => {});
  await Filesystem.rmdir({ path, directory: 'DATA' as any, recursive: true }).catch(() => {});
}

// Confirm a successful boot of an OTA bundle. Called from Store init when
// running from /_ota/. Completes the state machine: attempted+confirmed =
// "this bundle boots", so the next launch keeps it (see bootloader.ts).
export async function confirmOtaBoot(): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  if (!location.pathname.startsWith('/_ota/')) return;
  try {
    const { Filesystem, Directory, Encoding } = await import('@capacitor/filesystem');
    await Filesystem.writeFile({ path: 'ota/confirmed.json', data: String(Date.now()), directory: Directory.Data, recursive: true, encoding: Encoding.UTF8 });
    await fsRemove(Filesystem, 'ota/attempted.json');
  } catch (e) {
    console.warn('[OTA] confirm failed:', e);
  }
}

export type OtaResult =
  | { kind: 'up-to-date' }
  | { kind: 'installed'; version: string }
  | { kind: 'error'; message: string }
  | { kind: 'skipped'; reason: string };

// Native HTTP: release-assets.githubusercontent.com serves no
// Access-Control-Allow-Origin, so WebView fetch() cannot read the bodies.
// CapacitorHttp executes the request in the native layer (HttpURLConnection),
// which ignores CORS. arraybuffer responses arrive base64-encoded.
async function downloadArrayBuffer(url: string): Promise<ArrayBuffer> {
  const resp = await CapacitorHttp.request({ method: 'GET', url, responseType: 'arraybuffer' });
  if (resp.status < 200 || resp.status >= 300) throw new Error(`HTTP ${resp.status}`);
  return fromBase64(String(resp.data)).buffer as ArrayBuffer;
}

async function downloadJson(url: string): Promise<any> {
  const resp = await CapacitorHttp.request({ method: 'GET', url, responseType: 'json' });
  if (resp.status < 200 || resp.status >= 300) throw new Error(`HTTP ${resp.status}`);
  return resp.data;
}

// Check for (and optionally install) a web-layer update.
// manual=true comes from the Settings button; silent otherwise.
export async function checkForOtaUpdate(manual: boolean): Promise<OtaResult> {
  if (!Capacitor.isNativePlatform()) return { kind: 'skipped', reason: 'not-native' };

  let manifest: any;
  try {
    manifest = await downloadJson(MANIFEST_URL);
  } catch (e: any) {
    return manual ? { kind: 'error', message: `Update check failed: ${e?.message || e}` } : { kind: 'skipped', reason: 'fetch-failed' };
  }

  if (!manifest?.version || !Array.isArray(manifest.files) || !manifest.signature) {
    return { kind: 'error', message: 'Update check failed: bad manifest' };
  }

  if (compareVersions(manifest.version, CURRENT_VERSION) <= 0) {
    return manual ? { kind: 'up-to-date' } : { kind: 'skipped', reason: 'up-to-date' };
  }

  const rejected: string[] = JSON.parse(localStorage.getItem('ota-rejected') || '[]');
  if (rejected.includes(manifest.version)) {
    console.warn('[OTA] skipping previously-rolled-back version', manifest.version);
    return { kind: 'skipped', reason: 'rejected' };
  }

  if (!(await verifyManifest(manifest))) {
    return { kind: 'error', message: 'Update rejected: signature mismatch' };
  }

  try {
    const { Filesystem, Directory, Encoding } = await import('@capacitor/filesystem');
    await fsRemove(Filesystem, 'ota/next');
    // v9 mkdir throws when the dir already exists — stale staging dirs are
    // fine to write into, so ignore.
    await Filesystem.mkdir({ path: 'ota/next', directory: Directory.Data, recursive: true }).catch(() => {});

    for (const file of manifest.files) {
      if (!/^[\w.\-/]+$/.test(file.path)) throw new Error(`bad path in manifest: ${file.path}`);
      const buf = await downloadArrayBuffer(`${RELEASE_BASE}/${file.path}`);
      if ((await sha256Hex(buf)) !== file.sha256) throw new Error(`hash mismatch for ${file.path}`);
      await Filesystem.writeFile({ path: `ota/next/${file.path}`, data: toBase64(buf), directory: Directory.Data, recursive: true });
    }

    await Filesystem.writeFile({ path: 'ota/next/version.txt', data: manifest.version, directory: Directory.Data, encoding: Encoding.UTF8, recursive: true });

    // Swap: drop the live update, promote staging. Any failure before the
    // rename leaves `current` untouched (or absent -> stock app).
    await fsRemove(Filesystem, 'ota/current');
    try {
      await Filesystem.rename({ from: 'ota/next', to: 'ota/current', directory: Directory.Data });
    } catch (e) {
      // rename unavailable: fall back to a file-by-file copy (v9 Filesystem
      // has no recursive copy). The manifest lists every file, so nothing
      // needs directory enumeration.
      console.warn('[OTA] rename failed, copying files:', e);
      for (const file of manifest.files) {
        const read = await Filesystem.readFile({ path: `ota/next/${file.path}`, directory: Directory.Data });
        await Filesystem.writeFile({ path: `ota/current/${file.path}`, data: String(read.data), directory: Directory.Data, recursive: true });
      }
      await fsRemove(Filesystem, 'ota/next');
    }
    await fsRemove(Filesystem, 'ota/attempted.json');
    await fsRemove(Filesystem, 'ota/confirmed.json');
    localStorage.setItem('ota-last-check', String(Date.now()));
    console.log('[OTA] installed update', manifest.version);
    return { kind: 'installed', version: manifest.version };
  } catch (e: any) {
    return { kind: 'error', message: `Update install failed: ${e?.message || e}` };
  }
}

// Boot-time check, throttled to once per CHECK_THROTTLE_MS. Returns a toast
// string when something noteworthy happened, else null.
export async function otaBootCheck(): Promise<string | null> {
  if (!Capacitor.isNativePlatform()) return null;
  const last = Number(localStorage.getItem('ota-last-check') || 0);
  if (Date.now() - last < CHECK_THROTTLE_MS) return null;
  localStorage.setItem('ota-last-check', String(Date.now()));
  const result = await checkForOtaUpdate(false);
  if (result.kind === 'installed') {
    return `freeder updated to ${result.version} — restarting…`;
  }
  if (result.kind === 'error') {
    console.warn('[OTA]', result.message);
  }
  return null;
}
