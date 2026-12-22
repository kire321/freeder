// Native image cache — app-private file storage replacing the Cache API.
//
// Drop-in native twin of sw-client.ts's image functions. Rewritten 2026-12-21
// after field reports of missing images, stuck image-caching banners and
// cache leaks on BOTH platforms:
//   1. Filesystem.mkdir in plugin v9 THROWS when the directory already exists
//      (even with recursive:true) and was not caught here — so from the second
//      prefetch run onward cacheImagesNative threw before caching a single
//      image, aborting prefetchImages and leaving Store's isSyncing stuck.
//   2. verifyImagesNative wrapped readFile's base64 STRING in a text Blob
//      (on native Filesystem.readFile returns base64 text, never a Blob —
//      see ReadFileResult docs) -> Image decode always failed -> it DELETED
//      every valid cached image it checked on every sync.
//   3. Opaque no-cors fetch fallbacks have unreadable 0-byte bodies — writing
//      them produced empty files that fileExists() then treated as cached.
//      On native we fetch bytes with CapacitorHttp (native HttpURLConnection,
//      CORS-immune, proven by the OTA updater) and NEVER write 0-byte or
//      non-image bodies (HTML error pages rejected by magic-byte check).
//   4. Proxy templates without '{url}' (e.g. '?url=' suffix) need viaTemplate
//      (append encoded target), matching sync.ts and sw.js — plain
//      String.replace('{url}', ...) was a silent no-op.
//   5. Byte accounting uses REAL measured file sizes (files have no Chrome
//      opaque quota padding — the 8MB opaque charge was PWA-only).
//   6. Concurrent bounded pool (4) + per-attempt timeouts + batch deadline so
//      one hung host can never stall a single article for minutes.

import { Capacitor, CapacitorHttp } from '@capacitor/core';
import { Filesystem, Directory } from '@capacitor/filesystem';

const IMAGES_DIR = 'freeder-images';
const POOL = 4;
const HTTP_CONNECT_TIMEOUT_MS = 12000;
const HTTP_READ_TIMEOUT_MS = 12000;
const ATTEMPT_TIMEOUT_MS = 15000;
const DEFAULT_BATCH_BUDGET_MS = 40000;

export interface CacheImagesResult {
  sizes: Record<string, number>;
  cached: string[];
  failed: string[];
}

function toBase64(input: ArrayBuffer | Uint8Array): string {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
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

async function sha256hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

const pathCache = new Map<string, Promise<string>>();
function imagePath(url: string): Promise<string> {
  let p = pathCache.get(url);
  if (!p) {
    if (pathCache.size > 20000) pathCache.clear();
    p = sha256hex(url).then((h) => `${IMAGES_DIR}/${h}`);
    pathCache.set(url, p);
  }
  return p;
}

function viaTemplate(template: string, url: string): string {
  return template.includes('{url}')
    ? template.replace('{url}', encodeURIComponent(url))
    : template + encodeURIComponent(url);
}

function withTimeout<T>(p: Promise<T>, ms: number, label = 'timeout'): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(label)), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

async function ensureImagesDir(): Promise<void> {
  // v9 mkdir rejects when the directory already exists — ignore and verify
  // by listing/stat instead of letting it abort the whole cache pass.
  await Filesystem.mkdir({ path: IMAGES_DIR, directory: Directory.Data, recursive: true }).catch(() => {});
}

// Usable = file exists AND has non-zero size. Legacy 0-byte files written by
// the pre-fix opaque fallback are treated as missing so they re-download.
async function existingFileSize(path: string): Promise<number> {
  try {
    const st: any = await Filesystem.stat({ path, directory: Directory.Data });
    const size = Number(st?.size) || 0;
    return size > 0 ? size : 0;
  } catch {
    return 0;
  }
}

// Pure byte check: is this an actual image payload and not an HTML/JSON
// error page or truncated zero-byte body? Exported for unit tests.
export function isPlausibleImageBytes(bytes: Uint8Array, contentType = ''): boolean {
  if (!bytes || bytes.byteLength < 16) return false;
  const b = bytes;
  // PNG
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return true;
  // JPEG
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return true;
  // GIF8
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return true;
  // WebP (RIFF....WEBP)
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46
      && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return true;
  // BMP
  if (b[0] === 0x42 && b[1] === 0x4d) return true;
  // ISO BMFF (AVIF / HEIC): bytes 4..7 = 'ftyp'
  if (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) return true;
  // SVG / XML vector images
  const ct = String(contentType || '').toLowerCase();
  const head = new TextDecoder().decode(b.subarray(0, Math.min(b.length, 512)));
  if (head.includes('<svg') && (!ct.includes('html') || head.trimStart().startsWith('<svg') || head.includes('<?xml'))) {
    return true;
  }
  // Non-image MIME types from a proxy/upstream error page are never cached.
  if (ct.includes('text/html') || ct.includes('application/json') || ct.includes('text/xml')) return false;
  return ct.startsWith('image/') && b.byteLength > 32;
}

async function fetchViaCapacitorHttp(url: string): Promise<{ bytes: Uint8Array; contentType: string }> {
  const resp: any = await withTimeout(
    CapacitorHttp.request({
      method: 'GET',
      url,
      responseType: 'arraybuffer',
      connectTimeout: HTTP_CONNECT_TIMEOUT_MS,
      readTimeout: HTTP_READ_TIMEOUT_MS,
    }),
    ATTEMPT_TIMEOUT_MS,
    'CapacitorHttp timeout',
  );
  if (resp.status < 200 || resp.status >= 300) throw new Error(`HTTP ${resp.status}`);
  const b64clean = (s: string) => s.replace(/^data:[^;]*;base64,/, '');
  const bytes = resp.data instanceof ArrayBuffer
    ? new Uint8Array(resp.data)
    : resp.data instanceof Uint8Array
      ? resp.data
      : fromBase64(b64clean(String(resp.data || '')));
  const headers = resp.headers || {};
  const ctKey = Object.keys(headers).find((k) => k.toLowerCase() === 'content-type') || '';
  const ct = String(headers[ctKey] || '').split(';')[0].trim();
  if (!isPlausibleImageBytes(bytes, ct)) throw new Error('Response is not a decodable image');
  return { bytes, contentType: ct };
}

async function fetchViaWebCors(url: string): Promise<{ bytes: Uint8Array; contentType: string }> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 12000);
  try {
    const r = await fetch(url, { mode: 'cors', credentials: 'omit', signal: ctrl.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const buf = await r.arrayBuffer();
    const bytes = new Uint8Array(buf);
    const ct = (r.headers.get('content-type') || '').split(';')[0].trim();
    if (!isPlausibleImageBytes(bytes, ct)) throw new Error('Response is not an image');
    return { bytes, contentType: ct };
  } finally {
    clearTimeout(t);
  }
}

// Byte routes on native (all CORS-immune via CapacitorHttp or CORS fetch):
// direct CapacitorHttp -> proxy via CapacitorHttp -> proxy via CORS fetch ->
// direct CORS fetch. NEVER no-cors opaque (0-byte body on native).
async function fetchImageBytes(url: string, proxyUrl: string): Promise<{ bytes: Uint8Array; contentType: string }> {
  let lastErr: any = null;
  try {
    return await fetchViaCapacitorHttp(url);
  } catch (e) { lastErr = e; }

  if (proxyUrl) {
    const proxied = viaTemplate(proxyUrl, url);
    try {
      return await fetchViaCapacitorHttp(proxied);
    } catch (e) { lastErr = e; }
    try {
      return await fetchViaWebCors(proxied);
    } catch (e) { lastErr = e; }
  }

  try {
    return await fetchViaWebCors(url);
  } catch (e) { lastErr = e; }

  throw lastErr || new Error('image fetch failed');
}

// Content-Type hint for stored files (verify uses it when building a Blob).
const fileTypes = new Map<string, string>();

function contentTypeFromUrl(url: string): string {
  const ext = url.split('?')[0].split('#')[0].split('.').pop()?.toLowerCase();
  if (ext === 'png') return 'image/png';
  if (ext === 'gif') return 'image/gif';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'avif') return 'image/avif';
  if (ext === 'svg') return 'image/svg+xml';
  return 'image/jpeg';
}

export async function cacheImagesNative(
  urls: string[],
  proxyUrl: string,
  budgetMs: number = DEFAULT_BATCH_BUDGET_MS,
): Promise<CacheImagesResult> {
  await ensureImagesDir();
  const sizes: Record<string, number> = {};
  const cached: string[] = [];
  const failed: string[] = [];
  const deadline = Date.now() + (Number(budgetMs) > 0 ? Number(budgetMs) : DEFAULT_BATCH_BUDGET_MS);
  const queue = [...new Set(urls)];
  const seen = new Set<string>();

  const worker = async () => {
    while (queue.length > 0 && Date.now() < deadline) {
      const url = queue.shift();
      if (url === undefined || seen.has(url)) continue;
      seen.add(url);
      try {
        const path = await imagePath(url);
        const existingSize = await existingFileSize(path);
        if (existingSize > 0) {
          sizes[url] = existingSize;
          cached.push(url);
          continue;
        }
        // Per-URL hard ceiling so even a bridge-level stall moves on.
        const { bytes, contentType } = await withTimeout(
          fetchImageBytes(url, proxyUrl || ''),
          ATTEMPT_TIMEOUT_MS * 2,
          'image fetch chain timeout',
        );
        try {
          await Filesystem.writeFile({
            path,
            data: toBase64(bytes), // no encoding -> base64 binary on native
            directory: Directory.Data,
            recursive: true,
          });
        } catch (writeErr) {
          // Never leave a partial/empty file behind that stat-size would
          // mistake for a cached image on a later run.
          await Filesystem.deleteFile({ path, directory: Directory.Data }).catch(() => {});
          throw writeErr;
        }
        fileTypes.set(url, contentType || contentTypeFromUrl(url));
        sizes[url] = bytes.byteLength;
        cached.push(url);
      } catch (e) {
        console.warn('[native-image-cache] cache failed:', url, e);
        failed.push(url);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(POOL, Math.max(1, queue.length)) }, worker));
  for (const u of queue) if (!seen.has(u)) failed.push(u);
  return { sizes, cached, failed };
}

export async function findImagesNative(urls: string[]): Promise<{ missing: string[]; present: string[] }> {
  const missing: string[] = [];
  const present: string[] = [];
  for (const url of urls) {
    const path = await imagePath(url);
    if ((await existingFileSize(path)) > 0) present.push(url);
    else missing.push(url);
  }
  return { missing, present };
}

async function readNativeFileBytes(path: string): Promise<Uint8Array | null> {
  const res: any = await Filesystem.readFile({ path, directory: Directory.Data });
  if (typeof res.data === 'string') return fromBase64(res.data.replace(/^data:[^;]*;base64,/, ''));
  if (res.data && typeof res.data.arrayBuffer === 'function') {
    return new Uint8Array(await res.data.arrayBuffer());
  }
  return null;
}

// Decode-verify with the REAL bytes decoded from base64 (never wrapping the
// base64 ASCII string itself in a Blob — that was the 2026-12-20 file-deletion
// bug). Undecodable files are deleted from disk so they can re-fetch cleanly.
export async function verifyImagesNative(
  urls: string[],
): Promise<{ verified: string[]; bad: string[]; sizes: Record<string, number> }> {
  const verified: string[] = [];
  const bad: string[] = [];
  const sizes: Record<string, number> = {};
  const queue = [...new Set(urls)];
  const ImageImpl = (globalThis as any).Image;

  const worker = async () => {
    while (queue.length > 0) {
      const url = queue.shift();
      if (url === undefined) break;
      const path = await imagePath(url);
      try {
        const bytes = await readNativeFileBytes(path);
        if (!bytes || bytes.byteLength === 0) {
          bad.push(url);
          continue;
        }
        const ct = fileTypes.get(url) || contentTypeFromUrl(url);
        if (!isPlausibleImageBytes(bytes, ct) || !ImageImpl) {
          // Plausible magic bytes alone suffice if Image decode isn't available.
          if (isPlausibleImageBytes(bytes, ct) && !ImageImpl) {
            verified.push(url);
            sizes[url] = bytes.byteLength;
          } else {
            bad.push(url);
            await Filesystem.deleteFile({ path, directory: Directory.Data }).catch(() => {});
          }
          continue;
        }
        const copy = new Uint8Array(bytes.length);
        copy.set(bytes);
        const blob = new Blob([copy.buffer], { type: ct });
        const objectUrl = URL.createObjectURL(blob);
        const ok = await new Promise<boolean>((resolve) => {
          let settled = false;
          const done = (v: boolean) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } };
          const timer = setTimeout(() => done(false), 10000);
          const img = new ImageImpl();
          img.onload = () => done(img.naturalWidth !== 0);
          img.onerror = () => done(false);
          img.src = objectUrl;
        });
        URL.revokeObjectURL(objectUrl);
        if (ok) {
          verified.push(url);
          sizes[url] = bytes.byteLength;
        } else {
          bad.push(url);
          await Filesystem.deleteFile({ path, directory: Directory.Data }).catch(() => {});
        }
      } catch {
        bad.push(url);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(POOL, Math.max(1, queue.length)) }, worker));
  return { verified, bad, sizes };
}

export async function pruneImagesNative(keep: string[]): Promise<number> {
  const keepNames = new Set<string>();
  const hashes = await Promise.all([...new Set(keep)].map((url) => sha256hex(url)));
  for (const h of hashes) keepNames.add(h);
  let listing;
  try {
    listing = await Filesystem.readdir({ path: IMAGES_DIR, directory: Directory.Data });
  } catch {
    return 0;
  }
  let deleted = 0;
  for (const raw of listing.files) {
    const f = typeof raw === 'string' ? { name: raw, type: 'file' } : raw;
    if (f.type === 'directory') continue;
    if (!keepNames.has(f.name)) {
      try {
        await Filesystem.deleteFile({ path: `${IMAGES_DIR}/${f.name}`, directory: Directory.Data });
        deleted++;
      } catch {
        // already gone
      }
    }
  }
  return deleted;
}

export async function deleteImagesNative(urls: string[]): Promise<number> {
  let deleted = 0;
  for (const url of urls) {
    const path = await imagePath(url);
    if ((await existingFileSize(path)) > 0) {
      try {
        await Filesystem.deleteFile({ path, directory: Directory.Data });
        deleted++;
      } catch {
        // not cached
      }
    } else {
      // Remove empty leftover files too.
      await Filesystem.deleteFile({ path, directory: Directory.Data }).catch(() => {});
    }
  }
  return deleted;
}

export async function countImagesNative(): Promise<number> {
  try {
    const listing = await Filesystem.readdir({ path: IMAGES_DIR, directory: Directory.Data });
    return listing.files.length;
  } catch {
    return 0;
  }
}

// Rewrite a remote image URL to the app-private file URL served by the local
// WebView server when cached AND non-empty; pass-through otherwise.
export async function cachedImageUrl(url: string): Promise<string> {
  if (!url || url.startsWith('data:') || url.includes('/_capacitor_file_/')) return url;
  const path = await imagePath(url);
  if ((await existingFileSize(path)) === 0) return url;
  try {
    const st = await Filesystem.getUri({ path, directory: Directory.Data });
    return Capacitor.convertFileSrc(st.uri);
  } catch {
    return url;
  }
}
