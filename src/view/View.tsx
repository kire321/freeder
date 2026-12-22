// View — pure render of getProps + handler callbacks. Tablet-first (Galaxy Tab):
// portrait = vertical card column, landscape = horizontal card shelf.
// Read is marked EXPLICITLY: swipe across the scroll axis, long-press menu,
// or the check button. Opening/reading an article never marks it read.

import React, { useRef, useState, useEffect, memo } from 'react';
import {
  Menu, RefreshCw, Eye, EyeOff, Check, Trash2, ArrowLeft, X, Mail,
  Upload, Download, Plus, Rss, Image as ImageIcon, BookOpen, HardDrive, AlertTriangle, Clock, Ban,
} from 'lucide-react';
import { parseSrcsetEntries } from '../shared/article-extract.js';

// ---------------------------------------------------------------- helpers

function formatBytes(n: number | null): string {
  if (n == null) return '';
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function timeAgo(ts: number | null): string {
  if (!ts) return '';
  const d = Date.now() - ts;
  const m = Math.floor(d / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const days = Math.floor(h / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(ts).toLocaleDateString();
}

function articleDate(ts: number | null): string {
  if (!ts) return '';
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

// ---------------------------------------------------------------- cards

const SWIPE_THRESHOLD = 64;

// Capacitor migration: upgrade a remote image URL to the app-private cached
// file URL (served by Capacitor's built-in local server via convertFileSrc)
// when the image is in the file cache. Browser build: identity, no-op.
function useNativeCachedSrc(src: string | undefined, isNative: boolean) {
  const [url, setUrl] = useState(src);
  useEffect(() => {
    setUrl(src);
    if (!isNative || !src) return;
    let cancelled = false;
    (async () => {
      try {
        const { cachedImageUrl } = await import('../model/native-image-cache.js');
        const u = await cachedImageUrl(src);
        if (!cancelled && u !== src) setUrl(u);
      } catch {
        // keep the remote src
      }
    })();
    return () => { cancelled = true; };
  }, [src, isNative]);
  return url;
}

function ArticleCard({ article, isLandscape, isNative, handler }: any) {
  const thumb = useNativeCachedSrc(article.thumb, !!isNative);
  const ref = useRef<HTMLDivElement>(null);
  const start = useRef<{ x: number; y: number; t: number; moved: boolean } | null>(null);
  const lpTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [drag, setDrag] = useState<{ dx: number; dy: number } | null>(null);
  const longPressed = useRef(false);

  const axis = (e: any) => {
    const s = start.current;
    if (!s) return;
    const dx = e.touches[0].clientX - s.x;
    const dy = e.touches[0].clientY - s.y;
    if (!s.moved && Math.hypot(dx, dy) > 12) {
      s.moved = true;
      if (lpTimer.current) clearTimeout(lpTimer.current);
    }
    setDrag({ dx, dy });
  };

  const onTouchStart = (e: React.TouchEvent) => {
    const t = e.touches[0];
    start.current = { x: t.clientX, y: t.clientY, t: Date.now(), moved: false };
    longPressed.current = false;
    lpTimer.current = setTimeout(() => {
      longPressed.current = true;
      if (navigator.vibrate) navigator.vibrate(20);
      handler('onLongPressArticle', article.id);
    }, 500);
  };

  const onTouchCancel = () => {
    if (lpTimer.current) clearTimeout(lpTimer.current);
    start.current = null;
    setDrag(null);
  };

  const onTouchEnd = (e: React.TouchEvent) => {
    if (lpTimer.current) clearTimeout(lpTimer.current);
    const s = start.current;
    start.current = null;
    setDrag(null);
    if (!s) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - s.x;
    const dy = t.clientY - s.y;
    const dt = Date.now() - s.t;
    if (longPressed.current) return;
    if (!s.moved && dt < 500 && Math.hypot(dx, dy) < 12) {
      handler('onOpenArticle', article.id); // tap — does NOT mark read
      return;
    }
    // Swipe across the scroll axis TOGGLES read (portrait: horizontal;
    // landscape: vertical). 2026-12-09: swiping a read card marks it unread
    // — the gesture is a toggle, same as the check button.
    if (isLandscape) {
      if (Math.abs(dy) > SWIPE_THRESHOLD && Math.abs(dy) > Math.abs(dx)) {
        handler('onMarkArticleRead', article.id, !article.read);
      }
    } else if (Math.abs(dx) > SWIPE_THRESHOLD && Math.abs(dx) > Math.abs(dy)) {
      handler('onMarkArticleRead', article.id, !article.read);
    }
  };

  // Feedback: slide the card along the mark-read axis while dragging
  const style: React.CSSProperties = {};
  if (drag && start.current?.moved) {
    if (isLandscape) {
      if (Math.abs(drag.dy) > Math.abs(drag.dx)) style.transform = `translateY(${drag.dy * 0.5}px)`;
    } else if (Math.abs(drag.dx) > Math.abs(drag.dy)) {
      style.transform = `translateX(${drag.dx * 0.5}px)`;
    }
  }

  return (
    <div
      ref={ref}
      className={`article-card group ${article.read ? 'is-read' : ''}`}
      style={style}
      data-testid="article-card"
      data-article-id={article.id}
      onTouchStart={onTouchStart}
      onTouchMove={axis}
      onTouchEnd={onTouchEnd}
      onTouchCancel={onTouchCancel}
      onClick={() => handler('onOpenArticle', article.id)}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => { if (e.key === 'Enter') handler('onOpenArticle', article.id); }}
    >
      {article.imageCount > 0 && article.thumb && (
        <div className="card-thumb">
          <img src={thumb} alt="" loading="lazy" decoding="async"
            onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }} />
        </div>
      )}
      <div className="card-body">
        <div className="card-meta">
          <span className="card-feed">{article.feedTitle}</span>
          {article.read && <span className="read-chip">Read</span>}
        </div>
        <h3 className="card-title">{article.title}</h3>
        <p className="card-excerpt">{article.excerpt}</p>
        <div className="card-footer">
          <span>{articleDate(article.publishedAt)}</span>
          <DlChip state={article.dlState} />
          {!article.hasContent && <span className="summary-chip">Summary only</span>}
          <button
            className="markread-btn"
            aria-label="Mark as read"
            data-testid="card-mark-read"
            onClick={(e) => { e.stopPropagation(); handler('onMarkArticleRead', article.id, !article.read); }}
          >
            <Check size={16} />
          </button>
        </div>
      </div>
    </div>
  );
}

// Memoized: the Store re-renders on every state change, and with hundreds of
// cards each re-render used to rebuild every card. getProps caches each
// article's view object per record version, so unchanged cards get identical
// props and skip re-rendering (2026-12-09 list-performance fix). Drag
// feedback is local state — unaffected by memo.
const ArticleCardMemo = memo(ArticleCard);

// Download-state chip (issue #4 — AntennaPod-style). 'none' deliberately
// shows nothing: absence of a chip means "not scheduled for download".
function DlChip({ state }: { state: string }) {
  if (state === 'offline') {
    return <span className="dl-chip dl-offline" data-testid="dl-offline" title="Available offline"><HardDrive size={13} /></span>;
  }
  if (state === 'pending') {
    return <span className="dl-chip dl-pending" data-testid="dl-pending" title="Download pending"><Clock size={13} /></span>;
  }
  if (state === 'in-progress') {
    return <span className="dl-chip dl-pending" data-testid="dl-in-progress" title="Downloading…"><RefreshCw size={13} className="spin" /></span>;
  }
  if (state === 'failed') {
    return <span className="dl-chip dl-failed" data-testid="dl-failed" title="Download failed"><AlertTriangle size={13} /></span>;
  }
  return null;
}

function NoticeCard({ notice, handler }: any) {
  return (
    <div className={`notice-card notice-${notice.kind}`} data-testid="notice-card" data-kind={notice.kind}>
      <div className="notice-icon"><Rss size={18} /></div>
      <div className="notice-body">
        <div className="notice-title">{notice.feedTitle}</div>
        <div className="notice-msg">{notice.message}</div>
      </div>
      <button
        className="notice-delete"
        data-testid="notice-delete"
        aria-label={`Delete feed ${notice.feedTitle}`}
        onClick={() => handler('onDeleteFeed', notice.feedId)}
      >
        <Trash2 size={16} /> Delete
      </button>
    </div>
  );
}

// ---------------------------------------------------------------- article view

function ArticleView({ article, isNative, handler }: any) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const restoringRef = useRef(false);
  const lastYRef = useRef(0);
  const lastSaveRef = useRef(0);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const articleId = article?.id;

  // Unified native image rewrite + broken-image placeholders (2026-12-21):
  //   - Rewrite src AND srcset AND <picture><source srcset> — changing src
  //     alone was ignored by the browser whenever srcset (or a <source>)
  //     remained, so the WebView kept requesting the REMOTE variant even when
  //     the local file was cached (bug #1 random missing images on native).
  //   - Keep only locally-cached srcset candidates (or remove srcset so the
  //     cached local `src` is used); remove <source> elements that have no
  //     cached candidates so they cannot override the rewritten <img src>.
  //   - Attach placeholder checks ONLY AFTER the async local rewrite finishes
  //     (previously placeholders ran at mount before cachedImageUrl resolved
  //     and could replace an image that was about to be rewritten to disk).
  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    let cancelled = false;
    const cleanups: Array<() => void> = [];

    const fix = (img: HTMLImageElement) => {
      if (!img.isConnected || img.dataset.frMissing) return;
      img.dataset.frMissing = '1';
      const ph = document.createElement('div');
      ph.className = 'freeder-img-missing';
      ph.setAttribute('data-testid', 'img-missing');
      ph.textContent = 'Image not available offline';
      img.replaceWith(ph);
    };
    const attachPlaceholders = () => {
      if (cancelled || !bodyRef.current) return;
      el.querySelectorAll('img').forEach((img) => {
        if ((img as HTMLImageElement).dataset.frMissing) return;
        if (img.complete && img.naturalWidth === 0) fix(img as HTMLImageElement);
        else {
          const onErr = () => fix(img as HTMLImageElement);
          img.addEventListener('error', onErr, { once: true });
          cleanups.push(() => img.removeEventListener('error', onErr));
        }
      });
    };

    (async () => {
      if (isNative) {
        const { cachedImageUrl } = await import('../model/native-image-cache.js');
        if (cancelled) return;
        const isLocal = (u: string, orig: string) => !!u && u !== orig && u.includes('_capacitor_file_');
        const serialize = (entries: any[]) => entries
          .map((m) => (m.descriptors ? `${m.local} ${m.descriptors}` : m.local)).join(', ');

        await Promise.all(Array.from(el.querySelectorAll('source[srcset]')).map(async (node) => {
          const source = node as HTMLSourceElement;
          const entries = parseSrcsetEntries(source.getAttribute('srcset') || '');
          const mapped = await Promise.all(entries.map(async (e) => ({ ...e, local: await cachedImageUrl(e.url) })));
          if (cancelled) return;
          const kept = mapped.filter((m) => isLocal(m.local, m.url));
          if (kept.length > 0) source.setAttribute('srcset', serialize(kept));
          else source.remove();
        }));
        await Promise.all(Array.from(el.querySelectorAll('img')).map(async (node) => {
          const img = node as HTMLImageElement;
          if (cancelled) return;
          const origSrc = img.getAttribute('src') || '';
          img.dataset.frOrigSrc = origSrc;
          const srcsetAttr = img.getAttribute('srcset');
          const cachedSrcP = origSrc ? cachedImageUrl(origSrc) : Promise.resolve('');
          const mappedSrcsetP = srcsetAttr
            ? Promise.all(parseSrcsetEntries(srcsetAttr).map(async (e) => ({ ...e, local: await cachedImageUrl(e.url) })))
            : Promise.resolve([]);
          const [cachedSrc, mappedSrcset] = await Promise.all([cachedSrcP, mappedSrcsetP]);
          if (cancelled) return;
          const srcIsLocal = isLocal(cachedSrc, origSrc);
          const keptEntries = mappedSrcset.filter((m) => isLocal(m.local, m.url));
          if (srcIsLocal) img.setAttribute('src', cachedSrc);
          if (srcsetAttr) {
            if (keptEntries.length > 0) {
              img.setAttribute('srcset', serialize(keptEntries));
              if (!srcIsLocal) img.setAttribute('src', keptEntries[0].local);
            } else {
              // No cached srcset candidate: dropping srcset makes the browser
              // fall back to the (local, cached) src we just set instead of
              // fetching a remote srcset URL offline.
              img.removeAttribute('srcset');
            }
          }
        }));
      }
      attachPlaceholders();
    })().catch((e) => {
      console.warn('[ArticleView] image rewrite/placeholder pass error:', e);
      attachPlaceholders();
    });

    return () => { cancelled = true; cleanups.forEach((fn) => fn()); };
  }, [articleId, article?.contentHTML, article?.summaryHTML, isNative]);

  // Backlog item 2 (2026-12-05): while reading, the header slides away on
  // scroll-down (full-screen reading) and returns on scroll-up. Direction is
  // read off .article-scroll's own scrollTop with a small dead zone so rubber-
  // banding doesn't flicker the header; at the very top it is always shown.
  const [hdrHidden, setHdrHidden] = useState(false);
  const lastScrollY = useRef(0);
  useEffect(() => {
    setHdrHidden(false);
    lastScrollY.current = 0;
    lastYRef.current = article?.scrollPos || 0;
  }, [article?.id]);

  // Feature #4 (2026-12-21): restore the saved reading position when opening
  // an article (including after an app restart) and persist it while reading
  // and on exit. Deps deliberately keyed on articleId ONLY so incoming scroll
  // saves never yank the reader mid-scroll.
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller || !articleId) return;
    const target = Math.max(0, Number(article?.scrollPos) || 0);
    let userTouched = false;
    let appliedOnce = false;
    let lastSetY = target;
    restoringRef.current = true;
    const applyPos = () => {
      if (userTouched || !scrollerRef.current) return;
      // Late layout retries must never yank a reader back when they have
      // already scrolled somewhere else since our last restore write.
      if (appliedOnce && Math.abs(scrollerRef.current.scrollTop - lastSetY) > 2) {
        userTouched = true;
        restoringRef.current = false;
        return;
      }
      restoringRef.current = true;
      scrollerRef.current.scrollTop = target;
      // Track the ACTUAL post-write scrollTop (can be clamped if content has
      // not finished laying out yet) so retries retry instead of aborting.
      lastSetY = scrollerRef.current.scrollTop;
      appliedOnce = true;
      lastYRef.current = target;
      lastScrollY.current = target;
    };
    applyPos();
    const raf = requestAnimationFrame(() => { applyPos(); });
    const t1 = setTimeout(applyPos, 150);
    const t2 = setTimeout(() => { applyPos(); restoringRef.current = false; }, 600);
    const onUserInput = () => { userTouched = true; restoringRef.current = false; };
    scroller.addEventListener('touchstart', onUserInput, { passive: true });
    scroller.addEventListener('wheel', onUserInput, { passive: true });
    scroller.addEventListener('mousedown', onUserInput, { passive: true });
    window.addEventListener('keydown', onUserInput);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(t1);
      clearTimeout(t2);
      restoringRef.current = false;
      scroller.removeEventListener('touchstart', onUserInput);
      scroller.removeEventListener('wheel', onUserInput);
      scroller.removeEventListener('mousedown', onUserInput);
      window.removeEventListener('keydown', onUserInput);
      if (saveTimerRef.current) { clearTimeout(saveTimerRef.current); saveTimerRef.current = null; }
      handler('onSaveArticleScroll', articleId, lastYRef.current);
    };
  }, [articleId]);

  const onArticleScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const y = e.currentTarget.scrollTop;
    lastYRef.current = y;
    const dy = y - lastScrollY.current;
    lastScrollY.current = y;
    if (!restoringRef.current) {
      if (y <= 8) setHdrHidden(false);
      else if (dy > 4) setHdrHidden(true);
      else if (dy < -4) setHdrHidden(false);
    }
    if (!articleId) return;
    const now = Date.now();
    const elapsed = now - lastSaveRef.current;
    if (elapsed > 250) {
      lastSaveRef.current = now;
      if (saveTimerRef.current) { clearTimeout(saveTimerRef.current); saveTimerRef.current = null; }
      handler('onSaveArticleScroll', articleId, y);
    } else if (!saveTimerRef.current) {
      // Trailing edge: without this, a final scroll within the throttle window
      // was silently dropped if the user stopped scrolling and reloaded/closed.
      saveTimerRef.current = setTimeout(() => {
        saveTimerRef.current = null;
        lastSaveRef.current = Date.now();
        handler('onSaveArticleScroll', articleId, lastYRef.current);
      }, 260 - elapsed);
    }
  };

  if (!article) return null;
  // The "summary only" banner must not claim content is missing when the
  // summary IS the content — comics (SMBC) and link posts put everything
  // (images included) in the description. Show it only for thin summaries.
  const summaryThin = !article.contentHTML && (() => {
    const html = article.summaryHTML || '';
    if (/<img|<video|<audio/i.test(html)) return false;
    return html.replace(/<[^>]+>/g, '').trim().length < 400;
  })();
  // Offline: in-article anchors (e.g. the comic image wrapped in a link) and
  // the "open original" button would launch a dead browser intent — say so.
  const onBodyClick = (e: React.MouseEvent) => {
    const a = (e.target as HTMLElement).closest?.('a');
    if (a && !navigator.onLine) {
      e.preventDefault();
      handler('onToast', "You're offline — can't open links");
    }
  };
  const openOriginal = () => {
    if (navigator.onLine) window.open(article.link, '_blank', 'noopener');
    else handler('onToast', "You're offline — can't open the original article");
  };
  return (
    <div className={`article-view ${hdrHidden ? 'hdr-hidden' : ''}`} data-testid="article-view">
      <header className="article-header" data-testid="article-header">
        <button className="icon-btn" data-testid="back-btn" aria-label="Back to article list"
          onClick={() => handler('onBack')}>
          <ArrowLeft size={22} />
        </button>
        <div className="article-header-text">
          <div className="article-feed">{article.feedTitle}</div>
          <div className="article-date">{articleDate(article.publishedAt)}{article.author ? ` · ${article.author}` : ''}</div>
        </div>
        <button
          className={`markread-primary ${article.read ? 'is-read' : ''}`}
          data-testid="mark-read-btn"
          onClick={() => handler('onMarkArticleRead', article.id, !article.read)}
        >
          <Check size={18} /> {article.read ? 'Read' : 'Mark as read'}
        </button>
      </header>
      <div className="article-scroll" data-testid="article-scroll" ref={scrollerRef} onScroll={onArticleScroll}>
        <h1 className="article-title">{article.title}</h1>
        {article.contentStatus !== 'full' && summaryThin && (
          <div className="offline-banner" data-testid="summary-banner">
            Only the feed summary was available — open the original article online for the full text.
          </div>
        )}
        {article.contentHTML ? (
          <div ref={bodyRef} className="freeder-article" onClick={onBodyClick}
            dangerouslySetInnerHTML={{ __html: article.contentHTML }} />
        ) : (
          <div ref={bodyRef} className="freeder-article" onClick={onBodyClick}
            dangerouslySetInnerHTML={{ __html: article.summaryHTML || '<p><em>No content available.</em></p>' }} />
        )}
        <div className="article-end">
          <button className="link-btn" data-testid="open-original" onClick={openOriginal}>
            Open original article
          </button>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- action menu

function ActionMenu({ actionMenu, articles, handler }: any) {
  // The overlay appears UNDER the finger that just long-pressed, and the
  // gesture's click tail lands on it (or on a sheet button) and would
  // immediately close/act — swallow clicks for a moment after opening.
  // NB: this component stays mounted (renders null when closed), so the
  // timestamp must be set when the menu OPENS, not at mount.
  const openedAt = useRef(0);
  const tailSwallowed = useRef(false);
  const sawPointer = useRef(false);
  useEffect(() => {
    if (!actionMenu) return;
    openedAt.current = Date.now();
    tailSwallowed.current = false;
    sawPointer.current = false;
    // A genuine tap starts with pointerdown/touchstart; the long-press gesture's
    // click tail does not (its touch sequence started before the menu opened).
    const mark = () => { sawPointer.current = true; };
    window.addEventListener('pointerdown', mark, true);
    window.addEventListener('touchstart', mark, true);
    return () => {
      window.removeEventListener('pointerdown', mark, true);
      window.removeEventListener('touchstart', mark, true);
    };
  }, [actionMenu]);
  if (!actionMenu) return null;
  const article = (articles || []).find((a: any) => a.id === actionMenu.articleId);
  const dlState = article?.dlState || 'none';
  const canRemove = dlState === 'pending' || dlState === 'in-progress' || dlState === 'offline';
  // Swallow the click tail that follows a long-press: first click after
  // opening, within a short window, with no pointer activity of its own.
  const swallowTail = (e: any) => {
    if (tailSwallowed.current || sawPointer.current) return;
    if (Date.now() - openedAt.current <= 600) {
      tailSwallowed.current = true;
      e.stopPropagation();
      e.preventDefault();
    }
  };
  return (
    <div className="fr-overlay" data-testid="action-menu-overlay"
      onClickCapture={swallowTail}
      onClick={() => { if (Date.now() - openedAt.current > 600) handler('onCloseActionMenu'); }}>
      <div className="action-sheet" onClickCapture={swallowTail} onClick={(e) => e.stopPropagation()}>
        {canRemove ? (
          <>
            <button data-testid="remove-download-above" className="sheet-btn"
              onClick={() => handler('onSetDownloadIntent', actionMenu.articleId, false, 'above')}>
              <Trash2 size={18} /> Remove download — this and all above
            </button>
            <button data-testid="remove-download-below" className="sheet-btn"
              onClick={() => handler('onSetDownloadIntent', actionMenu.articleId, false, 'below')}>
              <Trash2 size={18} /> Remove download — this and all below
            </button>
            <button data-testid="remove-download" className="sheet-btn"
              onClick={() => handler('onSetDownloadIntent', actionMenu.articleId, false, 'one')}>
              <Trash2 size={18} /> Remove download
            </button>
          </>
        ) : (
          <>
            <button data-testid="download-above" className="sheet-btn"
              onClick={() => handler('onSetDownloadIntent', actionMenu.articleId, true, 'above')}>
              <Download size={18} /> Download — this and all above
            </button>
            <button data-testid="download-below" className="sheet-btn"
              onClick={() => handler('onSetDownloadIntent', actionMenu.articleId, true, 'below')}>
              <Download size={18} /> Download — this and all below
            </button>
            <button data-testid="download-this" className="sheet-btn"
              onClick={() => handler('onSetDownloadIntent', actionMenu.articleId, true, 'one')}>
              <Download size={18} /> Download
            </button>
          </>
        )}
        {/* Feature #5 (2026-12-21): per-feed skip phrase, also reachable from
            the article long-press menu, prefilled with the article's title. */}
        <button data-testid="article-skip-phrase" className="sheet-btn"
          onClick={() => handler('onOpenArticleSkipPhrase', actionMenu.articleId)}>
          <Ban size={18} /> Skip phrase from title…
        </button>
        {/* Read status is a toggle: long-pressing a READ article offers the
            unread variants (2026-12-08). Testids stay the same — same slot.
            2026-12-09: "this and all above" variants added next to the below
            ones (user request). */}
        {article?.read ? (
          <>
            <button data-testid="mark-all-above" className="sheet-btn"
              onClick={() => handler('onMarkAllAboveUnread', actionMenu.articleId)}>
              <Mail size={18} /> Mark this and all above as unread
            </button>
            <button data-testid="mark-all-below" className="sheet-btn"
              onClick={() => handler('onMarkAllBelowUnread', actionMenu.articleId)}>
              <Mail size={18} /> Mark this and all below as unread
            </button>
            <button data-testid="mark-this" className="sheet-btn"
              onClick={() => { handler('onMarkArticleRead', actionMenu.articleId, false); handler('onCloseActionMenu'); }}>
              <Mail size={18} /> Mark as unread
            </button>
          </>
        ) : (
          <>
            <button data-testid="mark-all-above" className="sheet-btn"
              onClick={() => handler('onMarkAllAboveRead', actionMenu.articleId)}>
              <Check size={18} /> Mark this and all above as read
            </button>
            <button data-testid="mark-all-below" className="sheet-btn"
              onClick={() => handler('onMarkAllBelowRead', actionMenu.articleId)}>
              <Check size={18} /> Mark this and all below as read
            </button>
            <button data-testid="mark-this" className="sheet-btn"
              onClick={() => { handler('onMarkArticleRead', actionMenu.articleId, true); handler('onCloseActionMenu'); }}>
              <Check size={18} /> Mark as read
            </button>
          </>
        )}
        <button data-testid="delete-feed" className="sheet-btn sheet-danger"
          onClick={() => {
            if (window.confirm(`Delete feed "${article?.feedTitle || 'unknown'}" and all its articles?`)) {
              handler('onDeleteFeedFromMenu', actionMenu.articleId);
            } else {
              handler('onCloseActionMenu');
            }
          }}>
          <Rss size={18} /> Delete feed
        </button>
        <button className="sheet-btn sheet-cancel" onClick={() => handler('onCloseActionMenu')}>
          Cancel
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- feed row (sidebar)

// One feed row in the settings drawer: tap = filter the list to this feed
// (backlog item 3), LONG-PRESS = open the skip-phrase dialog (backlog item 3,
// 2026-12-07). Long-press mirrors the article-card recipe (500ms, cancel on
// move >12px); the click that tails the long-press gesture is suppressed so
// it can't also fire the filter toggle.
function FeedStatusItem({ feed, active, handler }: any) {
  const lpTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const moved = useRef(false);
  const suppressClickUntil = useRef(0);

  const clearTimer = () => { if (lpTimer.current) clearTimeout(lpTimer.current); lpTimer.current = null; };

  const onTouchStart = (e: React.TouchEvent<HTMLButtonElement>) => {
    const t = e.touches[0];
    moved.current = false;
    lpTimer.current = setTimeout(() => {
      if (navigator.vibrate) navigator.vibrate(20);
      suppressClickUntil.current = Date.now() + 700;
      handler('onOpenSkipPhraseModal', feed.id);
    }, 500);
    const startX = t.clientX;
    const startY = t.clientY;
    const onMove = (ev: globalThis.TouchEvent) => {
      const dx = ev.touches[0].clientX - startX;
      const dy = ev.touches[0].clientY - startY;
      if (Math.hypot(dx, dy) > 12) { moved.current = true; clearTimer(); }
    };
    const el: HTMLButtonElement = e.currentTarget;
    el.addEventListener('touchmove', onMove, { passive: true });
    // Cleanup at touch end/cancel — attached per-gesture like ArticleCard's
    // inline handling; the timer is the source of truth for the press.
    const done = () => { el.removeEventListener('touchmove', onMove); clearTimer(); };
    el.addEventListener('touchend', done, { once: true });
    el.addEventListener('touchcancel', done, { once: true });
  };

  return (
    <button
      className={`feed-status-item ${active ? 'active' : ''}`}
      data-testid="feed-filter-btn"
      onTouchStart={onTouchStart}
      onTouchCancel={clearTimer}
      onClick={() => {
        if (Date.now() < suppressClickUntil.current) return;
        handler('onToggleFeedFilter', feed.id);
      }}
    >
      <span className={`status-dot status-${feed.status}`} />
      <span className="feed-status-title">{feed.title}</span>
      <span className="feed-status-meta">
        {feed.status}{feed.articleCount ? ` · ${feed.articleCount}` : ''}
        {feed.skipPhrase ? ` · skip “${feed.skipPhrase}”` : ''}
      </span>
    </button>
  );
}

// ---------------------------------------------------------------- skip-phrase modal

function SkipPhraseModal({ modal, handler }: any) {
  // Same swallow-the-click-tail pattern as ActionMenu: the dialog appears
  // under the finger that long-pressed, and that gesture's synthetic click
  // would otherwise instantly hit a button.
  const openedAt = useRef(0);
  const tailSwallowed = useRef(false);
  const sawPointer = useRef(false);
  const [value, setValue] = useState('');
  useEffect(() => {
    if (!modal) return;
    openedAt.current = Date.now();
    tailSwallowed.current = false;
    sawPointer.current = false;
    setValue(modal.initialValue ?? modal.phrase ?? '');
    const mark = () => { sawPointer.current = true; };
    window.addEventListener('pointerdown', mark, true);
    window.addEventListener('touchstart', mark, true);
    return () => {
      window.removeEventListener('pointerdown', mark, true);
      window.removeEventListener('touchstart', mark, true);
    };
  }, [modal?.feedId, modal?.initialValue, modal?.fromArticle]);
  if (!modal) return null;
  const swallowTail = (e: any) => {
    if (tailSwallowed.current || sawPointer.current) return;
    if (Date.now() - openedAt.current <= 600) {
      tailSwallowed.current = true;
      e.stopPropagation();
      e.preventDefault();
    }
  };
  return (
    <div className="fr-overlay skip-modal-overlay" data-testid="skip-phrase-overlay"
      onClickCapture={swallowTail}
      onClick={() => { if (Date.now() - openedAt.current > 600) handler('onCloseSkipPhraseModal'); }}>
      <div className="skip-modal" onClickCapture={swallowTail} onClick={(e) => e.stopPropagation()}>
        <h3 className="skip-modal-title">Skip phrase — {modal.feedTitle}</h3>
        <p className="drawer-note">
          Articles whose title contains this phrase are marked read and never downloaded.
          Matching unread articles are swept when you first set it.
        </p>
        {modal.fromArticle && (
          <p className="drawer-note">Prefilled with this article's title — edit it down to a phrase to skip matching posts.</p>
        )}
        <input
          className="skip-modal-input"
          data-testid="skip-phrase-input"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder="e.g. “Sponsored” or “Week in review”"
          autoFocus
        />
        <div className="skip-modal-actions">
          <button className="drawer-btn" data-testid="skip-phrase-save"
            onClick={() => handler('onSetSkipPhrase', modal.feedId, value)}>
            Save
          </button>
          {modal.phrase ? (
            <button className="drawer-btn" data-testid="skip-phrase-clear"
              onClick={() => handler('onSetSkipPhrase', modal.feedId, '')}>
              Clear
            </button>
          ) : null}
          <button className="drawer-btn" data-testid="skip-phrase-cancel"
            onClick={() => handler('onCloseSkipPhraseModal')}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- settings drawer

function SettingsDrawer({ props, handler, version, imageStats }: any) {
  const [feedUrl, setFeedUrl] = useState('');
  const [proxy, setProxy] = useState(props.proxyUrl);
  const fileRef = useRef<HTMLInputElement>(null);

  // Drawer body scroll must not chain into native page refresh (thai-rpg bug #3)
  useEffect(() => {
    const prevOverflow = document.body.style.overflow;
    const prevOverscroll = document.body.style.overscrollBehaviorY;
    document.body.style.overflow = 'hidden';
    document.body.style.overscrollBehaviorY = 'none';
    return () => {
      document.body.style.overflow = prevOverflow;
      document.body.style.overscrollBehaviorY = prevOverscroll;
    };
  }, []);

  const importFile = async (file: File) => {
    const text = await file.text();
    handler('onImportOPML', text);
  };

  return (
    <div className="fr-overlay" data-testid="settings-overlay" onClick={() => handler('onCloseSettings')}>
      <aside className="settings-drawer" data-testid="settings-drawer"
        onClick={(e) => e.stopPropagation()}>
        <div className="drawer-scroll">
          <div className="drawer-header">
            <BookOpen size={20} />
            <h2>Settings</h2>
            <button className="icon-btn" aria-label="Close settings" data-testid="close-settings"
              onClick={() => handler('onCloseSettings')}><X size={20} /></button>
          </div>

          <section className="drawer-section">
            <h3>App</h3>
            <p className="drawer-note">freeder {version}</p>
            <button className="drawer-btn" data-testid="check-updates"
              onClick={() => handler('onCheckForUpdates')}>
              <RefreshCw size={16} /> Check for updates
            </button>
            <button className="drawer-btn" data-testid="sync-now"
              disabled={props.isSyncing}
              onClick={() => handler('onSyncFeeds')}>
              <RefreshCw size={16} className={props.isSyncing ? 'spin' : ''} />
              {props.isSyncing ? 'Syncing…' : 'Sync now'}
            </button>
            <p className="drawer-note">
              {props.lastSync ? `Last sync: ${timeAgo(props.lastSync)}` : 'Never synced'}
              {props.syncProgress?.label ? ` — ${props.syncProgress.label}` : ''}
            </p>
          </section>

          <section className="drawer-section" data-testid="storage-diagnostics">
            <h3>Storage</h3>
            {props.storageError ? (
              <p className="drawer-warning" data-testid="storage-load-error">
                Couldn't load saved data this session — saving is paused. Close and reopen freeder to retry.
              </p>
            ) : props.persistSaveError ? (
              <p className="drawer-warning" data-testid="storage-save-error">
                Last save failed: {props.persistSaveError}
              </p>
            ) : (
              <p className="drawer-note" data-testid="storage-save-ok">
                {props.lastSavedAt ? `Last saved ${timeAgo(props.lastSavedAt)}` : 'Changes save automatically'}
              </p>
            )}
            {props.storageProbe && (
              <p className="drawer-note" data-testid="storage-probe">
                Storage check: {props.storageProbe.ok ? props.storageProbe.detail : `FAILED — ${props.storageProbe.detail}`}
              </p>
            )}
            <button className="drawer-btn" data-testid="run-storage-probe"
              onClick={() => handler('onRunStorageProbe')}>
              <RefreshCw size={16} /> Re-check storage
            </button>
          </section>

          <section className="drawer-section">
            <h3>Add feed</h3>
            <div className="drawer-row">
              <input
                data-testid="add-feed-input"
                type="url" inputMode="url" placeholder="https://example.com/feed"
                value={feedUrl}
                onChange={(e) => setFeedUrl(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && feedUrl.trim()) { handler('onAddFeed', feedUrl); setFeedUrl(''); } }}
              />
              <button className="drawer-btn" data-testid="add-feed-btn"
                disabled={!feedUrl.trim()}
                onClick={() => { handler('onAddFeed', feedUrl); setFeedUrl(''); }}>
                <Plus size={16} /> Add
              </button>
            </div>
            <p className="drawer-note">Works offline — the feed syncs as soon as you’re back online.</p>
          </section>

          <section className="drawer-section">
            <h3>OPML</h3>
            <div className="drawer-row">
              <button className="drawer-btn" data-testid="import-opml"
                onClick={() => fileRef.current?.click()}>
                <Upload size={16} /> Import OPML
              </button>
              <button className="drawer-btn" data-testid="export-opml"
                disabled={props.feeds.length === 0}
                onClick={() => handler('onExportOPML')}>
                <Download size={16} /> Export OPML
              </button>
              <input ref={fileRef} type="file" hidden
                data-testid="import-opml-file"
                onChange={(e) => { const f = e.target.files?.[0]; if (f) importFile(f); e.target.value = ''; }} />
            </div>
          </section>

          <section className="drawer-section">
            <h3>Feed proxy</h3>
            <p className="drawer-note">
              Most RSS feeds block direct browser access. A proxy fetches them on your behalf;
              freeder tries a direct request first and only uses the proxy as fallback.
            </p>
            <div className="drawer-row">
              <input
                data-testid="proxy-input"
                type="text" inputMode="url"
                placeholder="https://your-proxy.example.com/?url=   (or {url} anywhere in it)"
                value={proxy}
                onChange={(e) => setProxy(e.target.value)}
              />
              <button className="drawer-btn" data-testid="proxy-save"
                onClick={() => { handler('onSetProxyUrl', proxy); handler('onToast', 'Feed proxy saved'); }}>
                Save
              </button>
            </div>
          </section>

          <section className="drawer-section">
            <h3><ImageIcon size={15} /> Offline images</h3>
            <p className="drawer-note" data-testid="image-stats">
              {imageStats
                ? `${imageStats.cached} of ${imageStats.total} article images cached for offline reading.`
                : 'Images are cached automatically during every sync.'}
            </p>
          </section>

          {(!props.isNative) && (
          <section className="drawer-section">
            <h3><HardDrive size={15} /> Storage</h3>
            {(() => {
              const st = props.storageStatus;
              if (!st || !st.supported) {
                return <p className="drawer-note" data-testid="storage-status">Storage status unavailable on this browser.</p>;
              }
              if (st.persisted === false) {
                return (
                  <>
                    <p className="drawer-note drawer-warning" data-testid="storage-status">
                      <AlertTriangle size={14} /> Not protected — the browser may delete your feeds,
                      articles and cached images when storage runs low.
                    </p>
                    <p className="drawer-note">
                      Keep an OPML export as a backup, and install freeder to your home screen:
                      installed apps are protected from automatic cleanup.
                    </p>
                  </>
                );
              }
              return (
                <p className="drawer-note" data-testid="storage-status">
                  Protected — the browser will not automatically delete freeder's data.
                  {st.usage != null && st.quota != null
                    ? ` Using ${formatBytes(st.usage)} of ${formatBytes(st.quota)}.`
                    : ''}
                </p>
              );
            })()}
          </section>
          )}

          <section className="drawer-section">
            <h3>Feeds ({props.feeds.length})</h3>
            <p className="drawer-note">Tap a feed to show only its articles — tap it again to show all. Long-press a feed to set a skip phrase.</p>
            <ul className="feed-status-list">
              {props.feeds.map((f: any) => (
                <li key={f.id} data-feed-id={f.id}>
                  <FeedStatusItem feed={f} active={props.feedFilter === f.id} handler={handler} />
                </li>
              ))}
            </ul>
          </section>
        </div>
      </aside>
    </div>
  );
}

// ---------------------------------------------------------------- root

// Scroll position of the article list, saved on every scroll event and
// restored when the list remounts after reading an article (issue #2).
const savedListScroll = { top: 0, left: 0 };

export function View(props: any) {
  const { handler, isLandscape } = props;

  const onListScroll = (e: React.UIEvent<HTMLElement>) => {
    savedListScroll.top = e.currentTarget.scrollTop;
    savedListScroll.left = e.currentTarget.scrollLeft;
  };

  const setListRef = (el: HTMLElement | null) => {
    if (!el) return;
    // scroll-behavior: smooth would animate the restore — disable briefly
    el.style.scrollBehavior = 'auto';
    el.scrollTop = savedListScroll.top;
    el.scrollLeft = savedListScroll.left;
    el.style.scrollBehavior = '';
  };

  return (
    <div className={`app-root ${isLandscape ? 'landscape' : 'portrait'}`}>
      <header className="app-bar">
        <button className="icon-btn" aria-label="Open settings" data-testid="open-settings"
          onClick={() => handler('onOpenSettings')}>
          <Menu size={22} />
        </button>
        <div className="app-title">
          <BookOpen size={18} />
          <span>freeder</span>
          {props.counts.unread > 0 && <span className="unread-badge" data-testid="unread-badge">{props.counts.unread}</span>}
        </div>
        <div className="app-actions">
          <button className="icon-btn" aria-label={props.showRead ? 'Hide read articles' : 'Show read articles'}
            data-testid="toggle-show-read"
            onClick={() => handler('onToggleShowRead')}>
            {props.showRead ? <Eye size={20} /> : <EyeOff size={20} />}
          </button>
          <button className="icon-btn" aria-label="Sync feeds" data-testid="sync-btn"
            onClick={() => handler('onSyncFeeds')}>
            <RefreshCw size={20} className={props.isSyncing ? 'spin' : ''} />
          </button>
        </div>
      </header>

      {props.storageError && (
        <div className="offline-banner storage-warning" data-testid="storage-warning" role="alert">
          <AlertTriangle size={16} /> Couldn't read saved data — freeder will not save changes
          this session to avoid overwriting them. Reload the app to retry.
        </div>
      )}

      {props.isSyncing && (
        <div className="sync-bar" data-testid="sync-bar">
          <div className="sync-progress"
            style={{ width: `${props.syncProgress.total ? Math.round(100 * props.syncProgress.done / props.syncProgress.total) : 10}%` }} />
          <span className="sync-label">{props.syncProgress.label || 'Syncing…'}</span>
        </div>
      )}

      {props.feedFilter && !props.currentArticle && (
        <div className="feed-filter-bar" data-testid="feed-filter-bar">
          <span className="feed-filter-label">Showing “{props.feedFilterTitle}”</span>
          <button className="icon-btn" data-testid="clear-feed-filter" aria-label="Show all articles"
            onClick={() => handler('onToggleFeedFilter', props.feedFilter)}>
            <X size={18} />
          </button>
        </div>
      )}

      {props.currentArticle ? (
        <ArticleView article={props.currentArticle} isNative={props.isNative} handler={handler} />
      ) : (
        <main className={`article-container ${isLandscape ? 'shelf' : 'column'}`} data-testid="article-list"
          ref={setListRef} onScroll={onListScroll}>
          {props.notices.map((n: any) => <NoticeCard key={n.feedId} notice={n} handler={handler} />)}
          {props.articles.length === 0 && props.notices.length === 0 ? (
            // Backlog item 2 (2026-12-07): onboarding shows ONLY before setup
            // is complete (no feeds or no proxy). Once feeds+proxy exist, an
            // empty visible list means "nothing unread" — a serene screen,
            // not a call to action. Selection logic lives in getProps
            // (props.emptyState) so it's unit-testable.
            props.emptyState === 'onboarding' ? (
              <div className="empty-state" data-testid="empty-state">
                <BookOpen size={40} />
                <p>No articles yet.</p>
                <p className="drawer-note">Import your OPML or add feeds from Settings, then sync — articles and their images are cached for offline reading.</p>
                <button className="drawer-btn" onClick={() => handler('onOpenSettings')}>Open settings</button>
              </div>
            ) : (
              <div className="empty-state caught-up" data-testid="all-caught-up">
                <img className="caught-up-img" src="./all-caught-up.png"
                  alt="A quiet open landscape: an open book resting on a grassy hill under a wide, empty sky" />
                <p className="caught-up-title">All caught up</p>
                <p className="drawer-note">Nothing unread — a little empty space, for a change.</p>
              </div>
            )
          ) : (
            props.articles.map((a: any) => (
              <ArticleCardMemo key={a.id} article={a} isLandscape={isLandscape} isNative={props.isNative} handler={handler} />
            ))
          )}
        </main>
      )}

      <ActionMenu actionMenu={props.actionMenu} articles={props.articles} handler={handler} />
      <SkipPhraseModal modal={props.skipPhraseModal} handler={handler} />
      {props.settingsOpen && (
        <SettingsDrawer props={props} handler={handler} version={props.version} imageStats={props.imageStats} />
      )}
      {props.toast && (
        <div className="fr-toast" data-testid="toast" onClick={() => handler('onClearToast')}>
          {props.toast}
        </div>
      )}
    </div>
  );
}
