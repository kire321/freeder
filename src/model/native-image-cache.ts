// Native image cache — app-private file storage replacing the Cache API.
//
// Drop-in native twin of sw-client.ts's image functions, behind the SAME
// exported names, so sync.ts and Store.tsx need no changes. The December
// 2026 quota discipline ports verbatim:
//   - opt-in writes only (these functions are the only writers)
//   - CORS-first fetch (direct -> configured proxy -> opaque last resort),
//     opaque responses charged a flat 8MB in accounting
//   - measured byte sizes drive the budget (no navigator.storage.estimate)
//   - decode-verification with verifiedImages stamps (SMBC corruption fix)
//   - keep-set pruning against meta.keepUrls
//   - newest-first eviction order is sync.ts's job (unchanged)
//
// Storage: Directory.Data/images/<sha256(url)> — files the system cleaner
// cannot evict. Serving: the app rewrites cached URLs through
// Capacitor.convertFileSrc() (see cachedImageUrl below).

import { Capacitor } from '@capacitor/core';
import { Filesystem, Directory } from '@capacitor/filesystem';

const IMAGES_DIR = 'freeder-images';
// December 2026 lesson: an opaque CacheStorage entry cost 3.6–10.5MB of
// quota padding. Files have no padding, but the accounting convention
// (flat 8MB charge) is kept so budget math in sync.ts behaves identically.
export const OPAQUE_CHARGE_BYTES = 8 * 1024 * 1024;

export interface CacheImagesResult {
  sizes: Record<string, number>; // url -> measured (or charged) bytes
  cached: string[];
  failed: string[];
}

async function sha256hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

function imagePath(_url: string, hashPromise: Promise<string>): Promise<string> {
  return hashPromise.then((h) => `${IMAGES_DIR}/${h}`);
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await Filesystem.stat({ path, directory: Directory.Data });
    return true;
  } catch {
    return false;
  }
}

// Cache `urls`, one at a time (parallel bursts of big binary writes on a
// phone invite truncated files under pressure). Returns measured sizes so
// sync.ts's budget accounting works exactly as it did with the SW.
export async function cacheImagesNative(urls: string[], proxyUrl: string): Promise<CacheImagesResult> {
  await Filesystem.mkdir({ path: IMAGES_DIR, directory: Directory.Data, recursive: true });
  const sizes: Record<string, number> = {};
  const cached: string[] = [];
  const failed: string[] = [];

  for (const url of urls) {
    const path = await imagePath(url, sha256hex(url));
    if (await fileExists(path)) {
      try {
        const st = await Filesystem.stat({ path, directory: Directory.Data });
        sizes[url] = st.size;
        cached.push(url);
        continue;
      } catch {
        // stat raced a prune — fall through to fetch
      }
    }
    try {
      let resp = await fetchWithCorsFirst(url, proxyUrl);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const opaque = resp.type === 'opaque';
      const buf = await resp.arrayBuffer();
      await Filesystem.writeFile({
        path,
        data: new Blob([buf], { type: contentTypeOf(url, resp) }),
        directory: Directory.Data,
        recursive: false,
      });
      sizes[url] = opaque ? OPAQUE_CHARGE_BYTES : buf.byteLength;
      cached.push(url);
    } catch (e) {
      console.warn('[native-image-cache] cache failed:', url, e);
      failed.push(url);
    }
  }
  return { sizes, cached, failed };
}

// CORS-first chain, ported from sync.ts's fetchTextViaProxyChain but reading
// bytes. direct (cors) -> proxy template ({url}) -> opaque no-cors last.
async function fetchWithCorsFirst(url: string, proxyUrl: string): Promise<Response> {
  try {
    const direct = await fetch(url, { mode: 'cors', signal: AbortSignal.timeout(15000) });
    if (direct.ok) return direct;
  } catch {
    // fall through to proxy
  }
  if (proxyUrl) {
    const proxied = await fetch(proxyUrl.replace('{url}', encodeURIComponent(url)), {
      mode: 'cors',
      signal: AbortSignal.timeout(15000),
    });
    if (proxied.ok) return proxied;
  }
  // Last resort: opaque. Displayable in <img>, charged 8MB in accounting.
  return fetch(url, { mode: 'no-cors', signal: AbortSignal.timeout(15000) });
}

function contentTypeOf(url: string, resp: Response): string {
  const fromHeaders = resp.headers.get('content-type');
  if (fromHeaders) return fromHeaders;
  const ext = url.split('?')[0].split('.').pop()?.toLowerCase();
  if (ext === 'png') return 'image/png';
  if (ext === 'gif') return 'image/gif';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'avif') return 'image/avif';
  return 'image/jpeg';
}

// Which of `urls` are present in the file cache? Membership only — decode
// verification is a separate pass (same split as the SW implementation).
export async function findImagesNative(urls: string[]): Promise<{ missing: string[]; present: string[] }> {
  const missing: string[] = [];
  const present: string[] = [];
  for (const url of urls) {
    const path = await imagePath(url, sha256hex(url));
    if (await fileExists(path)) present.push(url);
    else missing.push(url);
  }
  return { missing, present };
}

// Decode-verify (SMBC corruption self-heal, 2026-12-08): a 200 response is
// not a decodable image. In the browser the SW read opaque bodies with
// createImageBitmap; here we hold the bytes, so a plain Image decode works
// for every entry including formerly-opaque ones.
export async function verifyImagesNative(urls: string[]): Promise<{ verified: string[]; bad: string[] }> {
  const verified: string[] = [];
  const bad: string[] = [];
  for (const url of urls) {
    const path = await imagePath(url, sha256hex(url));
    try {
      const res = await Filesystem.readFile({ path, directory: Directory.Data });
      const blob = typeof res.data === 'string'
        ? new Blob([res.data])
        : res.data;
      const objectUrl = URL.createObjectURL(blob.type ? blob : new Blob([blob], { type: contentTypeOf(url, new Response()) }));
      const ok = await new Promise<boolean>((resolve) => {
        const img = new Image();
        img.onload = () => resolve(true);
        img.onerror = () => resolve(false);
        img.src = objectUrl;
      });
      URL.revokeObjectURL(objectUrl);
      (ok ? verified : bad).push(url);
      if (!ok) await Filesystem.deleteFile({ path, directory: Directory.Data }).catch(() => {});
    } catch {
      bad.push(url);
    }
  }
  return { verified, bad };
}

// Keep-set prune: delete every cached image whose url is NOT in `keep`.
// Returns the number of deleted files (Store logs it, same as the SW path).
export async function pruneImagesNative(keep: string[]): Promise<number> {
  const keepHashes = new Set<string>();
  for (const url of keep) keepHashes.add(await sha256hex(url));
  let listing;
  try {
    listing = await Filesystem.readdir({ path: IMAGES_DIR, directory: Directory.Data });
  } catch {
    return 0;
  }
  let deleted = 0;
  for (const raw of listing.files) {
    const f = typeof raw === 'string' ? { name: raw } : raw;
    if (!keepHashes.has(f.name)) {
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

// Exact-URL deletion (oldest-first quota eviction in sync.ts).
export async function deleteImagesNative(urls: string[]): Promise<number> {
  let deleted = 0;
  for (const url of urls) {
    const path = await imagePath(url, sha256hex(url));
    try {
      await Filesystem.deleteFile({ path, directory: Directory.Data });
      deleted++;
    } catch {
      // not cached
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

// Rewrite a remote image URL to a served file URL when cached; pass-through
// otherwise. Used by the view layer in the native build.
export async function cachedImageUrl(url: string): Promise<string> {
  const path = await imagePath(url, sha256hex(url));
  if (!(await fileExists(path))) return url;
  try {
    const st = await Filesystem.getUri({ path, directory: Directory.Data });
    return Capacitor.convertFileSrc(st.uri);
  } catch {
    return url;
  }
}
