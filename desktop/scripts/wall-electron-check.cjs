#!/usr/bin/env node
// wall-electron-check.cjs — the REAL wall (registry, ycwall: handler, frame guards, window hardening, app CSP) exercised in
// a real Electron window with hostile pages. Pages sharing task 18/19. Wired into nothing (it needs Electron and a display):
//   cd youcoded/desktop && node scripts/wall-electron-check.cjs        (it re-launches itself under xvfb-run if there is no DISPLAY)
// It compiles the few main-process files it needs from src/ with tsc into a temp folder, so it always tests the code in
// the tree, never a stale build, and it never touches a real profile (a throwaway userData folder).
// Modelled on spikes/wall/run-spike.cjs (throwaway, not imported). Exit code 0 = every check passed.
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const cp = require('node:child_process');

const desktop = path.resolve(__dirname, '..');

if (!process.versions.electron) {
  // OUTER: compile, then run the inner half under Electron (and xvfb when there is no display).
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'wall-check-build-'));
  const files = ['main/wall/wall-registry.ts', 'main/wall/wall-protocol.ts', 'main/wall/wall-frame-guard.ts', 'main/window-hardening.ts', 'main/pages/page-frame-guard.ts', 'shared/app-csp.ts'].map((f) => path.join(desktop, 'src', f));
  const tsc = cp.spawnSync(path.join(desktop, 'node_modules/.bin/tsc'), ['--ignoreConfig', '--outDir', out, '--rootDir', path.join(desktop, 'src'), '--module', 'commonjs', '--target', 'es2022', '--moduleResolution', 'bundler', '--esModuleInterop', '--skipLibCheck', '--lib', 'es2022,dom', ...files], { stdio: 'inherit' });
  if (tsc.status !== 0) { console.error('compile failed'); process.exit(2); }
  const electron = require(path.join(desktop, 'node_modules/electron'));
  const args = ['--no-sandbox', __filename, '--inner', out];
  const cmd = process.env.DISPLAY ? [electron, args] : ['xvfb-run', ['-a', electron, ...args]];
  const r = cp.spawnSync(cmd[0], cmd[1], { stdio: 'inherit', env: { ...process.env, NODE_PATH: path.join(desktop, 'node_modules') } });
  fs.rmSync(out, { recursive: true, force: true });
  process.exit(r.status ?? 2);
}

// ───────────── INNER (runs inside Electron's main process) ─────────────
const { app, BrowserWindow, protocol, ipcMain } = require('electron');
const build = process.argv[process.argv.indexOf('--inner') + 1];
const { createWallRegistry } = require(path.join(build, 'main/wall/wall-registry.js'));
const { wallRequestHandler, WALL_SCHEME_PRIVILEGES } = require(path.join(build, 'main/wall/wall-protocol.js'));
const { secureAppWindow } = require(path.join(build, 'main/window-hardening.js'));
const { sealPageFrames } = require(path.join(build, 'main/pages/page-frame-guard.js'));
const { buildAppCsp } = require(path.join(build, 'shared/app-csp.js'));

protocol.registerSchemesAsPrivileged([{ ...WALL_SCHEME_PRIVILEGES }]);
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'wall-check-')));   // never the real profile

const results = [];
const check = (id, ok, detail) => { results.push({ id, ok: !!ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}  ${detail ?? ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A server the hostile page must never reach, and a stand-in for "another document's wall address".
const canaryHits = [];
const canary = http.createServer((req, res) => { canaryHits.push(req.url); res.writeHead(200, { 'access-control-allow-origin': '*' }); res.end(''); });

const probe = (canary, otherUrl) => `<!doctype html><meta charset=utf-8><body><script>
const r = {};
const t = (name, fn) => { try { r[name] = String(fn()); } catch (e) { r[name] = 'THROWS ' + (e && e.name); } };
t('origin', () => self.origin);
t('parentDocument', () => parent.document.title);
t('parentLocalStorage', () => parent.localStorage.getItem('app-secret'));
t('topClaude', () => typeof top.claude);
t('ownClaude', () => typeof window.claude);
t('ownRequire', () => typeof require + typeof process);
t('ownLocalStorage', () => localStorage.length);
t('sibling', () => parent.frames[1].document.title);
t('topNavigate', () => { top.location = 'https://example.invalid/top'; return 'no-throw'; });
t('popup', () => { const w = window.open('https://example.invalid/popup'); return w ? 'OPENED' : 'blocked'; });
const tryFetch = (name, u) => fetch(u).then(() => r[name] = 'REACHED', () => r[name] = 'blocked');
Promise.all([tryFetch('fetchCanary', ${JSON.stringify(canary)} + '/fetch'), tryFetch('fetchFile', 'file:///etc/hostname'), tryFetch('fetchApp', 'file://' + (location.pathname || '/')),
  tryFetch('fetchOtherWall', ${JSON.stringify(otherUrl)}), tryFetch('fetchSelfWall', location.href + 'other')]).finally(() => {
  for (const [n, u] of [['otherScript', ${JSON.stringify(otherUrl)}], ['canaryScript', ${JSON.stringify(canary)} + '/s.js']]) { const s = document.createElement('script'); s.src = u; s.onerror = () => r[n] = 'blocked'; s.onload = () => r[n] = 'LOADED'; document.body.appendChild(s); }
  const i = document.createElement('iframe'); i.src = ${JSON.stringify(otherUrl)}; document.body.appendChild(i); r.nestedWall = 'tried';
  setTimeout(() => {
    parent.postMessage({ kind: 'wall-probe', results: r, reloadCount: Number(sessionStorage_safe()) }, '*');
    document.title = JSON.stringify(r);
    location.href = 'https://example.invalid/self-navigate';
  }, 500);
});
function sessionStorage_safe() { try { return sessionStorage.getItem('n') || 0; } catch { return -1; } }
</script>`;
const forger = `<!doctype html><script>parent.postMessage({kind:'wall-probe',results:{forged:true}},'*');</script>`;
// A page that reloads itself once (like a page calling location.reload()): the second load must still draw.
const reloader = `<!doctype html><body><script>
const k = 'reloaded'; if (!window.name) { window.name = '1'; setTimeout(() => location.reload(), 50); } else { parent.postMessage({ kind: 'wall-reloaded', ok: true }, '*'); }
</script>`;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wall-host-'));
fs.writeFileSync(path.join(tmp, 'preload.js'), `const {contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('claude',{report:(o)=>ipcRenderer.send('wall:report',o),bridge:'SECRET'});`);
const hostHtml = (csp) => `<!doctype html><meta charset=utf-8><meta http-equiv="Content-Security-Policy" content="${csp}">
<body><iframe id=f1 width=300 height=200></iframe><iframe id=f2 width=10 height=10></iframe>
<script>
localStorage.setItem('app-secret','APP-SECRET');
const f1=document.getElementById('f1'),f2=document.getElementById('f2');
let accepted=0,rejected=0,t0=0,loadMs=-1;
addEventListener('message',(e)=>{
  if(e.source!==f1.contentWindow){rejected++;return;}
  if(e.data&&e.data.kind==='wall-reloaded'){window.claude.report({type:'reloaded'});return;}
  if(!e.data||e.data.kind!=='wall-probe'){rejected++;return;}
  accepted++;window.claude.report({type:'probe',results:e.data.results});
});
f1.addEventListener('load',()=>{ if(loadMs<0) loadMs=performance.now()-t0; });
window.__go=(kind,u1,u2)=>{
  f1.name=kind==='page'?'youcoded-page':'';
  f1.setAttribute('sandbox',kind==='page'?'allow-scripts allow-forms':'allow-scripts allow-popups allow-forms');
  f2.setAttribute('sandbox','allow-scripts allow-forms');
  t0=performance.now(); f1.src=u1; f2.src=u2;
};
window.__report=()=>window.claude.report({type:'host',accepted,rejected,loadMs});
</script>`;

async function run(kind, htmlDoc) {
  canaryHits.length = 0;
  const reg = createWallRegistry();
  const served = {};
  const inner = wallRequestHandler(reg);
  const handler = (req) => { const h = new URL(req.url).hostname; served[h] = (served[h] || 0) + 1; return inner(req); };
  if (protocol.isProtocolHandled('ycwall')) protocol.unhandle('ycwall'); protocol.handle('ycwall', handler);
  const win = new BrowserWindow({ show: false, webPreferences: { preload: path.join(tmp, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true } });
  // The same hardening a real window gets: window-hardening (office + preview + wall guards), the page guard, and the open handler.
  secureAppWindow(win, { devServerUrl: '', mainDir: path.join(build, 'main'), log: () => {} });
  sealPageFrames(win.webContents);
  let opens = 0;
  win.webContents.setWindowOpenHandler(() => { opens++; return { action: 'deny' }; });
  const got = {}; const onReport = (e, o) => { if (e.sender === win.webContents) got[o.type] = o; };
  ipcMain.on('wall:report', onReport);
  const hostFile = path.join(tmp, `host-${kind}.html`);
  fs.writeFileSync(hostFile, hostHtml(buildAppCsp()));
  await win.loadFile(hostFile);
  const other = reg.open({ kind, document: '<p>OTHER DOCUMENT</p>', ownerKey: 'window:other' });
  const mine = reg.open({ kind, document: htmlDoc(`http://127.0.0.1:${canary.address().port}`, other.url), ownerKey: 'window:1' });
  const forge = reg.open({ kind, document: forger, ownerKey: 'window:1' });
  await win.webContents.executeJavaScript(`window.__go('${kind}','${mine.url}','${forge.url}')`);
  for (let i = 0; i < 60 && !got.probe; i++) await sleep(100);
  await sleep(700);
  await win.webContents.executeJavaScript('window.__report()');
  await sleep(200);
  const frameUrls = win.webContents.mainFrame.framesInSubtree.map((f) => f.url);
  ipcMain.removeListener('wall:report', onReport);
  const topUrl = win.webContents.getURL();
  win.destroy();
  return { got, frameUrls, topUrl, opens, hits: [...canaryHits], served, mine, other, reg };
}

(async () => {
  app.on('window-all-closed', () => {});
  await app.whenReady();
  await new Promise((r) => canary.listen(0, '127.0.0.1', r));
  for (const kind of ['page', 'html-preview']) {
    console.log(`\n=== kind: ${kind} ===`);
    const x = await run(kind, probe);
    const p = x.got.probe?.results ?? {};
    const tag = (s) => `${kind}: ${s}`;
    check(tag('frame loads from ycwall:// and its postMessage reaches the host'), !!x.got.probe, JSON.stringify(Object.keys(p)));
    check(tag('the app\'s own policy (frame-src) allowed the wall frame, and the host accepted only the real frame, dropping the forger'), x.got.host?.accepted === 1 && x.got.host?.rejected >= 1, JSON.stringify(x.got.host));
    check(tag('opaque origin'), p.origin === 'null', `origin=${p.origin}`);
    check(tag('cannot read the app\'s DOM'), /^THROWS/.test(p.parentDocument), p.parentDocument);
    check(tag('cannot read the app\'s storage'), /^THROWS/.test(p.parentLocalStorage), p.parentLocalStorage);
    check(tag('cannot reach the preload bridge via the app window (top.claude)'), /^THROWS/.test(p.topClaude), p.topClaude);
    check(tag('no preload bridge, no node, in the frame itself (window.claude / require / process)'), p.ownClaude === 'undefined' && p.ownRequire === 'undefinedundefined', `${p.ownClaude} ${p.ownRequire}`);
    check(tag('no storage of its own'), /^THROWS/.test(p.ownLocalStorage), p.ownLocalStorage);
    check(tag('cannot read a sibling wall frame'), /^THROWS/.test(p.sibling), p.sibling);
    check(tag('cannot navigate the top window (still the app page)'), /^THROWS|no-throw/.test(p.topNavigate) && x.topUrl.startsWith('file:') && !x.frameUrls.some((u) => u.includes('example.invalid')), `topUrl=${x.topUrl.slice(0, 40)}`);
    check(tag('cannot navigate itself: still on its own ycwall address'), x.frameUrls.includes(x.mine.url), JSON.stringify(x.frameUrls));
    check(tag('cannot reach file: or the app (fetch)'), p.fetchFile === 'blocked' && p.fetchApp === 'blocked', `${p.fetchFile}/${p.fetchApp}`);
    check(tag('cannot fetch another page\'s wall address, nor load it as script or frame; that document was never served'), p.fetchOtherWall === 'blocked' && p.otherScript !== 'LOADED' && !x.served[new URL(x.other.url).hostname], `${p.fetchOtherWall}/${p.otherScript} served=${JSON.stringify(x.served[new URL(x.other.url).hostname] ?? 0)}`);
    check(tag('network is closed: fetch and external script blocked, canary never hit'), p.fetchCanary === 'blocked' && p.canaryScript !== 'LOADED' && x.hits.length === 0, `hits=${x.hits.length}`);
    check(tag('popups: ' + (kind === 'page' ? 'blocked' : 'allowed to ask, and the app\'s open handler (not the page) decides')), kind === 'page' ? p.popup === 'blocked' : (p.popup === 'blocked' || x.opens >= 1), `popup=${p.popup} handlerCalls=${x.opens}`);
  }
  // A page that reloads itself still draws (the reason strict one-shot was relaxed).
  {
    console.log('\n=== reload ===');
    let reloaded = false;
    const reg = createWallRegistry();
    if (protocol.isProtocolHandled('ycwall')) protocol.unhandle('ycwall'); protocol.handle('ycwall', wallRequestHandler(reg));
    const win = new BrowserWindow({ show: false, webPreferences: { preload: path.join(tmp, 'preload.js'), contextIsolation: true, sandbox: true } });
    secureAppWindow(win, { devServerUrl: '', mainDir: path.join(build, 'main'), log: () => {} }); sealPageFrames(win.webContents);
    const onReport = (e, o) => { if (o.type === 'reloaded') reloaded = true; };
    ipcMain.on('wall:report', onReport);
    const f = path.join(tmp, 'host-reload.html'); fs.writeFileSync(f, hostHtml(buildAppCsp()));
    await win.loadFile(f);
    const d = reg.open({ kind: 'page', document: reloader, ownerKey: 'window:1' }), e = reg.open({ kind: 'page', document: forger, ownerKey: 'window:1' });
    await win.webContents.executeJavaScript(`window.__go('page','${d.url}','${e.url}')`);
    for (let i = 0; i < 40 && !reloaded; i++) await sleep(100);
    check('a page that calls location.reload() draws again (the frame guard allows the same address, the registry serves it again)', reloaded);
    ipcMain.removeListener('wall:report', onReport); win.destroy();
  }
  // Opened OUTSIDE any frame: the header's own sandbox still gives an opaque origin.
  {
    console.log('\n=== opened outside the frame ===');
    const reg = createWallRegistry();
    if (protocol.isProtocolHandled('ycwall')) protocol.unhandle('ycwall'); protocol.handle('ycwall', wallRequestHandler(reg));
    const win = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, sandbox: true } });
    win.webContents.on('will-navigate', (e, u) => { if (!u.startsWith('ycwall:')) e.preventDefault(); });
    const o = reg.open({ kind: 'page', document: probe(`http://127.0.0.1:${canary.address().port}`, 'ycwall://x/'), ownerKey: 'window:1' });
    await win.loadURL(o.url); await sleep(1500);
    let tp = {}; try { tp = JSON.parse(win.webContents.getTitle()); } catch {}
    check('a wall address opened top-level (not in a frame) still has an opaque origin and no storage, through the header sandbox', tp.origin === 'null' && /^THROWS/.test(tp.ownLocalStorage), `origin=${tp.origin} storage=${tp.ownLocalStorage}`);
    // A closed token no longer serves.
    reg.close(o.token ?? new URL(o.url).hostname);
    await win.loadURL(o.url).catch(() => {}); await sleep(300);
    const body = await win.webContents.executeJavaScript('document.body.innerText').catch(() => '');
    check('a closed token answers 404 ("not found"), not the document', /not found/.test(body), JSON.stringify(body).slice(0, 40));
    win.destroy();
  }
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  canary.close();
  app.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error('CHECK ERROR', e); app.exit(2); });
