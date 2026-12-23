// TRIAL (never merge as is): serves one open document's editor to a paired phone. Each document gets its own port, so its
// own origin, as office://<token> gives it on the computer. Only a browser holding the key from office:open is answered.
import http from 'node:http';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { randomBytes, timingSafeEqual } from 'node:crypto';

const zip = promisify(gzip);
type Handler = (req: Request) => Promise<Response>;
interface Door { port: number; key: string; server: http.Server }

let handler: Handler | null = null;
export const setPhoneDoorHandler = (h: Handler): void => { handler = h; };
const doors = new Map<string, Door>();
/** Gzipped editor files; the largest is 16 MB raw and every open asks for the same few. */
const zipped = new Map<string, Buffer>();
const MAX_BODY = 60 * 1024 * 1024;

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Runs first in the editor page. Finishes a half-typed cell before a save is judged; gives slides the whole screen. */
const PHONE_SCRIPT = `(function(){
  function find(w){ try { var a=(w.Asc&&w.Asc.editor)||w.editor; if(a&&a.asc_registerCallback) return a; for(var i=0;i<w.frames.length;i++){var r=find(w.frames[i]); if(r) return r;} } catch(e){} return null; }
  window.addEventListener('message',function(e){ var t=e.data&&e.data.type; if(e.source!==window.parent||(t!=='yc:office-journal'&&t!=='yc:office-save')) return;
    var a=find(window); if(a&&a.asc_closeCellEditor) try{a.asc_closeCellEditor();}catch(x){} });
  var n=0, timer=setInterval(function(){ var a=find(window); if(++n>400) clearInterval(timer);
    if(!window.__ycDrawn||!a) return; clearInterval(timer);
    if(a.ShowThumbnails&&a.asc_ShowNotes) try{ a.ShowThumbnails(false); a.asc_ShowNotes(false); window.dispatchEvent(new Event('resize')); }catch(x){} },150);
})();`;

async function answer(token: string, door: Door, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://door');
  const cookie = `yco${door.port}`;
  const held = (req.headers.cookie ?? '').split(/; */).find((c) => c.startsWith(`${cookie}=`))?.slice(cookie.length + 1) ?? '';
  const given = url.searchParams.get('k') ?? '';
  if (!handler || !(same(held, door.key) || same(given, door.key))) { res.writeHead(404).end(); return; }
  const chunks: Buffer[] = [];
  let size = 0;
  if (req.method === 'POST') for await (const c of req) { size += (c as Buffer).length; if (size > MAX_BODY) { res.writeHead(413).end(); return; } chunks.push(c as Buffer); }
  if (url.pathname === '/yc-phone.js') { res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }).end(PHONE_SCRIPT); return; }
  const answered = await handler(new Request(`office://${token}${url.pathname}${url.search}`, {
    method: req.method === 'POST' ? 'POST' : 'GET',
    ...(req.method === 'POST' ? { body: Buffer.concat(chunks), headers: { 'content-type': req.headers['content-type'] ?? 'application/octet-stream' } } : {}),
  }));
  const headers: Record<string, string> = {};
  answered.headers.forEach((v, k) => { headers[k] = v; });
  let body: Buffer = Buffer.from(await answered.arrayBuffer());
  if (url.pathname === '/index.html') body = Buffer.from(body.toString('utf8').replace('<head>', '<head><script src="yc-phone.js"></script>'));
  const fixed = answered.status === 200 && req.method === 'GET' && !/^\/(asc\/|upload\/|yc-settings|yc-fonts|index\.html$)/.test(url.pathname);
  if (fixed) headers['cache-control'] = 'private, max-age=86400';
  if (/javascript|css|html|json|svg|plain/.test(headers['content-type'] ?? '') && body.length > 2048 && /gzip/.test(String(req.headers['accept-encoding'] ?? ''))) {
    const known = fixed ? zipped.get(url.pathname) : undefined;
    body = known ?? await zip(body, { level: 5 });
    if (fixed && !known) zipped.set(url.pathname, body);
    headers['content-encoding'] = 'gzip';
  }
  if (given) headers['set-cookie'] = `${cookie}=${door.key}; HttpOnly; SameSite=Strict; Path=/`;
  headers['content-length'] = String(body.length);
  res.writeHead(answered.status, headers).end(body);
}

export async function openPhoneDoor(token: string, at: { bind?: string; firstPort: number }, live: (token: string) => boolean): Promise<{ port: number; key: string }> {
  for (const [t, d] of doors) if (!live(t)) { doors.delete(t); d.server.closeAllConnections(); await new Promise<void>((r) => { d.server.close(() => r()); }); }
  const open = doors.get(token);
  if (open) return { port: open.port, key: open.key };
  const taken = new Set([...doors.values()].map((d) => d.port));
  for (let port = at.firstPort; port < at.firstPort + 8; port++) {
    if (taken.has(port)) continue;
    const door: Door = { port, key: randomBytes(24).toString('hex'), server: http.createServer() };
    door.server.on('request', (req, res) => { answer(token, door, req, res).catch((e) => { console.warn('[office-phone-door]', String(e)); if (!res.headersSent) res.writeHead(500); res.end(); }); });
    const ok = await new Promise<boolean>((r) => { door.server.once('error', () => r(false)); door.server.listen(port, at.bind, () => r(true)); });
    if (ok) { doors.set(token, door); return { port, key: door.key }; }
  }
  throw new Error('no free port for the phone editor');
}
