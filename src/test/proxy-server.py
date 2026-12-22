#!/usr/bin/env python3
"""freeder test origin + proxy.

Serves on ONE origin (127.0.0.1:8088):
  /                        the built app (dist/)
  /fixtures/               deterministic test feeds + images (same-origin)
  /feed-proxy/?url=<enc>   server-side fetch of any URL, returned with
                           Access-Control-Allow-Origin: * and Vary: Origin
                           (exercises freeder's stripVary path)
  /img-proxy/?url=<enc>    same, for article images. When the app is seeded
                           with localStorage freeder-test-img-prefix pointing
                           here, article images become same-origin, so
                           __control__?offline=1 drops their connections too —
                           the only faithful airplane-mode simulation (Playwright
                           cannot intercept SW fetches).
  /__control__?offline=1|0  drop all connections (app + proxy + fixtures)
  /__control__?blocked=<n>  fail the next n feed-proxy requests (transient failure)

Record/replay fixture cache (makes the real-OPML offline suites hermetic):
  Remote proxy targets (non-loopback) are served from a disk cache keyed by
  sha256(target URL). Three modes:
    (default)  REPLAY  — cache hit: serve from disk; miss: instant 502,
               NEVER touches the real network. The offline suites then run
               in seconds with zero flakiness.
    --record   RECORD  — miss: fetch live and STORE successes. Failures are
               served as 502 but NOT stored, so a later record pass retries
               them (transient sandbox-egress TLS errors recover on retry).
    --seal     with --record: also STORE failure markers, so replay of an
               unreachable host is deterministic instead of a cache miss.
  Loopback targets (127.0.0.1/localhost) are never cached — fixture feeds
  are already deterministic. Cache dir: src/test/fixture-cache/
  (safe to delete; re-record to rebuild).

Usage:
  python3 src/test/proxy-server.py 8088 dist/ [--record] [--seal]
"""
import hashlib, http.server, json, mimetypes, os, socketserver, subprocess, sys, tempfile, time, urllib.parse, urllib.request
import re
from datetime import datetime, timedelta, timezone
from email.utils import format_datetime

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8088
DIST = os.path.abspath(sys.argv[2]) if len(sys.argv) > 2 else os.path.abspath('dist')
FIXTURES = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'fixtures')
CACHE_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'fixture-cache')
RECORD = '--record' in sys.argv
SEAL = '--seal' in sys.argv
OFFLINE = False
BLOCKED = 0


def cache_paths(target):
    h = hashlib.sha256(target.encode()).hexdigest()
    return (os.path.join(CACHE_DIR, h + '.bin'), os.path.join(CACHE_DIR, h + '.json'))


def is_loopback(url):
    host = urllib.parse.urlparse(url).hostname or ''
    return host in ('127.0.0.1', 'localhost', '::1')


def cache_read(target):
    """Return (status, ctype, body) from disk, or None on miss."""
    bpath, jpath = cache_paths(target)
    if not os.path.exists(jpath):
        return None
    with open(jpath) as f:
        meta = json.load(f)
    if meta.get('status') == 200:
        with open(bpath, 'rb') as f:
            return (200, meta.get('ctype', 'application/octet-stream'), f.read())
    return (502, 'text/plain', str(meta.get('error', 'cached upstream failure')).encode())


def cache_store(target, status, ctype='', body=b'', error=''):
    os.makedirs(CACHE_DIR, exist_ok=True)
    bpath, jpath = cache_paths(target)
    if status == 200:
        with open(bpath, 'wb') as f:
            f.write(body)
    with open(jpath, 'w') as f:
        json.dump({'status': status, 'ctype': ctype, 'error': error}, f)

FEEDS = {
    '/fixtures/feed-tech.xml': '''<?xml version="1.0"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">
<channel><title>Tech Daily Fixture</title><link>http://127.0.0.1:8088/fixtures/tech/</link>
<item><title>Tab A7 review</title><link>http://127.0.0.1:8088/fixtures/tech/a7.html</link><guid>tech-a7</guid>
<pubDate>@@DAYSAGO:1@@</pubDate><dc:creator>Fixture Author</dc:creator>
<description><![CDATA[<p>A tablet review, short.</p>]]></description>
<content:encoded><![CDATA[<p>The Galaxy Tab A7 is a budget tablet. Here is a photo:</p><p><img src="/fixtures/img-a7.png"/></p><p>And a chart that is actually an iframe:</p><iframe src="https://example.com/chart"></iframe><p>More text follows here so the article has body worth reading offline.</p>]]></content:encoded></item>
<item><title>Offline PWA notes</title><link>http://127.0.0.1:8088/fixtures/tech/pwa.html</link><guid>tech-pwa</guid>
<pubDate>@@DAYSAGO:2@@</pubDate>
<description><![CDATA[<p>PWA summary only.</p>]]></description></item>
</channel></rss>''',
    '/fixtures/feed-comic.xml': '''<?xml version="1.0"?>
<rss version="2.0"><channel><title>Comic Fixture</title><link>http://127.0.0.1:8088/fixtures/comic/</link>
<item><title>Comic #1</title><link>http://127.0.0.1:8088/fixtures/comic/1.html</link><guid>comic-1</guid>
<pubDate>@@DAYSAGO:1@@</pubDate>
<description><![CDATA[<p>Daily comic</p><a href="https://example.com/comic/1"><img src="/fixtures/img-comic.png"/></a>]]></description>
<enclosure url="/fixtures/img-comic.png" type="image/png"/></item>
</channel></rss>''',
    '/fixtures/feed-atom.xml': '''<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"><title>Atom Fixture</title><link rel="alternate" href="http://127.0.0.1:8088/fixtures/atom/"/>
<entry><title>Atom Entry One</title><link rel="alternate" href="http://127.0.0.1:8088/fixtures/atom/1.html"/><id>tag:fixture,2026:one</id>
<published>@@DAYSAGO:3@@</published><author><name>Atom Alice</name></author>
<summary>Atom fixture summary</summary>
<content type="html">&lt;p&gt;Atom fixture body with image.&lt;/p&gt;&lt;img src="/fixtures/img-atom.png"/&gt;</content></entry>
</feed>''',
    '/fixtures/feed-stale.xml': '''<?xml version="1.0"?>
<rss version="2.0"><channel><title>Dormant Fixture</title><link>http://127.0.0.1:8088/fixtures/stale/</link>
<item><title>Last post ages ago</title><link>http://127.0.0.1:8088/fixtures/stale/1.html</link><guid>stale-1</guid>
<pubDate>Mon, 12 Jan 2026 00:00:00 GMT</pubDate><description>old</description></item>
</channel></rss>''',
}

FEEDS['/fixtures/feed-budget.xml'] = '''<?xml version="1.0"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
<channel><title>Budget Fixture</title><link>http://127.0.0.1:8088/fixtures/budget/</link>
<item><title>Budget Newest</title><link>http://127.0.0.1:8088/fixtures/budget/1.html</link><guid>budget-1</guid>
<pubDate>@@DAYSAGO:1@@</pubDate>
<description><![CDATA[<p>Newest budget item.</p><img src="/fixtures/img-big1.png">]]></description>
<content:encoded><![CDATA[<p>Newest budget item body text.</p><p><img src="/fixtures/img-big1.png"></p>]]></content:encoded></item>
<item><title>Budget Mid</title><link>http://127.0.0.1:8088/fixtures/budget/2.html</link><guid>budget-2</guid>
<pubDate>@@DAYSAGO:2@@</pubDate>
<description><![CDATA[<p>Mid budget item.</p><img src="/fixtures/img-big2.png">]]></description>
<content:encoded><![CDATA[<p>Mid budget item body text.</p><p><img src="/fixtures/img-big2.png"></p>]]></content:encoded></item>
<item><title>Budget Older</title><link>http://127.0.0.1:8088/fixtures/budget/3.html</link><guid>budget-3</guid>
<pubDate>@@DAYSAGO:3@@</pubDate>
<description><![CDATA[<p>Older budget item.</p><img src="/fixtures/img-big3.png">]]></description>
<content:encoded><![CDATA[<p>Older budget item body text.</p><p><img src="/fixtures/img-big3.png"></p>]]></content:encoded></item>
<item><title>Budget Ancient</title><link>http://127.0.0.1:8088/fixtures/budget/4.html</link><guid>budget-4</guid>
<pubDate>@@DAYSAGO:9@@</pubDate>
<description><![CDATA[<p>Ancient item past the download-retention window.</p><img src="/fixtures/img-big4.png">]]></description>
<content:encoded><![CDATA[<p>Ancient item body text.</p><p><img src="/fixtures/img-big4.png"></p>]]></content:encoded></item>
</channel></rss>'''

# Skip-phrase fixtures (2026-12-07 backlog item 3): fresh dates so items land
# 'pending'; two titles carry "Sponsored" for phrase matching. '-b' is a
# distinct feed identity for the first-set sweep test.
# Image-corruption regression (2026-12-08): one article, two images — one
# cross-origin on 127.0.0.1:8095 (no ACAO → CACHE_URLS must use the proxy
# route; the suite runs a corrupting proxy there that mimics the old
# text()-round-trip freeder-proxy bug) and one same-origin control image.
FEEDS['/fixtures/feed-imgverify.xml'] = '''<?xml version="1.0"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
<channel><title>ImgVerify Fixture</title><link>http://127.0.0.1:8088/fixtures/imgverify/</link>
<item><title>Comic Verify</title><link>http://127.0.0.1:8088/fixtures/imgverify/1.html</link><guid>imgverify-1</guid>
<pubDate>@@DAYSAGO:1@@</pubDate>
<description><![CDATA[<p>Comic page.</p><img src="http://127.0.0.1:8095/pic-a.png">]]></description>
<content:encoded><![CDATA[<p>Comic page body.</p><p><img src="http://127.0.0.1:8095/pic-a.png"/></p><p><img src="/fixtures/img-comic.png"/></p>]]></content:encoded></item>
</channel></rss>'''

FEEDS['/fixtures/feed-skip.xml'] = '''<?xml version="1.0"?>
<rss version="2.0"><channel><title>Skip Fixture A</title><link>http://127.0.0.1:8088/fixtures/skipa/</link>
<item><title>Morning letter</title><link>http://127.0.0.1:8088/fixtures/skipa/1.html</link><guid>skipa-1</guid>
<pubDate>@@DAYSAGO:1@@</pubDate><description>clean one</description></item>
<item><title>Sponsored: weekend deals</title><link>http://127.0.0.1:8088/fixtures/skipa/2.html</link><guid>skipa-2</guid>
<pubDate>@@DAYSAGO:1@@</pubDate><description>sponsored one</description></item>
<item><title>Tech digest</title><link>http://127.0.0.1:8088/fixtures/skipa/3.html</link><guid>skipa-3</guid>
<pubDate>@@DAYSAGO:2@@</pubDate><description>clean two</description></item>
<item><title>Sponsored weekly picks</title><link>http://127.0.0.1:8088/fixtures/skipa/4.html</link><guid>skipa-4</guid>
<pubDate>@@DAYSAGO:2@@</pubDate><description>sponsored two</description></item>
</channel></rss>'''

FEEDS['/fixtures/feed-skip-b.xml'] = '''<?xml version="1.0"?>
<rss version="2.0"><channel><title>Skip Fixture B</title><link>http://127.0.0.1:8088/fixtures/skipb/</link>
<item><title>City notes</title><link>http://127.0.0.1:8088/fixtures/skipb/1.html</link><guid>skipb-1</guid>
<pubDate>@@DAYSAGO:1@@</pubDate><description>clean one</description></item>
<item><title>Sponsored: city guide</title><link>http://127.0.0.1:8088/fixtures/skipb/2.html</link><guid>skipb-2</guid>
<pubDate>@@DAYSAGO:1@@</pubDate><description>sponsored one</description></item>
<item><title>Weather today</title><link>http://127.0.0.1:8088/fixtures/skipb/3.html</link><guid>skipb-3</guid>
<pubDate>@@DAYSAGO:2@@</pubDate><description>clean two</description></item>
<item><title>Sponsored city deals</title><link>http://127.0.0.1:8088/fixtures/skipb/4.html</link><guid>skipb-4</guid>
<pubDate>@@DAYSAGO:2@@</pubDate><description>sponsored two</description></item>
</channel></rss>'''

FEEDS['/fixtures/feed-many.xml'] = (
    '<?xml version="1.0"?>\n'
    '<rss version="2.0"><channel><title>Many Fixture</title>'
    '<link>http://127.0.0.1:8088/fixtures/many/</link>'
    + ''.join(
        f'<item><title>Long list item {i}</title>'
        f'<link>http://127.0.0.1:8088/fixtures/many/{i}.html</link><guid>many-{i}</guid>'
        f'<pubDate>@@DAYSAGO:{i - 1}@@</pubDate>'
        f'<description><![CDATA[<p>Item {i} summary.</p>]]></description></item>'
        for i in range(1, 31))
    + '</channel></rss>'
)

FEEDS['/fixtures/feed-linked-dead.xml'] = '''<?xml version="1.0"?>
<rss version="2.0"><channel><title>Linked Comic Fixture</title><link>http://127.0.0.1:8088/fixtures/lcomic/</link>
<item><title>Linked Comic Strip</title><link>http://127.0.0.1:8088/fixtures/lcomic/dead.html</link><guid>lcomic-1</guid>
<pubDate>@@DAYSAGO:1@@</pubDate>
<description><![CDATA[<p>Daily comic</p><a href="https://example.com/comic/1"><img src="/fixtures/img-comic.png"/></a>]]></description></item>
<item><title>Thin Summary Note</title><link>http://127.0.0.1:8088/fixtures/lcomic/dead2.html</link><guid>lcomic-2</guid>
<pubDate>@@DAYSAGO:2@@</pubDate>
<description>Just a short note.</description></item>
</channel></rss>'''

# 2026-12-21 regression fixtures:
#  - feed-heal.xml: an 18-image article (each <img> with src + 2 srcset
#    candidates = 54 URLs > pre-fix 30 cap that starved images past #10) and a
#    tall scrollable article for reading-position persistence.
_GALLERY_IMGS = ''.join(
    f'<p>Photo {i}:</p><img src="/fixtures/img-big{(i % 4) + 1}.png?g={i}" '
    f'srcset="/fixtures/img-big{(i % 4) + 1}.png?g={i} 1x, /fixtures/img-big{(i % 4) + 1}.png?gs={i} 2x">'
    for i in range(18))
_GALLERY_BODY = '<p>GALLERY-FULL-BODY-MARKER gallery introduction text for offline verification.</p>' + _GALLERY_IMGS + '<p>End of gallery body text.</p>'
_TALL_BODY = '<h1>Tall Scroll Article</h1><p>TALL-MARKER opening paragraph.</p>' + ''.join(
    f'<p>TALL-MARKER paragraph {i} — ' + ('padding text for scroll height. ' * 12) + '</p>'
    for i in range(60))
FEEDS['/fixtures/feed-heal.xml'] = f'''<?xml version="1.0"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
<channel><title>Heal Fixture</title><link>http://127.0.0.1:8088/fixtures/heal/</link>
<item><title>Gallery 18 Images</title><link>http://127.0.0.1:8088/fixtures/heal/gallery.html</link><guid>heal-gallery</guid>
<pubDate>@@DAYSAGO:1@@</pubDate>
<description><![CDATA[<p>Gallery summary only marker.</p>]]></description>
<content:encoded><![CDATA[{_GALLERY_BODY}]]></content:encoded></item>
<item><title>Tall Scroll Article</title><link>http://127.0.0.1:8088/fixtures/heal/tall.html</link><guid>heal-tall</guid>
<pubDate>@@DAYSAGO:1@@</pubDate>
<description><![CDATA[<p>Tall summary text.</p>]]></description></item>
</channel></rss>'''

ARTICLES = {
    '/fixtures/heal/gallery.html': '<html><body><article><h1>Gallery 18 Images</h1>' + _GALLERY_BODY + '</article></body></html>',
    '/fixtures/heal/tall.html': '<html><body><article>' + _TALL_BODY + '</article></body></html>',
    '/fixtures/tech/a7.html': '<html><body><nav>NAV</nav><article><h1>Tab A7 review</h1><p>' + ('Review text. ' * 80) + '</p><img src="/fixtures/img-a7.png"/><p>After the image, more analysis of the budget tablet.</p></article><footer>FOOTER</footer></body></html>',
    '/fixtures/tech/pwa.html': '<html><body><article><h1>Offline PWA notes</h1><p>' + ('Service worker notes. ' * 80) + '</p><video src="/vid.mp4"></video></article></body></html>',
    '/fixtures/comic/1.html': '<html><body><div class="entry-content"><img src="/fixtures/img-comic.png"/><p>comic page</p></div></body></html>',
    '/fixtures/atom/1.html': '<html><body><article><p>' + ('Atom body. ' * 60) + '</p><img src="/fixtures/img-atom.png"/></article></body></html>',
    '/fixtures/budget/1.html': '<html><body><article><h1>Budget Newest</h1><p>' + ('Newest budget body. ' * 40) + '</p><img src="/fixtures/img-big1.png"><p>After the image.</p></article></body></html>',
    '/fixtures/budget/2.html': '<html><body><article><h1>Budget Mid</h1><p>' + ('Mid budget body. ' * 40) + '</p><img src="/fixtures/img-big2.png"><p>After the image.</p></article></body></html>',
    '/fixtures/budget/3.html': '<html><body><article><h1>Budget Older</h1><p>' + ('Older budget body. ' * 40) + '</p><img src="/fixtures/img-big3.png"><p>After the image.</p></article></body></html>',
    '/fixtures/budget/4.html': '<html><body><article><h1>Budget Ancient</h1><p>' + ('Ancient budget body. ' * 40) + '</p><img src="/fixtures/img-big4.png"><p>After the image.</p></article></body></html>',
}


def png(color, path):
    # tiny valid PNG written once per color name; img-big* names get noisy
    # 96x96 content (~27KB) so cache-BYTE budgets in test-e2e-cache have
    # deterministic granularity (a solid 300B PNG would slip under any
    # threshold and never trigger cutoff/eviction).
    import struct, zlib, random
    if os.path.exists(path):
        return
    os.makedirs(os.path.dirname(path), exist_ok=True)
    base = os.path.basename(path).replace('.png', '')
    if base.startswith('img-big'):
        w = h = 96
        rng = random.Random(base)
        raw = b''.join(b'\x00' + bytes(rng.randrange(256) for _ in range(w * 3)) for _ in range(h))
    else:
        w = h = 64
        rgb = {'img-a7': (179, 84, 30), 'img-comic': (61, 122, 68), 'img-atom': (40, 90, 160)}.get(
            base, (120, 120, 120))
        raw = b''.join(b'\x00' + bytes(rgb) * w for _ in range(h))
    def chunk(t, d):
        c = t + d
        return struct.pack('>I', len(d)) + c + struct.pack('>I', zlib.crc32(c))
    data = (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress(raw)) + chunk(b'IEND', b''))
    with open(path, 'wb') as f:
        f.write(data)


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _headers(self, ctype='text/plain', extra=None):
        self.send_response(200)
        self.send_header('Content-Type', ctype)
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Methods', 'GET, OPTIONS')
        self.send_header('Vary', 'Origin')
        self.send_header('Cache-Control', 'no-cache')
        if extra:
            for k, v in extra:
                self.send_header(k, v)
        self.end_headers()

    def _drop(self):
        self.close_connection = True  # connection dies: fetch() rejects

    def do_GET(self):
        global OFFLINE, BLOCKED
        u = urllib.parse.urlparse(self.path)
        q = urllib.parse.parse_qs(u.query)
        if u.path == '/__control__':
            if 'offline' in q:
                OFFLINE = q['offline'][0] == '1'
            if 'blocked' in q:
                BLOCKED = int(q['blocked'][0])
            body = f'offline={OFFLINE} blocked={BLOCKED}'.encode()
            self._headers()
            self.wfile.write(body)
            return

        if OFFLINE:
            return self._drop()

        # Stalled image endpoint for bug #2 (stuck "Caching images for …" banner):
        # never answers within any app timeout (sleeps 75s then closes).
        if u.path.startswith('/__blackhole__'):
            time.sleep(75)
            return self._drop()

        if u.path in ('/feed-proxy/', '/img-proxy/'):
            target = q.get('url', [''])[0]
            if not target:
                self._headers()
                self.wfile.write(b'missing url')
                return
            kind = 'feed' if u.path == '/feed-proxy/' else 'img'
            thost = urllib.parse.urlparse(target).hostname or '?'
            if u.path == '/feed-proxy/' and BLOCKED > 0:
                BLOCKED -= 1
                print(f'[proxy] {kind} DROP-BLOCKED {thost}', flush=True)
                return self._drop()
            if not is_loopback(target):
                cached = cache_read(target)
                if cached is not None:
                    status, ctype, body = cached
                    print(f'[proxy] {kind} CACHE-{status} {thost} {len(body)}b', flush=True)
                    if status == 200:
                        self._headers(ctype)
                        self.wfile.write(body)
                    else:
                        self.send_response(502)
                        self.send_header('Content-Type', 'text/plain')
                        self.send_header('Access-Control-Allow-Origin', '*')
                        self.send_header('Content-Length', str(len(body)))
                        self.end_headers()
                        self.wfile.write(body)
                    return
                if not RECORD:
                    # REPLAY: deterministic failure, never touch the network
                    print(f'[proxy] {kind} REPLAY-MISS {thost}', flush=True)
                    msg = f'not in fixture cache: {target}'
                    self.send_response(502)
                    self.send_header('Content-Type', 'text/plain')
                    self.send_header('Access-Control-Allow-Origin', '*')
                    self.send_header('Content-Length', str(len(msg)))
                    self.end_headers()
                    self.wfile.write(msg.encode())
                    return
            loopback = is_loopback(target)
            try:
                # Live fetches go through curl, NOT python urllib: several
                # CDNs (WordPress Photon / i0.wp.com) 404 Python's TLS
                # fingerprint no matter the UA, while the app on a real
                # device (a browser) fetches fine. curl shares the browser's
                # fingerprint closely enough to record faithfully.
                ua = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'
                with tempfile.NamedTemporaryFile(delete=False) as tf:
                    tmp = tf.name
                p = subprocess.run(
                    ['curl', '-sS', '-L', '--max-time', '60', '-A', ua,
                     '-o', tmp, '-w', '%{http_code} %{content_type}', target],
                    capture_output=True, text=True, timeout=90)
                out = (p.stdout or '').strip().split(' ', 1)
                status = int(out[0]) if out and out[0].isdigit() else 0
                ctype = (out[1] if len(out) > 1 and out[1] else 'application/octet-stream').split(';')[0]
                with open(tmp, 'rb') as fh:
                    body = fh.read()
                os.unlink(tmp)
                if status != 200:
                    raise RuntimeError(f'HTTP {status}' + (f' {p.stderr.strip()[:60]}' if p.stderr else ''))
                # Feed fetches: a 200 HTML page is NOT a recording (hosts serve
                # interstitials with 200 — e.g. Substack's verify page poisoned
                # one fixture). Only store bodies that look like feed XML.
                looks_feed = (b'<rss' in body[:4096] or b'<feed' in body[:4096]
                              or b'<?xml' in body[:512])
                if not loopback and (u.path == '/img-proxy/' or looks_feed):
                    cache_store(target, 200, ctype, body)
                print(f'[proxy] {kind} LIVE-200 {thost} {len(body)}b', flush=True)
                self._headers(ctype)
                self.wfile.write(body)
            except Exception as e:
                if SEAL:
                    cache_store(target, 502, error=str(e))
                print(f'[proxy] {kind} LIVE-502 {thost} {str(e)[:80]}', flush=True)
                self.send_response(502)
                self.send_header('Content-Type', 'text/plain')
                self.send_header('Access-Control-Allow-Origin', '*')
                self.send_header('Content-Length', str(len(str(e).encode())))
                self.end_headers()
                self.wfile.write(str(e).encode())
            return

        # Dynamic big feeds for the 100-new-articles-per-sync cap test:
        # /fixtures/feed-many-<n>[-<tag>].xml serves n items; the optional tag
        # makes URLs distinct so the app treats them as different feeds, and
        # shifts every item's date by 30 days per letter so the cap's
        # global-newest selection is observable per feed (tag 'a' = oldest,
        # 'f' = newest).
        m = re.match(r'^/fixtures/feed-many-(\d+)(?:-([a-z]+))?\.xml$', u.path)
        if m:
            n = int(m.group(1))
            offset_days = 30 * ((ord(m.group(2)[0]) - ord('a')) if m.group(2) else 0)
            base = datetime(2026, 11, 2, tzinfo=timezone.utc) + timedelta(days=offset_days)
            items = ''.join(
                '<item><title>Big feed item %d</title>'
                '<link>http://127.0.0.1:8088/fixtures/big/%d.html</link>'
                '<guid>big-%d</guid><pubDate>%s</pubDate>'
                '<description>Big item %d summary.</description></item>' % (
                    i, i, i, format_datetime(base + timedelta(days=i)), i)
                for i in range(n))
            body = ('<?xml version="1.0"?><rss version="2.0"><channel>'
                    '<title>Big Fixture</title><link>http://127.0.0.1:8088/fixtures/big/</link>'
                    + items + '</channel></rss>')
            self._headers('application/rss+xml; charset=utf-8')
            self.wfile.write(body.encode())
            return

        m = re.match(r'^/fixtures/big/\d+\.html$', u.path)
        if m:
            body = ('<html><body><article><h1>Big item</h1><p>'
                    + ('Big item body text. ' * 40)
                    + '</p></article></body></html>')
            self._headers('text/html; charset=utf-8')
            self.wfile.write(body.encode())
            return

        if u.path == '/fixtures/feed-blackhole.xml':
            base_img = f'http://127.0.0.1:{PORT}/__blackhole__'
            imgs = ''.join(f'<p>b{i}</p><img src="{base_img}/b{i}.png">' for i in range(4))
            body = f'''<?xml version="1.0"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
<channel><title>Blackhole Fixture</title><link>http://127.0.0.1:{PORT}/fixtures/bh/</link>
<item><title>Blackhole Images Article</title><link>http://127.0.0.1:{PORT}/fixtures/bh/1.html</link><guid>bh-1</guid>
<pubDate>@@DAYSAGO:1@@</pubDate>
<description><![CDATA[<p>Blackhole summary.</p>]]></description>
<content:encoded><![CDATA[<p>BLACKHOLE-FULL-BODY marker text with images.</p>{imgs}]]></content:encoded></item>
</channel></rss>'''
            body = re.sub(r'@@DAYSAGO:(\d+)@@',
                          lambda m: format_datetime(
                              datetime.now(timezone.utc) - timedelta(days=int(m.group(1))),
                              usegmt=True), body)
            self._headers('application/rss+xml; charset=utf-8')
            self.wfile.write(body.encode())
            return

        if u.path in FEEDS:
            self._headers('application/rss+xml; charset=utf-8')
            body = FEEDS[u.path].replace('http://127.0.0.1:8088', f'http://127.0.0.1:{PORT}')
            # Dynamic dates: @@DAYSAGO:n@@ is replaced with a real RFC-822
            # date n days before now. Static dates rot — the app's weekly
            # download prune (issue #4) legitimately strips "old" articles,
            # which made fixtures unpredictable as wall time advanced.
            # (module-level names: re/format_datetime/datetime/timedelta)
            body = re.sub(r'@@DAYSAGO:(\d+)@@',
                          lambda m: format_datetime(
                              datetime.now(timezone.utc) - timedelta(days=int(m.group(1))),
                              usegmt=True), body)
            self.wfile.write(body.encode())
            return

        if u.path in ARTICLES:
            self._headers('text/html; charset=utf-8')
            self.wfile.write(ARTICLES[u.path].replace('http://127.0.0.1:8088', f'http://127.0.0.1:{PORT}').encode())
            return

        if u.path.startswith('/fixtures/'):
            fp = os.path.join(FIXTURES, u.path[len('/fixtures/'):])
            if u.path.endswith('.png') and not os.path.exists(fp):
                png(None, fp)
            if os.path.isfile(fp):
                with open(fp, 'rb') as f:
                    body = f.read()
                self._headers(mimetypes.guess_type(fp)[0] or 'application/octet-stream')
                self.wfile.write(body)
            else:
                self.send_response(404)
                self.send_header('Content-Length', '0')
                self.end_headers()
            return

        rel = u.path.lstrip('/') or 'index.html'
        fp = os.path.join(DIST, rel)
        if os.path.isfile(fp):
            with open(fp, 'rb') as f:
                body = f.read()
            self._headers(mimetypes.guess_type(fp)[0] or 'application/octet-stream')
            self.wfile.write(body)
        else:
            # SPA-ish fallback: unknown paths serve index.html (PWA navigations)
            fp = os.path.join(DIST, 'index.html')
            if os.path.isfile(fp):
                with open(fp, 'rb') as f:
                    body = f.read()
                self._headers('text/html; charset=utf-8')
                self.wfile.write(body)
            else:
                self.send_response(404)
                self.send_header('Content-Length', '0')
                self.end_headers()


socketserver.ThreadingTCPServer.allow_reuse_address = True
socketserver.ThreadingTCPServer.daemon_threads = True
with socketserver.ThreadingTCPServer(('127.0.0.1', PORT), Handler) as httpd:
    mode = 'record+seal' if (RECORD and SEAL) else 'record' if RECORD else 'replay'
    print(f'freeder test origin on :{PORT} dist={DIST} cache={mode} dir={CACHE_DIR}', flush=True)
    httpd.serve_forever()
