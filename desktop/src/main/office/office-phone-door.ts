// Serves an open document's editor to a paired phone, which cannot reach office://<token>. Each document gets its own port, so
// its own origin, as each token has one on the computer. RemoteServer owns the doors: they listen on its address and end with it.
//
// Who is answered: the device that opened the document, by its network address. Anything of the document also needs the key
// office:open gave it, which KEY_SCRIPT adds to the editor's own requests: inside the phone apps the editor is a frame on
// another site, where phones refuse cookies, and any page or app can forge a Referer or Host. Program files, the same for
// everyone, need no key, and only a request on the PROGRAM list is ever kept or shared.
import http from 'node:http';
import { gzip } from 'node:zlib';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { PHONE_SCRIPT } from './office-phone-page';
import { PHONE_TOUCH_SCRIPT } from './office-phone-touch';

const zip = promisify(gzip);
type Handler = (req: Request) => Promise<Response>;
type Kind = 'word' | 'cell' | 'slide';
interface Held { token: string; key: string; device: string; peer: string; kind: Kind }
interface Door { port: number; server: http.Server; held?: Held }
interface ProgramFile { headers: Record<string, string>; body: Buffer }

/** A paired phone as the Office modules see it, by the negative id RemoteServer gives it. */
export interface PhoneWindow {
  isDestroyed(): boolean;
  send(channel: string, ...args: unknown[]): void;
  /** Ends it if the phone is out of reach, so whoever asks next can have its files; false while it is connected. */
  endIfAway(): boolean;
}
export const phoneWindows = new Map<number, PhoneWindow>();

/** Ports after the app's own; a phone rarely has more than a few documents open. */
export const PHONE_DOOR_OFFSET = 20;
export const PHONE_DOOR_COUNT = 8;
const MAX_BODY = 60 * 1024 * 1024;
/** Not pages: the door adds a script to each, so one zipped straight from disk would reach the phone without it. */
const PACKS = /\.(js|css|json|svg|wasm|ttf|otf|dic|aff)$/;

/** Decoded paths of the editor's own files. */
const PROGRAM = /^(sdkjs|web-apps|fonts|dictionaries|asc\/dictionaries)\/|^[\w-]+\.js$/;
/** No document in these, but this computer's own settings: the opener's device only. */
const SETTINGS = /^(yc-settings\.json|yc-fonts\/(css|file))$/;

let handler: Handler | null = null;
let editors = '';
/** Phones keep program files for a week, so the editor's version is in their address. */
let base = Promise.resolve('/e0');
/** The office:// handler, which phones are answered through too (office-protocol.ts). */
export function setPhoneDoorHandler(h: Handler, editorsDir: string): void {
  handler = h; editors = editorsDir;
  // benign: no add-on here, so nothing is served
  base = readFile(path.join(editorsDir, '..', 'manifest.json'), 'utf8').then((s) => `/e${String(JSON.parse(s).version).replace(/[^\w.-]/g, '')}`).catch(() => '/e0');
}

/**
 * First in every editor page. Puts the document's key on requests for its pictures; holds no secret itself.
 * And the editor numbers new content from 1 at every open, so after recovered typing a new piece would take a recovered
 * one's number and replace it (a picture vanishes, then the editor stops): each open numbers from the clock instead.
 */
const KEY_SCRIPT = `(function(){ var n=0, t=setInterval(function(){ var c=window.AscCommon&&AscCommon.g_oIdCounter; if(c){ var clear=c.Clear, on=function(){ c.m_nIdCounterEdit=Math.max(c.m_nIdCounterEdit,Date.now()-17e11); }; c.Clear=function(){ clear.apply(c,arguments); on(); }; on(); } if(c||++n>3000) clearInterval(t); },20);
  var w=window; try{ while(w.parent!==w&&w.parent.location.host===location.host) w=w.parent; }catch(e){}
  var k=new URLSearchParams(w.location.search).get('k'); if(!k) return;
  function add(u){ try{ var x=new URL(u,document.baseURI); if(x.origin===location.origin&&/^\\/(asc|upload)\\//.test(x.pathname)&&!x.searchParams.has('k')){ x.searchParams.set('k',k); return x.href; } }catch(e){} return u; }
  var o=XMLHttpRequest.prototype.open; XMLHttpRequest.prototype.open=function(){ arguments[1]=add(arguments[1]); return o.apply(this,arguments); };
  var f=window.fetch; if(f) window.fetch=function(u,i){ return f.call(this,typeof u==='string'?add(u):u,i); };
  var s=Object.getOwnPropertyDescriptor(HTMLImageElement.prototype,'src'); Object.defineProperty(HTMLImageElement.prototype,'src',{configurable:true,enumerable:true,get:s.get,set:function(v){ s.set.call(this,add(v)); }});
  var a=HTMLImageElement.prototype.setAttribute; HTMLImageElement.prototype.setAttribute=function(n,v){ return a.call(this,n,String(n).toLowerCase()==='src'?add(v):v); };
})();`;

/** Zipped program files; the largest is 16 MB raw and every open asks for the same few. */
const zipped = new Map<string, Buffer>();
/** Program files seen in earlier opens, per file type, so a phone can fetch them before Edit. */
const learned = new Map<Kind, Map<string, ProgramFile>>();
let warming: Promise<void> | null = null;

/** The heavy files every open asks for, zipped before a phone waits on them. One at a time: this runs beside real work. */
async function warm(): Promise<void> {
  const wanted = ['sdkjs/word', 'sdkjs/cell', 'sdkjs/slide', 'sdkjs/common/libfont/engine', 'sdkjs/common/zlib/engine', 'sdkjs/common/spell/spell', 'fonts',
    ...['document', 'spreadsheet', 'presentation'].map((k) => `web-apps/apps/${k}editor/main`)];
  // benign: a folder this add-on version lacks has nothing to warm.
  for (const dir of wanted) for (const name of await readdir(path.join(editors, dir)).catch(() => [] as string[])) {
    const at = `/${dir}/${name}`;
    if (!PACKS.test(name) || (dir === 'fonts' && !/^(Carlito|Liberation|Caladea)/.test(name)) || zipped.has(at)) continue;
    zipped.set(at, await zip(await readFile(path.join(editors, at)), { level: 6 }));
  }
}

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
/** An IPv4 address arrives as ::ffff:a.b.c.d when the listener is dual-stack. */
const plainPeer = (ip: string | undefined) => (ip ?? '').replace(/^::ffff:/i, '');
const kindOf = (file: string): Kind => (/^\.(xls|csv|ods)/i.test(path.extname(file)) ? 'cell' : /^\.(pp|odp)/i.test(path.extname(file)) ? 'slide' : 'word');

function learn(kind: Kind, at: string, file: ProgramFile): void {
  const seen = learned.get(kind) ?? new Map<string, ProgramFile>();
  learned.set(kind, seen);
  if (!seen.has(at)) seen.set(at, file);
}

const PRELOAD = `<!doctype html><script>(async()=>{const k=location.search.slice(1);const l=await(await fetch('yc-preload.json?'+k)).json();
let i=0;await Promise.all([0,1,2,3].map(async()=>{while(i<l.length){const u=l[i++];try{await(await fetch(u)).arrayBuffer()}catch(e){}}}))})()</script>`;

/** True when answered without a document: the preload page, its list, and program files. */
function answerProgram(door: Door, url: URL, rel: string, res: http.ServerResponse): boolean {
  const own = { 'x-content-type-options': 'nosniff', 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'" };
  if (rel === 'yc-key.js') { res.writeHead(200, { ...own, 'content-type': 'text/javascript' }).end(KEY_SCRIPT); return true; }
  if (rel === 'yc-preload.html') { res.writeHead(200, { ...own, 'content-type': 'text/html' }).end(PRELOAD); return true; }
  if (rel === 'yc-preload.json') {
    const files = learned.get(url.search.slice(1) as Kind);
    res.writeHead(200, { ...own, 'content-type': 'application/json' }).end(JSON.stringify([...(files?.keys() ?? [])]));
    return true;
  }
  const at = url.pathname + url.search;
  for (const files of learned.values()) {
    const hit = files.get(at);
    if (!hit) continue;
    if (door.held) learn(door.held.kind, at, hit);
    res.writeHead(200, hit.headers).end(hit.body);
    return true;
  }
  return false;
}

/** The body, or null when it is over the limit. */
async function readBody(req: http.IncomingMessage): Promise<Buffer<ArrayBuffer> | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) { size += (c as Buffer).length; if (size > MAX_BODY) return null; chunks.push(c as Buffer); }
  return Buffer.concat(chunks);
}

const fromOpener = (held: Held, req: http.IncomingMessage) => plainPeer(req.socket.remoteAddress) === held.peer;
function hasKey(held: Held, port: number, req: http.IncomingMessage, url: URL): boolean {
  if (same(url.searchParams.get('k') ?? '', held.key)) return true;
  const cookie = (req.headers.cookie ?? '').split(/; */).find((c) => c.startsWith(`yco${port}=`))?.slice(`yco${port}=`.length) ?? '';
  return same(cookie, held.key);
}

async function answer(door: Door, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://door');
  const { held } = door;
  const method = req.method ?? 'GET';
  const at = url.pathname.replace(/^\/e[\d][\w.-]*(?=\/)/, '') || '/';
  let rel = '';
  // The office handler decodes too, so what a request reaches is judged on the decoded path.
  try { rel = decodeURIComponent(at).replace(/^\/+/, ''); } catch { /* benign: refused below */ }
  if (method === 'GET' && answerProgram(door, url, rel, res)) return;
  const open = method === 'GET' && !/(^|\/|\\)\.\.(\/|\\|$)/.test(rel) && (PROGRAM.test(rel) || SETTINGS.test(rel));
  if (!handler || !held || rel === '' || (method !== 'GET' && method !== 'POST') || !fromOpener(held, req) || !(open || hasKey(held, door.port, req, url))) { res.writeHead(404).end(); return; }
  if (rel === 'yc-phone.js') {
    res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }).end(`${PHONE_SCRIPT}\n${PHONE_TOUCH_SCRIPT}`);
    return;
  }
  const sent = method === 'POST' ? await readBody(req) : undefined;
  if (sent === null) { res.writeHead(413).end(); return; }
  const asked = new URLSearchParams(url.search);
  asked.delete('k');
  const answered = await handler(new Request(`office://${held.token}${at}${asked.size ? `?${asked}` : ''}`, sent
    ? { method, body: sent, headers: { 'content-type': req.headers['content-type'] ?? 'application/octet-stream' } } : { method }));
  const headers: Record<string, string> = {};
  answered.headers.forEach((v, k) => { headers[k] = v; });
  let body: Buffer = Buffer.from(await answered.arrayBuffer());
  const index = rel === 'index.html';
  if (/text\/html/.test(headers['content-type'] ?? '')) {
    const phone = index ? '<script src="yc-phone.js"></script>' : '';
    body = Buffer.from(body.toString('utf8').replace('<head>', `<head><script src="/yc-key.js"></script>${phone}`));
  }
  if (index) {
    headers['referrer-policy'] = 'no-referrer'; // the key is in this page's address
    headers['cache-control'] = 'no-store';
    headers['set-cookie'] = `yco${door.port}=${held.key}; HttpOnly; SameSite=Strict; Path=/`;
  }
  const program = open && PROGRAM.test(rel) && answered.status === 200 && !url.searchParams.has('k');
  if (program) headers['cache-control'] = 'private, max-age=604800, immutable';
  if (/javascript|css|html|json|svg|plain|wasm|ttf|otf/.test(headers['content-type'] ?? '') && body.length > 2048 && /gzip/.test(String(req.headers['accept-encoding'] ?? ''))) {
    const known = program ? zipped.get(`/${rel}`) : undefined;
    body = known ?? await zip(body, { level: 5 });
    if (program && !known) zipped.set(`/${rel}`, body);
    headers['content-encoding'] = 'gzip';
  }
  headers['content-length'] = String(body.length);
  if (program && !/text\/html/.test(headers['content-type'] ?? '')) learn(held.kind, url.pathname + url.search, { headers, body });
  res.writeHead(answered.status, headers).end(body);
}

export interface PhoneDoors {
  /** Listens before any document is open, so a phone can fetch the editor while its owner still reads. Null when no port is free. */
  ready(): Promise<{ port: number; base: string } | null>;
  open(doc: { token: string; file: string; device: string; peer: string }): Promise<{ port: number; base: string; key: string } | null>;
  /** The phone's network address changed (it moved between Wi-Fi and mobile data, or signed in again). */
  moved(device: string, peer: string): void;
  dropDevice(device: string): void;
  stop(): void;
}

export function createPhoneDoors(at: { bind?: string; firstPort: number; live: (token: string) => boolean }): PhoneDoors {
  const doors: Door[] = [];
  let stopped = false;
  const listen = async (port: number): Promise<Door | null> => {
    const door: Door = { port, server: http.createServer() };
    door.server.on('request', (req, res) => {
      answer(door, req, res).catch((e) => { console.warn('[office-phone-door]', String(e)); if (!res.headersSent) res.writeHead(500); res.end(); });
    });
    const ok = await new Promise<boolean>((r) => { door.server.once('error', () => r(false)); door.server.listen(port, at.bind, () => r(true)); });
    if (!ok) return null;
    if (stopped) { door.server.close(); return null; }
    door.server.on('error', (e) => console.warn('[office-phone-door]', String(e)));
    doors.push(door);
    return door;
  };
  /** One at a time, or two opens would both take the same free door. */
  let turn: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(run: () => Promise<T>): Promise<T> => { const next = turn.then(run, run); turn = next.catch(() => {}); /* benign: the caller gets the error */ return next; };
  const free = async (token?: string): Promise<Door | null> => {
    for (const d of doors) if (d.held && !at.live(d.held.token)) d.held = undefined;
    const have = (token && doors.find((d) => d.held?.token === token)) || doors.find((d) => !d.held);
    if (have) return have;
    for (let port = at.firstPort; port < at.firstPort + PHONE_DOOR_COUNT; port++) {
      const door = doors.some((d) => d.port === port) ? null : await listen(port);
      if (door) return door;
    }
    return null;
  };
  return {
    ready: () => inTurn(async () => {
      warming ??= warm().catch((e) => { warming = null; console.warn('[office-phone-door] warming failed:', String(e)); });
      const door = doors[0] ?? await free();
      return door && { port: door.port, base: await base };
    }),
    open: ({ token, file, device, peer }) => inTurn(async () => {
      const door = await free(token);
      if (!door) return null;
      if (door.held?.token !== token || door.held.device !== device) door.held = { token, key: randomBytes(24).toString('hex'), device, peer: plainPeer(peer), kind: kindOf(file) };
      else door.held.peer = plainPeer(peer);
      return { port: door.port, base: await base, key: door.held.key };
    }),
    moved(device, peer) { for (const d of doors) if (d.held?.device === device) d.held.peer = plainPeer(peer); },
    dropDevice(device) { for (const d of doors) if (d.held?.device === device) d.held = undefined; },
    stop() { stopped = true; for (const d of doors.splice(0)) { d.held = undefined; d.server.close(); d.server.closeAllConnections(); } },
  };
}
