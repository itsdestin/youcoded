// Passes everything to the workbench, adding lab.js to the page and keeping its last report at /__read.
import http from 'node:http';
import { readFileSync } from 'node:fs';
let state = '{}';
http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/__state') { state = url.searchParams.get('d'); res.end('ok'); return; }
  if (url.pathname === '/__read') { res.setHeader('content-type', 'application/json'); res.end(state); return; }
  if (url.pathname === '/__clear') { state = '{}'; res.end('ok'); return; }
  if (url.pathname === '/__lab.js') { res.setHeader('content-type', 'text/javascript'); res.end(readFileSync(new URL('./lab.js', import.meta.url))); return; }
  http.get({ host: '127.0.0.1', port: 5343, path: req.url, headers: { accept: req.headers.accept ?? '*/*', host: '127.0.0.1:5343' } }, (up) => {
    const page = (up.headers['content-type'] ?? '').includes('text/html');
    const headers = { ...up.headers }; if (page) { delete headers['content-length']; delete headers['content-security-policy']; }
    res.writeHead(up.statusCode, headers);
    if (!page) { up.pipe(res); return; }
    let body = ''; up.on('data', (c) => { body += c; }); up.on('end', () => res.end(body.replace(/<meta[^>]*Content-Security-Policy[^>]*>/i, '').replace('<head>', '<head><script src="/__lab.js"></script>')));
  }).on('error', (e) => { res.statusCode = 502; res.end(String(e)); });
}).listen(5400, '0.0.0.0', () => console.log('bench on 5400'));
