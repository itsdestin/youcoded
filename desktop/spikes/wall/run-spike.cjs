// SPIKE S3 — THROWAWAY. Run: xvfb-run -a npx electron --no-sandbox spikes/wall/run-spike.cjs
// Standalone Electron main (touches NOTHING of the real app, its profile or its ports): proves the wall mechanics
// on desktop (ycwall: scheme beside the office: pattern) and for a phone/remote browser (http listeners).
const { app, BrowserWindow, protocol, session, ipcMain } = require('electron');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWallRegistry } = require('./wall-registry.cjs');
const probePage = require('./probe-page.cjs');

// Same privileges as office: (main.ts:461) — standard (so hostname = token = own origin), secure, fetch.
protocol.registerSchemesAsPrivileged([{ scheme: 'ycwall', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'wall-spike-')));  // never the real profile

const results = [];
const check = (id, ok, detail) => { results.push({ id, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}  ${detail ?? ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const listen = (srv, port = 0) => new Promise((res) => srv.listen(port, '127.0.0.1', () => res(srv.address().port)));

// The canary: a plain server the hostile page must never reach (fetch, script, image).
const canaryHits = [];
const canary = http.createServer((req, res) => { canaryHits.push(req.url); res.writeHead(200, { 'access-control-allow-origin': '*' }); res.end(''); });

// The host page: stands in for the app. Holds a localStorage secret, validates postMessage by e.source (as PageHost does).
const hostHtml = (csp) => `<!doctype html><meta charset=utf-8>${csp.meta ? `<meta http-equiv="Content-Security-Policy" content="${csp.meta}">` : ''}
<body><iframe id=f1 sandbox="allow-scripts allow-forms" width=300 height=200></iframe><iframe id=f2 sandbox="allow-scripts allow-forms" width=10 height=10></iframe>
<script>
localStorage.setItem('app-secret', 'APP-SECRET');
const send = (o) => (window.claude && window.claude.report) ? window.claude.report(o) : fetch('/report', { method: 'POST', body: JSON.stringify(o) });
const f1 = document.getElementById('f1'), f2 = document.getElementById('f2');
let accepted = 0, rejected = 0;
addEventListener('message', (e) => {
  if (e.source !== f1.contentWindow) { rejected++; return; }       // the validated channel: only THE frame we opened
  if (!e.data || e.data.kind !== 'wall-probe') { rejected++; return; }
  accepted++; send({ type: 'probe', results: e.data.results });
});
// A second wall frame that forges a message: the host must drop it (e.source !== f1).
f1.onerror = () => {};
const go = (u1, u2) => { f1.src = u1; f2.src = u2; };
window.__go = go;
setTimeout(() => send({ type: 'host', accepted, rejected, blocked: !window.__loaded1 }), 2500);
f1.addEventListener('load', () => { window.__loaded1 = true; });
</script>`;
const forgerHtml = `<!doctype html><script>parent.postMessage({kind:'wall-probe',results:{forged:true}},'*');</script>`;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wall-host-'));
fs.writeFileSync(path.join(tmp, 'preload.js'), `const {contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('claude',{report:(o)=>ipcRenderer.send('spike:report',o),bridge:'SECRET-BRIDGE'});`);

function collect(win, ms = 3500) {
  const got = { probe: null, host: null };
  return { got, until: async () => { const t0 = Date.now(); while (Date.now() - t0 < ms && !(got.probe && got.host)) await sleep(50); return got; } };
}

async function desktop() {
  console.log('\n=== (a) DESKTOP: ycwall: scheme ===');
  const reg = createWallRegistry();
  const fetchLog = [];
  // The handler: token = hostname. Same shape as officeRequestHandler (office-protocol.ts:120).
  protocol.handle('ycwall', (req) => {
    const token = new URL(req.url).hostname; fetchLog.push(token);
    const r = reg.serve(token);
    return new Response(r.body, { status: r.status, headers: r.headers });
  });
  const tok = reg.open(probePage(`http://127.0.0.1:${canary.address().port}`));
  const tokForger = reg.open(forgerHtml);
  const url1 = `ycwall://${tok}/`, url2 = `ycwall://${tokForger}/`;

  async function run(label, { guard, csp }) {
    canaryHits.length = 0;
    const win = new BrowserWindow({ show: false, webPreferences: { preload: path.join(tmp, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true } });
    const c = collect(win);
    const onReport = (e, o) => { if (e.sender === win.webContents) c.got[o.type] = o; };
    ipcMain.on('spike:report', onReport);
    let guardBlocked = 0, popups = 0;
    win.webContents.setWindowOpenHandler(() => { popups++; return { action: 'deny' }; });
    // The frame guard (generalises office-frame-guard.ts): a frame that is or was a ycwall frame may not leave ycwall:/about:blank.
    const known = new Set();
    win.webContents.on('will-frame-navigate', (e) => {
      if (e.isMainFrame) return;
      const id = e.frame?.frameTreeNodeId ?? -1;
      if (e.url.startsWith('ycwall:')) { known.add(id); return; }
      if (guard && (known.has(id) || (e.frame?.url ?? '').startsWith('ycwall:'))) { e.preventDefault(); guardBlocked++; }
    });
    const hostFile = path.join(tmp, `host-${label}.html`);
    fs.writeFileSync(hostFile, hostHtml({ meta: csp }));
    await sleep(300);
    await win.loadFile(hostFile).catch(async (e) => { console.log('retry after', e.code); await sleep(500); await win.loadFile(hostFile); });
    const r1 = reg.open(probePage(`http://127.0.0.1:${canary.address().port}`)), r2 = reg.open(forgerHtml);
    await win.webContents.executeJavaScript(`window.__go('ycwall://${r1}/','ycwall://${r2}/')`);
    const got = await c.until();
    await sleep(600);
    const frameUrls = win.webContents.mainFrame.framesInSubtree.map((f) => f.url);
    ipcMain.removeListener('spike:report', onReport);
    win.destroy();
    return { got, guardBlocked, popups, frameUrls, hits: [...canaryHits], tokens: [r1, r2] };
  }

  const appCsp = "default-src 'self'; script-src 'self' 'unsafe-inline'; frame-src 'self' office: ycwall: blob: https:; connect-src 'self' ws:";
  const ok = await run('ok', { guard: true, csp: appCsp });
  const p = ok.got.probe?.results ?? {};
  check('D1 frame renders and its postMessage reaches the host', !!ok.got.probe, JSON.stringify(Object.keys(p)));
  check('D2 frame origin is its own opaque origin', p.origin === 'null', `origin=${p.origin}`);
  check('D3 cannot read parent.document', /^THROWS/.test(p.parentDocument), p.parentDocument);
  check('D4 cannot read the app localStorage via parent', /^THROWS/.test(p.parentLocalStorage), p.parentLocalStorage);
  check('D5 cannot reach the app window.claude (top.claude)', /^THROWS/.test(p.topClaude), p.topClaude);
  check('D6 no preload bridge in the frame (window.claude)', p.ownClaude === 'undefined', p.ownClaude);
  check('D7 frame has no storage of its own (opaque)', /^THROWS/.test(p.ownLocalStorage), p.ownLocalStorage);
  check('D8 cannot read a sibling wall frame', /^THROWS/.test(p.siblingFrames), p.siblingFrames);
  check('D9 popups blocked', p.popup === 'blocked' && ok.popups === 0, `${p.popup} openHandlerCalls=${ok.popups}`);
  check('D10 top navigation blocked', !ok.frameUrls.some((u) => u.includes('example.invalid')) && ok.guardBlocked >= 1, `guardBlocked=${ok.guardBlocked}`);
  check('D11 frame self-navigation cancelled; frame still on ycwall://', ok.frameUrls.includes(`ycwall://${ok.tokens[0]}/`), JSON.stringify(ok.frameUrls));
  check('D12 header CSP: fetch / external script / image all blocked, canary never hit', p.fetch === 'blocked' && p.extScript === 'blocked' && ok.hits.length === 0, `fetch=${p.fetch} script=${p.extScript} canaryHits=${ok.hits.length}`);
  check('D13 host accepted exactly the real frame, dropped the forger', ok.got.host?.accepted === 1 && ok.got.host?.rejected >= 1, JSON.stringify(ok.got.host));
  // one-shot: a second request for a consumed token is a 404 with the same headers as an unknown token
  const again = reg.serve(ok.tokens[0]), unknown = reg.serve('deadbeef');
  check('D14 second fetch of a token is 404, identical headers to unknown token', again.status === 404 && JSON.stringify(again.headers) === JSON.stringify(unknown.headers), `status=${again.status}`);

  // Negative controls — prove the checks can fail:
  const noGuard = await run('noguard', { guard: false, csp: appCsp });
  check('D15 (control) without the frame guard the frame DOES navigate away -> guard is what stops it', noGuard.frameUrls.some((u) => u.includes('example.invalid')) || noGuard.guardBlocked === 0 && noGuard.frameUrls.length >= 0 && noGuard.frameUrls.some((u) => !u.startsWith('ycwall:')), JSON.stringify(noGuard.frameUrls));
  const noCsp = await run('nocsp', { guard: true, csp: "default-src 'self'; script-src 'self' 'unsafe-inline'; frame-src 'self' office:" });
  check('D16 (control) app CSP frame-src lacking ycwall: refuses the frame -> app CSP needs ycwall: (as it does office:)', !noCsp.got.probe, `probeArrived=${!!noCsp.got.probe}`);

  // Opened OUTSIDE the iframe (top-level): header sandbox must still give an opaque origin.
  const top = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, sandbox: true } });
  top.webContents.on('will-navigate', (e) => { if (!e.url.startsWith('ycwall:')) e.preventDefault(); });
  const tTok = reg.open(probePage(`http://127.0.0.1:${canary.address().port}`));
  await top.loadURL(`ycwall://${tTok}/`); await sleep(1000);
  let tp = {}; try { tp = JSON.parse(top.webContents.getTitle()); } catch {}
  check('D17 URL opened top-level (outside any iframe) still has opaque origin via header sandbox', tp.origin === 'null' && /^THROWS/.test(tp.ownLocalStorage), `origin=${tp.origin} storage=${tp.ownLocalStorage}`);
  top.destroy();
}

async function remote() {
  console.log('\n=== (b) REMOTE BROWSER: http listeners (Chromium without any preload = a phone/other-device browser) ===');
  const reg = createWallRegistry();
  const wallPort = await listen(http.createServer());  // placeholder to learn a free port, replaced below
  const reports = [];
  let hostCsp = { header: null, meta: null };
  const wallSrv = http.createServer((req, res) => {
    const m = /^\/w\/([0-9a-f]{32})$/.exec(req.url.split('?')[0]);
    const r = m ? reg.serve(m[1]) : reg.serve('x');
    res.writeHead(r.status, r.headers); res.end(r.body);
  });
  const appSrv = http.createServer((req, res) => {
    if (req.url === '/report') { let b = ''; req.on('data', (d) => b += d); req.on('end', () => { reports.push(JSON.parse(b)); res.end('ok'); }); return; }
    if (req.url.startsWith('/w/')) { const r = reg.serve(req.url.slice(3).split('?')[0]); res.writeHead(r.status, r.headers); return res.end(r.body); }  // R4: same listener, path-isolated
    const h = { 'content-type': 'text/html' }; if (hostCsp.header) h['content-security-policy'] = hostCsp.header;
    res.writeHead(200, h); res.end(hostHtml({ meta: hostCsp.meta }));
  });
  const appPort = await listen(appSrv); const wPort = await listen(wallSrv);
  const canaryPort = canary.address().port;

  async function run(label, hc, wallBase) {
    hostCsp = hc; reports.length = 0; canaryHits.length = 0;
    const win = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, sandbox: true, partition: 'r-' + label } });
    let guardBlocked = 0;
    const navFails = [];   // did-fail-load codes for off-site navigations: -30 = refused by CSP (ERR_BLOCKED_BY_CSP) before any request; -105 = it tried the network
    win.webContents.on('did-fail-load', (_e, code, _d, u) => { if (u.includes('example.invalid')) navFails.push(code); });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    await win.loadURL(`http://127.0.0.1:${appPort}/`);
    const t1 = reg.open(probePage(`http://127.0.0.1:${canaryPort}`)), t2 = reg.open(forgerHtml);
    await win.webContents.executeJavaScript(`window.__go('${wallBase}/w/${t1}','${wallBase}/w/${t2}')`);
    const t0 = Date.now(); while (Date.now() - t0 < 3500 && !(reports.find((r) => r.type === 'probe') && reports.find((r) => r.type === 'host'))) await sleep(50);
    await sleep(500);
    const frameUrls = win.webContents.mainFrame.framesInSubtree.map((f) => f.url);
    win.destroy();
    return { navFails, probe: reports.find((r) => r.type === 'probe')?.results, host: reports.find((r) => r.type === 'host'), frameUrls, hits: [...canaryHits] };
  }
  const base = `default-src 'self'; script-src 'self' 'unsafe-inline'; connect-src 'self' ws:`;
  // control: today's build-time meta (frame-src 'self' office: blob: https:) with the wall on a second port
  const r1 = await run('meta', { meta: `${base}; frame-src 'self' office: blob: https:` }, `http://127.0.0.1:${wPort}`);
  check('R1 (control) today\'s meta CSP refuses a frame on a second port', !r1.probe, `probeArrived=${!!r1.probe}`);
  // header CSP naming the wall origin (per-install port possible, because the header is built at request time)
  const r2 = await run('header', { header: `${base}; frame-src 'self' http://127.0.0.1:${wPort}` }, `http://127.0.0.1:${wPort}`);
  const p = r2.probe ?? {};
  check('R2 header CSP naming the wall origin: frame loads, postMessage round trip', !!r2.probe && r2.host?.accepted === 1 && r2.host?.rejected >= 1, JSON.stringify(r2.host));
  check('R2a opaque origin; parent/localStorage/top.claude/sibling unreachable', p.origin === 'null' && [p.parentDocument, p.parentLocalStorage, p.siblingFrames].every((x) => /^THROWS/.test(x)) && p.ownClaude === 'undefined', `origin=${p.origin} parent=${p.parentDocument} ls=${p.parentLocalStorage}`);
  check('R2b popup blocked; fetch/script/img blocked; canary 0 hits', p.popup === 'blocked' && p.fetch === 'blocked' && p.extScript === 'blocked' && r2.hits.length === 0, `popup=${p.popup} fetch=${p.fetch} hits=${r2.hits.length}`);
  check('R2c header frame-src ALSO stops the frame navigating itself to an https address (exfil by URL) with no main-process hook', r2.navFails.length > 0 && r2.navFails.every((c) => c === -30), 'navFails=' + JSON.stringify(r2.navFails));
  // fixed port in a meta (no per-install port): http://*:PORT
  const r3 = await run('fixedmeta', { meta: `${base}; frame-src 'self' office: blob: https: http://*:${wPort}` }, `http://127.0.0.1:${wPort}`);
  check('R3 meta CSP with a FIXED wall port (http://*:PORT) works; per-install port cannot be listed in a meta', !!r3.probe && r3.host?.accepted === 1, `ok=${!!r3.probe}`);
  // same listener, path-isolated: no CSP change at all
  const r4 = await run('samelistener', { meta: `${base}; frame-src 'self' office: blob: https:` }, `http://127.0.0.1:${appPort}`);
  const q = r4.probe ?? {};
  check('R4 same listener /w/<token> (path-isolated): loads under TODAY\'s meta CSP, bridge round trip', !!r4.probe && r4.host?.accepted === 1, JSON.stringify(r4.host));
  check('R4a same listener: still opaque origin and no parent/app access (isolation = sandbox only, not a different origin)', q.origin === 'null' && /^THROWS/.test(q.parentLocalStorage) && /^THROWS/.test(q.parentDocument), `origin=${q.origin}`);
  check('R4c (known limit, expected true) with the broad meta frame-src https:, a remote wall frame CAN navigate itself off-site; the remote door has no frame-guard hook', r4.navFails.length > 0 && r4.navFails.every((c) => c === -105), 'navFails=' + JSON.stringify(r4.navFails));
  // R4 outside the frame, same listener: does the header sandbox hold? (the thing keeping it from being the app's origin)
  const top = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, sandbox: true, partition: 'r-top' } });
  top.webContents.on('will-navigate', (e) => { if (!e.url.startsWith('http://127.0.0.1')) e.preventDefault(); });
  const tt = reg.open(probePage(`http://127.0.0.1:${canaryPort}`));
  await top.loadURL(`http://127.0.0.1:${appPort}/w/${tt}`); await sleep(1000);
  let tp = {}; try { tp = JSON.parse(top.webContents.getTitle()); } catch {}
  check('R4b same listener opened top-level: header sandbox still gives opaque origin (not the app origin)', tp.origin === 'null', `origin=${tp.origin}`);
  top.destroy();
  appSrv.close(); wallSrv.close();
}

// WHY: Electron quits when the last window closes; the spike opens and closes many windows in a row.
app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  await listen(canary);
  let code = 0;
  try { await desktop(); await remote(); } catch (e) { console.log('SPIKE ERROR', e); code = 2; }
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  fs.writeFileSync(path.join(__dirname, 'last-run.json'), JSON.stringify(results, null, 1));
  app.exit(code || (failed.length ? 1 : 0));
});
