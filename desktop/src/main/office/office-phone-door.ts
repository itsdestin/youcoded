// Serves an open document's editor to a paired phone, which cannot reach office://<token>. Each document gets its own port, so
// its own origin, as each token has one on the computer. RemoteServer owns the doors: they listen on its address and end with it.
//
// Who is answered: the device that opened the document, by its network address, and only with the key office:open gave it, or
// for a request the keyed page itself made (its Referer). The cookie alone is not enough to rely on: inside the phone apps the
// editor is a frame on another site, where phones refuse cookies. Program files (no document in them) need no key.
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

/** Ports after the app's own; a phone rarely has more than a few documents open. */
export const PHONE_DOOR_OFFSET = 20;
export const PHONE_DOOR_COUNT = 8;
const MAX_BODY = 60 * 1024 * 1024;
const PACKS = /\.(js|css|html|json|svg|wasm|ttf|otf|dic|aff)$/;

let handler: Handler | null = null;
let editors = '';
/** The office:// handler, which phones are answered through too (office-protocol.ts). */
export function setPhoneDoorHandler(h: Handler, editorsDir: string): void { handler = h; editors = editorsDir; }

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
function answerProgram(door: Door, url: URL, res: http.ServerResponse): boolean {
  const own = { 'x-content-type-options': 'nosniff', 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'" };
  if (url.pathname === '/yc-preload.html') { res.writeHead(200, { ...own, 'content-type': 'text/html' }).end(PRELOAD); return true; }
  if (url.pathname === '/yc-preload.json') {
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

function admits(held: Held, port: number, req: http.IncomingMessage, url: URL): boolean {
  if (plainPeer(req.socket.remoteAddress) !== held.peer) return false;
  if (same(url.searchParams.get('k') ?? '', held.key)) return true;
  const cookie = (req.headers.cookie ?? '').split(/; */).find((c) => c.startsWith(`yco${port}=`))?.slice(`yco${port}=`.length) ?? '';
  if (same(cookie, held.key)) return true;
  const host = req.headers.host ?? '';
  return host !== '' && (req.headers.referer ?? '').startsWith(`http://${host}/`);
}

async function answer(door: Door, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://door');
  const { held } = door;
  const method = req.method ?? 'GET';
  if (method === 'GET' && answerProgram(door, url, res)) return;
  if (!handler || !held || (method !== 'GET' && method !== 'POST') || !admits(held, door.port, req, url)) { res.writeHead(404).end(); return; }
  if (url.pathname === '/yc-phone.js') {
    res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }).end(`${PHONE_SCRIPT}\n${PHONE_TOUCH_SCRIPT}`);
    return;
  }
  const sent = method === 'POST' ? await readBody(req) : undefined;
  if (sent === null) { res.writeHead(413).end(); return; }
  const answered = await handler(new Request(`office://${held.token}${url.pathname}${url.search}`, sent
    ? { method, body: sent, headers: { 'content-type': req.headers['content-type'] ?? 'application/octet-stream' } } : { method }));
  const headers: Record<string, string> = {};
  answered.headers.forEach((v, k) => { headers[k] = v; });
  let body: Buffer = Buffer.from(await answered.arrayBuffer());
  if (url.pathname === '/index.html') {
    body = Buffer.from(body.toString('utf8').replace('<head>', '<head><script src="yc-phone.js"></script>'));
    // The key is in this page's address; its own files are still asked for with the origin as Referer.
    headers['referrer-policy'] = 'origin';
    headers['cache-control'] = 'no-store';
    headers['set-cookie'] = `yco${door.port}=${held.key}; HttpOnly; SameSite=Strict; Path=/`;
  }
  const program = answered.status === 200 && method === 'GET' && !/^\/(asc\/|upload\/|yc-settings|yc-fonts|index\.html$)/.test(url.pathname);
  if (program) headers['cache-control'] = 'private, max-age=604800, immutable';
  if (/javascript|css|html|json|svg|plain|wasm|ttf|otf/.test(headers['content-type'] ?? '') && body.length > 2048 && /gzip/.test(String(req.headers['accept-encoding'] ?? ''))) {
    const known = program ? zipped.get(url.pathname) : undefined;
    body = known ?? await zip(body, { level: 5 });
    if (program && !known) zipped.set(url.pathname, body);
    headers['content-encoding'] = 'gzip';
  }
  headers['content-length'] = String(body.length);
  if (program && !/text\/html/.test(headers['content-type'] ?? '')) learn(held.kind, url.pathname + url.search, { headers, body });
  res.writeHead(answered.status, headers).end(body);
}

export interface PhoneDoors {
  /** Listens before any document is open, so a phone can fetch the editor while its owner still reads. Null when no port is free. */
  ready(): Promise<number | null>;
  open(doc: { token: string; file: string; device: string; peer: string }): Promise<{ port: number; key: string } | null>;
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
  const inTurn = <T>(run: () => Promise<T>): Promise<T> => { const next = turn.then(run, run); turn = next.catch(() => {}); return next; };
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
      return (doors[0] ?? await free())?.port ?? null;
    }),
    open: ({ token, file, device, peer }) => inTurn(async () => {
      const door = await free(token);
      if (!door) return null;
      if (door.held?.token !== token || door.held.device !== device) door.held = { token, key: randomBytes(24).toString('hex'), device, peer: plainPeer(peer), kind: kindOf(file) };
      else door.held.peer = plainPeer(peer);
      return { port: door.port, key: door.held.key };
    }),
    moved(device, peer) { for (const d of doors) if (d.held?.device === device) d.held.peer = plainPeer(peer); },
    dropDevice(device) { for (const d of doors) if (d.held?.device === device) d.held = undefined; },
    stop() { stopped = true; for (const d of doors.splice(0)) { d.held = undefined; d.server.close(); d.server.closeAllConnections(); } },
  };
}
