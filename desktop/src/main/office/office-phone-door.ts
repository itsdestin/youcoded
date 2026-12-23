// TRIAL (never merge as is): serves one open document's editor to a paired phone. Each document gets its own port, so its
// own origin, as office://<token> gives it on the computer. Only a browser holding the key from office:open is answered.
import http from 'node:http';
import { gzip } from 'node:zlib';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { randomBytes, timingSafeEqual } from 'node:crypto';

const zip = promisify(gzip);
type Handler = (req: Request) => Promise<Response>;
interface Door { port: number; key: string; server: http.Server; token?: string; kind?: string }

let handler: Handler | null = null;
export const setPhoneDoorHandler = (h: Handler, editors: string): void => {
  handler = h;
  setTimeout(() => { void warm(editors).catch((e) => console.warn('[office-phone-door] warming failed:', String(e))); }, 5_000).unref?.();
};
const PACKS = /\.(js|css|html|json|svg|wasm|ttf|otf|dic|aff)$/;
/** The heavy files every open asks for, zipped before a phone waits on them. One at a time: this runs beside real work. */
async function warm(editors: string): Promise<void> {
  const wanted = ['sdkjs/word', 'sdkjs/cell', 'sdkjs/slide', 'sdkjs/common/libfont/engine', 'sdkjs/common/zlib/engine', 'sdkjs/common/spell/spell', 'fonts',
    ...['document', 'spreadsheet', 'presentation'].map((k) => `web-apps/apps/${k}editor/main`)];
  for (const dir of wanted) for (const name of await readdir(path.join(editors, dir)).catch(() => [] as string[])) {
    const at = `/${dir}/${name}`;
    if (!PACKS.test(name) || (dir === 'fonts' && !/^(Carlito|Liberation|Caladea)/.test(name)) || zipped.has(at)) continue;
    zipped.set(at, await zip(await readFile(path.join(editors, at)), { level: 6 }));
  }
}
const doors: Door[] = [];
/** Gzipped editor files; the largest is 16 MB raw and every open asks for the same few. */
const zipped = new Map<string, Buffer>();
const MAX_BODY = 60 * 1024 * 1024;

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Runs first in the editor page. Finishes a half-typed cell before a save is judged; gives slides the whole screen. */
const PHONE_SCRIPT = `(function(){
  function find(w){ try { var a=(w.Asc&&w.Asc.editor)||w.editor; if(a&&a.asc_registerCallback) return a; for(var i=0;i<w.frames.length;i++){var r=find(w.frames[i]); if(r) return r;} } catch(e){} return null; }
  window.addEventListener('message',function(e){ var t=e.data&&e.data.type; if(e.source!==window.parent||(t!=='yc:office-journal'&&t!=='yc:office-save')) return;
    var a=find(window); if(a&&a.asc_closeCellEditor) try{a.asc_closeCellEditor();}catch(x){} });
  /* Documents: YouCoded's own formatting bar. sdkjs reports what is under the caret through callbacks. */
  var fmt={}, sent='', wired=null;
  function hex(c){ function h(v){ return ('0'+v.toString(16)).slice(-2); } return c&&!(c.get_auto&&c.get_auto())&&c.get_r?'#'+h(c.get_r())+h(c.get_g())+h(c.get_b()):'#000000'; }
  function tell(){ var j=JSON.stringify(fmt); if(j!==sent){ sent=j; window.parent.postMessage({type:'yc:phone-state',format:fmt},'*'); } }
  function wire(a){ if(wired===a||!a.put_TextPrFontSize||!a.put_Style) return; wired=a;
    function on(name,f){ a.asc_registerCallback(name,function(v,w){ try{ f(v,w); }catch(x){} tell(); }); }
    on('asc_onFontSize',function(v){ fmt.size=v>0?v:undefined; });
    on('asc_onFontFamily',function(v){ fmt.font=(v&&v.get_Name&&v.get_Name())||undefined; });
    on('asc_onParaStyleName',function(v){ fmt.style=v||'Normal'; });
    on('asc_onStrikeout',function(v){ fmt.strike=!!v; });
    on('asc_onVerticalAlign',function(v){ fmt.baseline=v||0; });
    on('asc_onPrAlign',function(v){ fmt.align=v; });
    on('asc_onParaSpacingLine',function(v){ fmt.spacing=v&&v.get_LineRule&&v.get_LineRule()===1?Math.round(v.get_Line()*100)/100:undefined; });
    on('asc_onTextColor',function(v){ fmt.color=hex(v); });
    on('asc_onCanCopyCut',function(v){ fmt.selected=!!v; });
    tell(); }
  function rgb(h){ return [parseInt(h.slice(1,3),16),parseInt(h.slice(3,5),16),parseInt(h.slice(5,7),16)]; }
  var HEX=/^#[0-9a-f]{6}$/i;
  window.addEventListener('message',function(e){ var d=e.data; if(e.source!==window.parent||!d||d.type!=='yc:phone-format') return; var a=wired, v=d.value; if(!a) return;
    try { switch(d.op){
      case 'size': if(v>0&&v<=300) a.put_TextPrFontSize(v); break;
      case 'font': a.put_TextPrFontName(String(v)); break;
      case 'style': a.put_Style(String(v)); break;
      case 'strike': a.put_TextPrStrikeout(!!v); break;
      case 'baseline': a.put_TextPrBaseline(v===1||v===2?v:0); break;
      case 'align': a.put_PrAlign(3); break;
      case 'indent': a.IncreaseIndent(); break;
      case 'outdent': a.DecreaseIndent(); break;
      case 'spacing': if(v>0&&v<=10) a.put_PrLineSpacing(1,v); break;
      case 'clear': a.ClearFormating(); break;
      case 'color': if(HEX.test(v)){ var c=rgb(v), w=window.__ycEditorWindow&&window.__ycEditorWindow(); a.put_TextColor(w.AscCommon.CreateAscColorCustom(c[0],c[1],c[2])); } break;
      /* The second call leaves marker mode, where the next touch would paint. */
      case 'highlight': if(v===null) a.SetMarkerFormat(true,false); else if(HEX.test(v)){ var m=rgb(v); a.SetMarkerFormat(true,true,m[0],m[1],m[2]); } a.SetMarkerFormat(false); break;
      case 'focus': if(a.asc_enableKeyEvents) a.asc_enableKeyEvents(true); break;
    } } catch(x) { console.warn('[yc-phone] '+d.op+' failed: '+x); } });
  setInterval(function(){ var a=find(window); if(a) wire(a); },400);
  var n=0, timer=setInterval(function(){ var a=find(window); if(++n>400) clearInterval(timer);
    if(!window.__ycDrawn||!a) return; clearInterval(timer);
    /* yc-bridge fits the page twice in the first second; rewrapping before that keeps its small zoom. */
    if(a.ChangeReaderMode&&!a.ShowThumbnails&&!a.asc_closeCellEditor) setTimeout(function(){ try{ a.zoomFitToWidth=undefined; a.ChangeReaderMode(); }catch(x){} },1150);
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
  if (fixed) headers['cache-control'] = 'private, max-age=604800, immutable';
  if (/javascript|css|html|json|svg|plain|wasm|ttf|otf/.test(headers['content-type'] ?? '') && body.length > 2048 && /gzip/.test(String(req.headers['accept-encoding'] ?? ''))) {
    const known = fixed ? zipped.get(url.pathname) : undefined;
    body = known ?? await zip(body, { level: 5 });
    if (fixed && !known) zipped.set(url.pathname, body);
    headers['content-encoding'] = 'gzip';
  }
  if (given) headers['set-cookie'] = `${cookie}=${door.key}; HttpOnly; SameSite=Strict; Path=/`;
  headers['content-length'] = String(body.length);
  if (fixed && door.kind && !/text\/html/.test(headers['content-type'] ?? '')) {
    const { 'set-cookie': _cookie, ...plain } = headers;
    learn(door.kind, url.pathname + url.search, { headers: plain, body });
  }
  res.writeHead(answered.status, headers).end(body);
}

/** Editor program files (never a document) seen in earlier opens, per file type, so a phone can fetch them before Edit. */
const learned = new Map<string, Map<string, { headers: Record<string, string>; body: Buffer }>>();
function learn(kind: string, at: string, file: { headers: Record<string, string>; body: Buffer }): void {
  const seen = learned.get(kind) ?? new Map(); learned.set(kind, seen);
  if (!seen.has(at)) seen.set(at, file);
}
const kindOf = (file: string) => (/xls|csv|ods/i.test(path.extname(file)) ? 'cell' : /pp|odp/i.test(path.extname(file)) ? 'slide' : 'word');
const PRELOAD = `<!doctype html><script>(async()=>{const k=location.search.slice(1);const l=await(await fetch('yc-preload.json?'+k)).json();
let i=0;await Promise.all([0,1,2,3].map(async()=>{while(i<l.length){const u=l[i++];try{await(await fetch(u)).arrayBuffer()}catch(e){}}}))})()</script>`;

/** True when answered without a document: the preload page, its list, and program files. */
function answerStatic(door: Door, req: http.IncomingMessage, res: http.ServerResponse): boolean {
  const url = new URL(req.url ?? '/', 'http://door');
  const csp = { 'x-content-type-options': 'nosniff', 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'" };
  if (url.pathname === '/yc-preload.html') { res.writeHead(200, { ...csp, 'content-type': 'text/html' }).end(PRELOAD); return true; }
  if (url.pathname === '/yc-preload.json') { res.writeHead(200, { ...csp, 'content-type': 'application/json' }).end(JSON.stringify([...(learned.get(url.search.slice(1))?.keys() ?? [])])); return true; }
  for (const files of learned.values()) { const hit = files.get(url.pathname + url.search); if (hit) { if (door.token && door.kind) learn(door.kind, url.pathname + url.search, hit); res.writeHead(200, hit.headers).end(hit.body); return true; } }
  return false;
}

async function listen(at: { bind?: string }, port: number): Promise<boolean> {
  const door: Door = { port, key: '', server: http.createServer() };
  door.server.on('request', (req, res) => {
    if (answerStatic(door, req, res)) return;
    if (!door.token) { res.writeHead(404).end(); return; }
    answer(door.token, door, req, res).catch((e) => { console.warn('[office-phone-door]', String(e)); if (!res.headersSent) res.writeHead(500); res.end(); });
  });
  const ok = await new Promise<boolean>((r) => { door.server.once('error', () => r(false)); door.server.listen(port, at.bind, () => r(true)); });
  if (ok) doors.push(door);
  return ok;
}

/** The first door listens before any document is open, so a phone can fetch the editor while its owner still reads. */
export async function readyPhoneDoor(at: { bind?: string; firstPort: number }): Promise<number | null> {
  if (!doors.length) await listen(at, at.firstPort);
  return doors[0]?.port ?? null;
}

export async function openPhoneDoor(token: string, file: string, at: { bind?: string; firstPort: number }, live: (token: string) => boolean): Promise<{ port: number; key: string }> {
  await readyPhoneDoor(at);
  for (const d of doors) if (d.token && !live(d.token)) d.token = undefined;
  let door = doors.find((d) => d.token === token) ?? doors.find((d) => !d.token);
  for (let port = at.firstPort + 1; !door && port < at.firstPort + 8; port++) {
    if (!doors.some((d) => d.port === port) && await listen(at, port)) door = doors.find((d) => d.port === port);
  }
  if (!door) throw new Error('no free port for the phone editor');
  if (door.token !== token) { door.token = token; door.key = randomBytes(24).toString('hex'); door.kind = kindOf(file); }
  return { port: door.port, key: door.key };
}
