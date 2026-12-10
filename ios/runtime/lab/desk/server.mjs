// desk/server.mjs — stands in for the iPhone app on a computer, so the phone's own lab files (../box.html,
// ../box-worker.mjs) run unchanged in Chromium before a build is sent to the phone.
// It does what LabRunner.swift and LabRelay.swift do: serves the lab's files with the same isolation headers and
// byte ranges, answers name lookups, and carries the box's connections with the same wire format (LabRelay.swift).
//   node server.mjs <unkernel dist folder> <alpine image file> [box.html query, e.g. mem=1024]
import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path'; import net from 'node:net'; import dns from 'node:dns/promises';
import { createRequire } from 'node:module';
const here = path.dirname(new URL(import.meta.url).pathname);
const require = createRequire(path.join(here, '../../../../desktop/'));
const { WebSocketServer } = require('ws'); const { chromium } = require('playwright-core');
const [uk, distro, query = ''] = process.argv.slice(2);
const TOKEN = 'desk'; const WINDOW = 16;
const XTERM = { '/xterm/xterm.js': '@xterm/xterm/lib/xterm.js', '/xterm/xterm.css': '@xterm/xterm/css/xterm.css', '/xterm/addon-fit.js': '@xterm/addon-fit/lib/addon-fit.js' };
// A page file is looked for in the lab's folder, then in the box's page folder (../../box/page): on the phone both
// are copied into one folder (build-resources.sh), so they load each other by bare name.
const own = (u) => { if (!/^\/[\w-]+\.(html|mjs)$/.test(u)) return null; for (const d of ['..', '../../box/page']) { const f = path.join(here, d, u.slice(1)); if (fs.existsSync(f)) return f; } return null; };
const files = (u) => own(u) || (XTERM[u] ? path.join(here, '../../../../desktop/node_modules', XTERM[u]) : u.startsWith('/uk/') ? path.join(uk, u.slice(4)) : u === '/distro/alpine' ? distro : null);
const types = { '.html': 'text/html', '.mjs': 'text/javascript', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm' };
const iso = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cross-Origin-Resource-Policy': 'same-origin' };
const srv = http.createServer(async (q, r) => {
  const u = new URL(q.url, 'http://x');
  if (u.pathname === '/lookup') { let a = []; try { a = await dns.resolve4(u.searchParams.get('name')); } catch { /* benign: an unknown name answers with an empty list, as the app does */ } r.writeHead(200, { 'Content-Type': 'application/json', ...iso }); r.end(JSON.stringify(a)); return; }
  const f = files(u.pathname); if (!f || !fs.existsSync(f)) { r.writeHead(404, iso); return r.end(); }
  const size = fs.statSync(f).size; const m = /bytes=(\d+)-(\d*)/.exec(q.headers.range || '');
  const head = { 'Content-Type': types[path.extname(f)] || 'application/octet-stream', 'Accept-Ranges': 'bytes', ...iso };
  if (m) { const a = +m[1], b = Math.min(m[2] ? +m[2] : size - 1, size - 1); r.writeHead(206, { ...head, 'Content-Range': `bytes ${a}-${b}/${size}`, 'Content-Length': b - a + 1 }); fs.createReadStream(f, { start: a, end: b }).pipe(r); }
  else { r.writeHead(200, { ...head, 'Content-Length': size }); fs.createReadStream(f).pipe(r); }
});
const wss = new WebSocketServer({ server: srv }); let conns = 0, bytes = 0, stalls = 0;
wss.on('connection', (ws) => {
  let s = null, waiting = 0;
  ws.on('message', (d, isBinary) => {
    if (isBinary) { s?.write(d); return; }
    const text = d.toString();
    if (text === 'ack') { waiting = Math.max(0, waiting - 1); if (waiting < WINDOW) s?.resume(); return; }
    if (text === 'end') { s?.end(); return; }
    const p = text.split(' ');
    if (s || p.length !== 4 || p[0] !== 'open' || p[1] !== TOKEN) { ws.close(); return; }
    conns++;
    s = net.connect({ host: p[2], port: +p[3] });
    s.on('connect', () => ws.send('open'));
    s.on('data', (c) => { bytes += c.length; waiting++; ws.send(c); if (waiting >= WINDOW) { stalls++; s.pause(); } });
    s.on('end', () => { try { ws.send('end'); } catch { /* benign: the page already left */ } });
    s.on('error', (e) => { try { ws.send('error:' + e.message); } catch { /* benign: the page already left */ } });
    s.on('close', () => { try { ws.close(); } catch { /* benign */ } });
  });
  ws.on('close', () => s?.destroy());
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const port = srv.address().port;
// RIG=<module>: a test rig that needs more than the page (the box bridge's desk test, ../../box/desk/). Its
// `before()` may add to the page's query; its `after(page)` runs once the page is loaded and decides when to stop.
const rig = process.env.RIG ? await import(path.resolve(process.env.RIG)) : null;
const rigQuery = rig?.before ? await rig.before({ port, token: TOKEN }) : '';
const b = await chromium.launch({ headless: true });
const p = await b.newPage(); let done; const fin = new Promise((r) => (done = r));
p.on('console', (m) => { const t = m.text(); if (t.startsWith('LAB ')) { console.log(t.slice(4, 900)); if (t.includes('"done":true')) done(); } else console.log('[console]', t.slice(0, 240)); });
p.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 300)));
p.on('crash', () => { console.log('PAGE CRASHED'); done(); });
// PAGE=box-term.html is the terminal screen (stage 5), at a phone's size. It has no end of its own, so the desk run
// waits for TYPE_AFTER (text on the terminal), types TYPE, waits WAIT_S, prints the terminal and saves SHOT.
const termMode = process.env.PAGE === 'box-term.html';
if (termMode) await p.setViewportSize({ width: 430, height: 800 });
await p.goto(`http://127.0.0.1:${port}/${process.env.PAGE || 'box.html'}?relay=${port}&token=${TOKEN}&${query}${rigQuery ? '&' + rigQuery : ''}`);
if (rig?.after) { await rig.after({ page: p }); await b.close(); process.exit(0); }
if (termMode) {
  const screen = () => p.evaluate(() => { let s = ''; const b = term.buffer.active; for (let i = 0; i < b.length; i++) s += b.getLine(i).translateToString(true) + '\n'; return s.replace(/\n+$/, ''); });
  const until = async (text, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if ((await screen()).includes(text)) return true; await new Promise((r) => setTimeout(r, 1000)); } return false; };
  for (const step of (process.env.STEPS || '').split('|||').filter(Boolean)) {
    const [wait, type] = step.split('>>>');
    console.log(`[step] wait for "${wait}": ${await until(wait, 240000)}`);
    if (type) { await p.evaluate((t) => w.postMessage({ in: t }), type.replace(/\\r/g, '\r')); }
  }
  await new Promise((r) => setTimeout(r, Number(process.env.WAIT_S || 5) * 1000));
  console.log('--- terminal\n' + await screen() + '\n--- link bar: ' + await p.evaluate(() => document.getElementById('linkText').textContent));
  if (process.env.SHOT) await p.screenshot({ path: process.env.SHOT });
  if (process.env.RAW) (await import('node:fs')).writeFileSync(process.env.RAW, await p.evaluate(() => rawTail));
  done();
}
await Promise.race([fin, new Promise((r) => setTimeout(r, 1200000))]);
// RUNS=2 loads the page a second time in the same browser: what a second start of the app finds on the box's disk.
for (let i = 1; i < Number(process.env.RUNS || 1); i++) { console.log('--- again'); const again = new Promise((r) => (done = r)); await p.reload(); await Promise.race([again, new Promise((r) => setTimeout(r, 1200000))]); }
console.log(`relay carried ${conns} connections, ${Math.round(bytes / 1048576)} MB in, paused ${stalls} times`);
await b.close(); process.exit(0);
