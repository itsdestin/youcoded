// The workbench's Office editor (scripts/office-workbench-server.mjs, on 4717 or YC_OFFICE_PORT) as a phone gets it: the phone scripts
// first in the page, and officelab.js reporting what the editor sees. Its last report is at /__read.
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { PHONE_SCRIPT } = require("../../desktop/dist/main/office/office-phone-page.js");
const { PHONE_TOUCH_SCRIPT } = require('../../desktop/dist/main/office/office-phone-touch.js');
// A page closed mid-request must not end this server.
process.on('uncaughtException', (e) => console.log('dropped', e.code || e));
process.on('unhandledRejection', (e) => console.log('dropped', e?.code || e));
let state = '{}', n = 0;
const waiting = new Map();
http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/__state') { let s = ''; for await (const c of req) s += c; state = s; res.end('ok'); return; }
  if (url.pathname === '/__read') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ...JSON.parse(state), served: n, waiting: [...waiting.values()] })); return; }
  if (url.pathname === '/__forget') { state = '{}'; n = 0; res.end('ok'); return; }
  if (url.pathname === '/yc-phone.js') { res.setHeader('content-type', 'text/javascript'); res.end(PHONE_SCRIPT + '\n' + PHONE_TOUCH_SCRIPT + '\n' + readFileSync(new URL('./officelab.js', import.meta.url))); return; }
  const id = ++n, began = Date.now();
  waiting.set(id, req.url);
  res.on('close', () => { waiting.delete(id); if (Date.now() - began > 1500 || !res.writableFinished) console.log(`${id} ${Date.now() - began}ms ${res.writableFinished ? 'sent' : 'CUT'} ${req.url.slice(0, 140)}`); });
  const from = await fetch(`http://127.0.0.1:${process.env.YC_OFFICE_PORT || 4717}${req.url}`).catch(() => null);
  if (!from) { res.statusCode = 502; res.end(); return; }
  const headers = Object.fromEntries([...from.headers].filter(([k]) => !/^(content-length|content-encoding|connection|transfer-encoding|keep-alive)$/.test(k)));
  let body = Buffer.from(await from.arrayBuffer());
  if (url.pathname === '/index.html' || url.pathname === '/') body = Buffer.from(body.toString('utf8').replace('<head>', '<head><script>history.replaceState(null,"","?phone=1")</script><script src="yc-phone.js"></script>'));
  res.writeHead(from.status, headers).end(body);
}).listen(Number(process.env.PHONE_OFFICE_PORT) || 4718, '127.0.0.1');
