// Serves a built workbench, adding lab.js to the page and keeping its last report at /__read.
// server.mjs FOLDER [PORT] [FILE]: FILE takes the place of the workbench's one Office file, so each kind can be opened.
import http from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
const [root, port = '5400', office] = process.argv.slice(2);
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.woff2': 'font/woff2', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.wasm': 'application/wasm' };
const states = {};
http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/__state') { states[url.searchParams.get('who')] = url.searchParams.get('d'); res.end('ok'); return; }
  if (url.pathname === '/__read') { res.setHeader('content-type', 'application/json'); res.end(states[url.searchParams.get('who')] ?? '{}'); return; }
  if (url.pathname === '/__lab.js') { res.setHeader('content-type', 'text/javascript'); res.end(readFileSync(new URL('./lab.js', import.meta.url))); return; }
  const file = join(root, url.pathname === '/' ? 'index.html' : normalize(decodeURIComponent(url.pathname)));
  if (!existsSync(file) || statSync(file).isDirectory()) { res.statusCode = 404; res.end(); return; }
  res.setHeader('content-type', TYPES[extname(file)] ?? 'application/octet-stream');
  if (office && file.endsWith('.js')) { res.end(readFileSync(file, 'utf8').replaceAll('Garden plan.docx', office)); return; }
  if (!file.endsWith('index.html')) { res.end(readFileSync(file)); return; }
  res.end(readFileSync(file, 'utf8').replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/i, '').replace('<head>', '<head><script src="/__lab.js"></script>'));
}).listen(Number(port), '127.0.0.1', () => console.log('bench on ' + port));
