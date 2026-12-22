// Article content extraction + sanitization for offline reading.
// PURE module: the DOMParser implementation is injected by the caller
// (window.DOMParser in the app, linkedom in node tests). No other DOM access.

// Tags that are dropped silently (no placeholder — they carry no article meaning here)
const DROP_ALWAYS = ['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'FORM', 'INPUT', 'BUTTON', 'SELECT', 'TEXTAREA', 'LINK', 'META'];
// Page-chrome tags dropped only when extracting from a full page (not from feed-provided content)
const DROP_PAGE_CHROME = ['NAV', 'FOOTER', 'ASIDE', 'HEADER'];
// Tags replaced by an explicit "not cached for offline reading" placeholder
const OMIT_WITH_PLACEHOLDER = {
  IFRAME: 'Embedded content',
  EMBED: 'Embedded content',
  OBJECT: 'Embedded content',
  VIDEO: 'Media',
  AUDIO: 'Media',
  CANVAS: 'Interactive graphic',
};

const URL_ATTRS = ['href', 'src', 'poster', 'data-src', 'data-srcset', 'srcset'];

// Element(s) that mark "the rest of this article is behind a paywall". The
// first one is replaced by a notice; extras (redundant CTAs) are removed.
// Deliberately NOT here: Substack `.subscription-widget` / `[data-portal]` —
// free posts carry those as ordinary subscribe boxes at the end of FULL
// content, and flagging them would claim truncation that didn't happen.
const PAYWALL_SELECTORS = [
  '.gh-post-upgrade-cta',
  '.post-upgrade-cta',
  '.paywall',
  '[class*="paywall"]',
].join(',');

function absolutize(url, base) {
  try {
    return new URL(url, base).href;
  } catch {
    return url;
  }
}

// Spec-compliant srcset splitting. The naive `value.split(',')` corrupts URLs
// that contain unencoded commas — Substack's image CDN signs its URLs with
// segments like `f_auto,q_auto:good,fl_progressive:steep`, so every candidate
// was truncated into a bogus URL, the browser picked it, and the image 404'd.
// Per the HTML spec a candidate's URL runs up to the next WHITESPACE (commas
// inside the URL are legal); descriptors follow, comma-separated.
// Returns [{ url, descriptors }].
export function parseSrcsetEntries(value) {
  const entries = [];
  const s = String(value || '');
  let i = 0;
  while (i < s.length) {
    while (i < s.length && /[\s,]/.test(s[i])) i++;
    if (i >= s.length) break;
    let url = '';
    while (i < s.length && !/\s/.test(s[i])) { url += s[i]; i++; }
    if (url.endsWith(',')) {
      // "url," — no descriptors for this candidate
      url = url.slice(0, -1);
      if (url) entries.push({ url, descriptors: '' });
      continue;
    }
    entries.push({ url, descriptors: '' });
    while (i < s.length && /\s/.test(s[i])) i++;
    let desc = '';
    while (i < s.length && s[i] !== ',') { desc += s[i]; i++; }
    if (i < s.length && s[i] === ',') i++;
    entries[entries.length - 1].descriptors = desc.trim();
  }
  return entries.filter((e) => e.url);
}

// Keep at most `max` candidates per srcset — the ones with the largest
// descriptors (width in px for `w`, density*1000 for `x`). The offline cache
// budget is 30 URLs/article, and the browser must find the candidate IT picks
// in the cache or the image breaks offline; slimming to the largest one or two
// variants guarantees that while keeping every image well under the cap.
function slimSrcsetEntries(entries, max = 2) {
  if (entries.length <= max) return entries;
  const weight = (e) => {
    const m = /(\d+)w$/.exec(e.descriptors);
    if (m) return parseInt(m[1], 10);
    const x = /([\d.]+)x$/.exec(e.descriptors);
    if (x) return parseFloat(x[1]) * 1000;
    return 0;
  };
  const ranked = entries.map((e, idx) => ({ e, idx, w: weight(e) }));
  const kept = ranked.sort((a, b) => b.w - a.w || a.idx - b.idx).slice(0, max);
  return kept.sort((a, b) => a.idx - b.idx).map((k) => k.e);
}

function serializeSrcset(entries) {
  return entries
    .map((e) => (e.descriptors ? `${e.url} ${e.descriptors}` : e.url))
    .join(', ');
}

function absolutizeSrcset(value, base) {
  const entries = parseSrcsetEntries(value).map((e) => ({ ...e, url: absolutize(e.url, base) }));
  return serializeSrcset(slimSrcsetEntries(entries));
}

// Raw image URLs (not article links): lightbox-style anchors that Substack
// and others wrap images in. Tapping one would launch the full-size image in a
// browser tab — unwrap the anchor, keep the image.
function isImageUrl(u) {
  return /\.(png|jpe?g|gif|webp|avif|bmp|svg)([?#]|$)/i.test(u);
}

function isHttpUrl(u) {
  return /^https?:\/\//i.test(u);
}

// Serialize an <img>/<source>/<video> element's image-bearing URLs after absolutizing.
function collectImageUrlsFrom(root) {
  const urls = [];
  const push = (u) => { if (u && isHttpUrl(u) && !urls.includes(u)) urls.push(u); };
  const all = root.querySelectorAll('img[src], img[srcset], source[srcset], source[src], video[poster], audio[poster]');
  for (const el of all) {
    const src = el.getAttribute('src');
    if (src) push(absolutize(src, el.baseURI || ''));
    const srcset = el.getAttribute('srcset');
    if (srcset) {
      for (const entry of parseSrcsetEntries(srcset)) push(absolutize(entry.url, el.baseURI || ''));
    }
    const poster = el.getAttribute('poster');
    if (poster) push(absolutize(poster, el.baseURI || ''));
  }
  return urls;
}

// The shared pass: mutates `root` in place. Returns { imageUrls, omitted }.
// ORDER MATTERS: URLs must be absolutized and image URLs collected BEFORE
// placeholder replacement (a <video poster> is replaced by a div — collect its
// poster first) and before dropping tags.
function sanitizeNode(root, baseUrl, { dropPageChrome }) {
  let omitted = 0;
  const doc = root.ownerDocument || root;

  // Promote lazy-load attributes before URL handling
  for (const img of [...root.querySelectorAll('img')]) {
    if (!img.getAttribute('src') && img.getAttribute('data-src')) {
      img.setAttribute('src', img.getAttribute('data-src'));
    }
    if (!img.getAttribute('srcset') && img.getAttribute('data-srcset')) {
      img.setAttribute('srcset', img.getAttribute('data-srcset'));
    }
  }

  // Absolutize URL attributes + strip dangerous/annoying attributes
  const all = [root, ...root.querySelectorAll('*')];
  for (const el of all) {
    if (!el.getAttribute) continue;
    for (const attr of URL_ATTRS) {
      const v = el.getAttribute(attr);
      if (!v || v.startsWith('data:')) continue;
      if (attr === 'srcset' || attr === 'data-srcset') {
        el.setAttribute(attr === 'data-srcset' ? 'srcset' : attr, absolutizeSrcset(v, baseUrl));
        if (attr === 'data-srcset') el.removeAttribute('data-srcset');
      } else {
        el.setAttribute(attr, absolutize(v, baseUrl));
      }
    }
    for (const attr of [...(el.getAttributeNames ? el.getAttributeNames() : [])]) {
      const lower = attr.toLowerCase();
      if (lower.startsWith('on') || lower === 'style' || lower === 'srcdoc') el.removeAttribute(attr);
    }
    if (el.tagName === 'A') {
      const href = el.getAttribute('href') || '';
      if (href.toLowerCase().startsWith('javascript:')) el.setAttribute('href', '#');
      else if (isHttpUrl(href) && isImageUrl(href)) {
        // Image wrapped in a lightbox link (Substack's .image-link and the
        // like): unwrapping keeps taps from launching a browser tab.
        el.replaceWith(...[...el.childNodes]);
      }
      else if (isHttpUrl(href)) { el.setAttribute('target', '_blank'); el.setAttribute('rel', 'noopener noreferrer'); }
    }
    if (el.tagName === 'IMG') {
      el.setAttribute('loading', 'lazy');
      el.setAttribute('decoding', 'async');
      // Per thai-rpg lesson #9: do NOT add crossorigin — article images are
      // fetched no-cors so the SW can cache the opaque response for offline use.
    }
  }

  const imageUrls = collectImageUrlsFrom(root);

  // Paywall markers (Ghost's .gh-post-upgrade-cta is an <aside> — handle it
  // BEFORE the page-chrome drop swallows it). Replace the first with an
  // explicit notice; drop redundant copies of the CTA.
  let paywalled = false;
  for (const el of [...root.querySelectorAll(PAYWALL_SELECTORS)]) {
    if (!paywalled) {
      const ph = doc.createElement('div');
      ph.setAttribute('class', 'freeder-paywall-notice');
      ph.textContent = 'Part of this article is behind a paywall — only the preview was downloaded.';
      el.replaceWith(ph);
      paywalled = true;
    } else {
      el.remove();
    }
  }

  for (const tag of DROP_ALWAYS) {
    for (const el of [...root.querySelectorAll(tag)]) el.remove();
  }
  if (dropPageChrome) {
    for (const tag of DROP_PAGE_CHROME) {
      for (const el of [...root.querySelectorAll(tag)]) el.remove();
    }
  }

  for (const [tag, label] of Object.entries(OMIT_WITH_PLACEHOLDER)) {
    for (const el of [...root.querySelectorAll(tag)]) {
      const ph = doc.createElement('div');
      ph.setAttribute('class', 'freeder-omitted');
      ph.setAttribute('data-freeder-omitted', tag.toLowerCase());
      ph.textContent = `${label} — not cached for offline reading`;
      el.replaceWith(ph);
      omitted++;
    }
  }

  return { imageUrls, omitted, paywalled };
}

function parse(html, mime, DOMParserImpl) {
  return new DOMParserImpl().parseFromString(html, mime);
}

// Scan already-stored HTML for image-bearing URLs (img/srcset, source, video
// poster, lazy data-*) without sanitizing it again.
export function collectImageUrlsFromHTML(html, baseUrl, DOMParserImpl) {
  if (!html) return [];
  const doc = parse(`<div id="freeder-scan">${html}</div>`, 'text/html', DOMParserImpl);
  const root = doc.getElementById('freeder-scan') || doc.body || doc.documentElement;
  const urls = [];
  const push = (u) => { if (u && isHttpUrl(u) && !urls.includes(u)) urls.push(u); };
  const els = root.querySelectorAll('img, source, video, audio');
  for (const el of els) {
    const src = el.getAttribute('src') || el.getAttribute('data-src');
    if (src && !src.startsWith('data:')) push(absolutize(src, baseUrl));
    const srcset = el.getAttribute('srcset') || el.getAttribute('data-srcset');
    if (srcset) {
      for (const entry of parseSrcsetEntries(srcset)) {
        if (!entry.url.startsWith('data:')) push(absolutize(entry.url, baseUrl));
      }
    }
    const poster = el.getAttribute('poster');
    if (poster) push(absolutize(poster, baseUrl));
  }
  return urls;
}

// Primary-src-first image URL collection for prefetch (2026-12-21 bug #1):
// an <img> carries `src` PLUS srcset variants — if we interleave them per
// element and slice to a cap, the tail images lose even their primary `src`
// while earlier images consume 3 slots each. Collect every <img>'s primary
// src FIRST, then srcset/source/poster URLs, so the rendered default image
// of EVERY image in the article is cached before any variant is skipped.
export function collectPrimaryFirstImageUrls(html, baseUrl, DOMParserImpl) {
  if (!html) return [];
  const doc = parse(`<div id="freeder-scan">${html}</div>`, 'text/html', DOMParserImpl);
  const root = doc.getElementById('freeder-scan') || doc.body || doc.documentElement;
  const primary = [];
  const secondary = [];
  const push = (arr, u) => {
    if (u && isHttpUrl(u) && !primary.includes(u) && !secondary.includes(u)) arr.push(u);
  };
  const els = root.querySelectorAll('img, source, video, audio');
  for (const el of els) {
    if (el.tagName === 'IMG') {
      const src = el.getAttribute('src') || el.getAttribute('data-src');
      if (src && !src.startsWith('data:')) push(primary, absolutize(src, baseUrl));
    } else if (el.tagName === 'SOURCE') {
      const src = el.getAttribute('src');
      if (src && !src.startsWith('data:')) push(secondary, absolutize(src, baseUrl));
    }
    const srcset = el.getAttribute('srcset') || el.getAttribute('data-srcset');
    if (srcset) {
      for (const entry of parseSrcsetEntries(srcset)) {
        if (!entry.url.startsWith('data:')) push(secondary, absolutize(entry.url, baseUrl));
      }
    }
    const poster = el.getAttribute('poster');
    if (poster) push(secondary, absolutize(poster, baseUrl));
  }
  return [...primary, ...secondary];
}

// Sanitize feed-provided HTML (description / content:encoded). Keeps the markup
// structure; only drops/replaces what can't work offline.
export function sanitizeArticleHTML(html, baseUrl, DOMParserImpl) {
  const doc = parse(`<div id="freeder-content">${html || ''}</div>`, 'text/html', DOMParserImpl);
  const root = doc.getElementById('freeder-content') || doc.body || doc.documentElement;
  const { imageUrls, omitted } = sanitizeNode(root, baseUrl, { dropPageChrome: false });
  return { html: root.innerHTML, imageUrls, omitted };
}

// Extract the article body from a full HTML page, then sanitize it.
const CONTENT_SELECTORS = [
  'article',
  '[itemprop="articleBody"]',
  '.entry-content',
  '.post-content',
  '.article-content',
  '.entry',
  '.post',
  '#content',
  '.content',
  'main',
];

export function extractArticleHTML(pageHtml, pageUrl, DOMParserImpl) {
  const doc = parse(pageHtml || '', 'text/html', DOMParserImpl);
  const body = doc.body || doc.documentElement;
  let best = null;
  for (const sel of CONTENT_SELECTORS) {
    const el = body.querySelector(sel);
    if (el && el.textContent.trim().length >= 200) { best = el; break; }
  }
  if (!best) best = body;

  const clone = best.cloneNode(true);
  // The clone is detached; give it a document context by re-parsing its markup
  const holder = parse(`<div id="freeder-content">${clone.innerHTML || clone.textContent || ''}</div>`, 'text/html', DOMParserImpl);
  const root = holder.getElementById('freeder-content');

  // Paywalled article whose preview contains no article image: inject the
  // page's og:image as a featured figure BEFORE sanitizing so its URL lands
  // in imageUrls and gets cached — otherwise the article shows no trace of
  // the missing image (the "Chart of the Day" class of bug). Gravatar
  // avatars count as chrome, not article images: every Ghost preview carries
  // one and it must not defeat the heuristic.
  const hasArticleImg = !!root.querySelector('img:not([src*="gravatar.com/avatar/"])');
  if (root.querySelector(PAYWALL_SELECTORS) && !hasArticleImg) {
    const meta = doc.querySelector('meta[property="og:image"], meta[name="twitter:image"], meta[property="og:image:url"]');
    const og = meta ? absolutize(meta.getAttribute('content') || '', pageUrl) : '';
    if (og && isHttpUrl(og)) {
      const fig = holder.createElement('figure');
      fig.setAttribute('class', 'freeder-featured');
      const im = holder.createElement('img');
      im.setAttribute('src', og);
      im.setAttribute('alt', '');
      fig.appendChild(im);
      root.insertBefore(fig, root.firstChild || null);
    }
  }

  const { imageUrls, omitted, paywalled } = sanitizeNode(root, pageUrl, { dropPageChrome: true });
  return { html: root.innerHTML, imageUrls, omitted, paywalled };
}
