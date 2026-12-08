import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path'; import net from 'node:net'; import dns from 'node:dns/promises';
import { createRequire } from 'node:module';
const require = createRequire('/home/destin/youcoded-dev/worktrees/sessions/89-iphone-app/youcoded/desktop/');
const { WebSocketServer } = require('ws'); const { chromium } = require('playwright-core');
const here = path.dirname(new URL(import.meta.url).pathname);
const distro = '/tmp/claude-1000/-home-destin-youcoded-dev/9e6bc0eb-070d-4c50-9053-21be1ee95d44/scratchpad/vm/cache/v0.3.0-261207-8a09fc1/alpine.erofs';
const files = (u) => (u === '/page.html' || u === '/page2.html' || u === '/box-worker.mjs') ? path.join(here, u.slice(1)) : u.startsWith('/uk/') ? path.join(here, '../uk/package/dist', u.slice(4)) : u === '/distro/alpine' ? distro : null;
const types = { '.html': 'text/html', '.mjs': 'text/javascript', '.wasm': 'application/wasm' };
const srv = http.createServer(async (q, r) => {
  const u = new URL(q.url, 'http://x');
  const iso = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cross-Origin-Resource-Policy': 'same-origin' };
  if (u.pathname === '/lookup') { try { const a = await dns.resolve4(u.searchParams.get('name')); r.writeHead(200, { 'Content-Type': 'application/json', ...iso }); r.end(JSON.stringify(a)); } catch { r.writeHead(404, iso); r.end(); } return; }
  const f = files(u.pathname); if (!f || !fs.existsSync(f)) { r.writeHead(404); return r.end(); }
  const size = fs.statSync(f).size; const m = /bytes=(\d+)-(\d*)/.exec(q.headers.range || '');
  const head = { 'Content-Type': types[path.extname(f)] || 'application/octet-stream', 'Accept-Ranges': 'bytes', ...iso };
  if (q.method === 'HEAD') { r.writeHead(200, { ...head, 'Content-Length': size }); return r.end(); }
  if (m) { const a = +m[1], b = m[2] ? +m[2] : size - 1; r.writeHead(206, { ...head, 'Content-Range': `bytes ${a}-${b}/${size}`, 'Content-Length': b - a + 1 }); fs.createReadStream(f, { start: a, end: b }).pipe(r); }
  else { r.writeHead(200, { ...head, 'Content-Length': size }); fs.createReadStream(f).pipe(r); }
});
const wss = new WebSocketServer({ server: srv, path: '/tcp' }); let conns = 0, bytes = 0;
wss.on('connection', (ws, q) => {
  const u = new URL(q.url, 'http://x'); conns++;
  const s = net.connect({ host: u.searchParams.get('host'), port: +u.searchParams.get('port') });
  s.on('connect', () => ws.send('open'));
  s.on('data', (d) => { bytes += d.length; ws.send(d); });
  s.on('end', () => { try { ws.send('end'); } catch {} });
  s.on('error', (e) => { try { ws.send('error:' + e.message); ws.close(); } catch {} });
  s.on('close', () => { try { ws.close(); } catch {} });
  ws.on('message', (d, isBinary) => { if (!isBinary && d.toString() === 'end') s.end(); else s.write(d); });
  ws.on('close', () => s.destroy());
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const b = await chromium.launch({ headless: true });
const p = await b.newPage(); let done; const fin = new Promise((r) => (done = r));
p.on('console', (m) => { const t = m.text(); if (t.startsWith('LAB ')) { console.log(t.slice(4, 700)); if (t.includes('"done":true')) done(); } else console.log('[console]', t.slice(0, 240)); });
p.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 300)));
p.on('crash', () => { console.log('PAGE CRASHED'); done(); });
await p.goto(`http://127.0.0.1:${srv.address().port}/${process.argv[3] || 'page.html'}?${process.argv[2] || ''}`);
await Promise.race([fin, new Promise((r) => setTimeout(r, 600000))]);
console.log(`relay carried ${conns} connections, ${Math.round(bytes / 1048576)} MB in`);
await b.close(); process.exit(0);
