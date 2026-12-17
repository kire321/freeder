// Write explicit 502 markers for OPML feed URLs that have no recording, so
// record/replay passes answer them instantly instead of burning 5-25s on a
// live fetch that the sandbox firewall will reset anyway (substack.com etc.).
// Equivalent to running the server with --record --seal, but instant.
import { fileURLToPath } from 'url';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CACHE = path.join(HERE, 'fixture-cache');
const xml = fs.readFileSync(path.join(HERE, 'fixtures', 'real-feeds.opml'), 'utf8');
const urls = [...new Set([...xml.matchAll(/xmlUrl="([^"]*)"/g)].map((m) => m[1].trim()))];
let sealed = 0;
for (const u of urls) {
  const h = crypto.createHash('sha256').update(u).digest('hex');
  const jpath = path.join(CACHE, h + '.json');
  if (!fs.existsSync(jpath)) {
    fs.writeFileSync(jpath, JSON.stringify({ status: 502, ctype: 'text/plain', error: 'sealed: host unreachable from sandbox (recorded as permanent failure)' }));
    sealed++;
    console.log('sealed', u);
  }
}
console.log(`${sealed} feeds sealed, ${urls.length - sealed} already cached`);
