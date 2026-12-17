import { chromium } from 'playwright';
import { spawn } from 'child_process';
import net from 'net';
import fs from 'fs';
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>res(p));}); });
const port = await freePort(); const base = 'http://127.0.0.1:'+port;
const child = spawn('python3', ['/mnt/agents/output/app/src/test/proxy-server.py', String(port), '/mnt/agents/output/app/dist'], {stdio:'ignore'});
for (let i=0;i<50;i++){ await new Promise(r=>setTimeout(r,100)); try{ await fetch(base+'/__control__'); break;}catch{} }
fs.writeFileSync('/tmp/diag-one.opml', '<?xml version="1.0"?><opml version="1.0"><body><outline text="probe" xmlUrl="https://research.grizzle.com/feed"/></body></opml>');
const browser = await chromium.launch({headless:true, executablePath:'/usr/bin/chromium', args:['--no-sandbox']});
const ctx = await browser.newContext({serviceWorkers:'allow', viewport:{width:800,height:1280}});
await ctx.addInitScript((b)=>{ localStorage.setItem('freeder-test-img-prefix', b+'/img-proxy/?url='); }, base);
const page = await ctx.newPage();
page.on('pageerror', e=>console.log('[pageerror]', String(e).slice(0,150)));
page.on('console', m=>{ if(m.type()==='error') console.log('[console]', m.text().slice(0,150)); });
await page.goto(base+'/', {waitUntil:'load'});
await page.waitForSelector('[data-testid="empty-state"]', {timeout:15000});
await page.waitForFunction(()=>navigator.serviceWorker?.controller!=null, null, {timeout:20000});
await page.evaluate(()=>navigator.serviceWorker.controller.postMessage('FREEDER_TEST_BLOCK_REMOTE'));
await page.click('[data-testid="open-settings"]');
await page.waitForSelector('[data-testid="settings-drawer"]');
await page.fill('[data-testid="proxy-input"]', base+'/feed-proxy/?url=');
await page.click('[data-testid="proxy-save"]');
await page.locator('[data-testid="import-opml-file"]').setInputFiles('/tmp/diag-one.opml');
await page.waitForFunction(()=>window.__freeder?.state?.feeds?.length>=1, null, {timeout:15000});
await page.click('[data-testid="sync-now"]');
await page.waitForFunction(()=>{const s=window.__freeder?.state; return s && !s.isSyncing && !s.feeds.some(f=>f.status==='pending');}, null, {timeout:90000}).catch(()=>console.log('IDLE TIMEOUT'));
const st = await page.evaluate(()=>{
  const s = window.__freeder.state;
  return { feeds: s.feeds.map(f=>({t:f.title,status:f.status,err:(f.error||'').slice(0,80)})), articles: s.articles.length, titles: s.articles.slice(0,5).map(a=>a.title.slice(0,50)), stats: s.imageStats };
});
console.log(JSON.stringify(st,null,1));
// now try the download intent
const r = await page.evaluate(()=>{
  const s = window.__freeder.state;
  const a = s.articles.find(x=>x.link.includes('have-us-treasuries'));
  if(!a) return {found:false, n:s.articles.length};
  window.__freeder.getHandler('onSetDownloadIntent', a.id, true, false);
  return {found:true, id:a.id, dlState:a.dlState, contentStatus:a.contentStatus};
});
console.log('intent:', JSON.stringify(r));
await new Promise(r=>setTimeout(r,20000));
const after = await page.evaluate((id)=>{ const a=window.__freeder.state.articles.find(x=>x.id===id); return a?{dlState:a.dlState, contentStatus:a.contentStatus, imgs:(a.imageUrls||[]).length}:null; }, r.id||'');
console.log('after 20s:', JSON.stringify(after));
await browser.close(); child.kill('SIGKILL');
process.exit(0);
