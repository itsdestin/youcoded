// bridge.ts — the one door between the app's backend and "the box": the small Linux computer, inside a hidden page,
// that runs the real Claude Code on an iPhone (an iPhone app may not start programs; a page's own engine may run one).
//
// DESIGN (card #89), so the rest of the backend stays as it is on desktop and Android:
//  1. The box's home folder IS the app's home folder, at the same path (fs-server.ts). Every reader of Claude Code's
//     files (chat history, settings, sign-in, hooks) keeps working unchanged.
//  2. A Claude Code session is still driven by the backend's own terminal worker (desktop/src/main/pty-worker.js,
//     unchanged), run on a thread (pty-thread.ts) with the box standing in for the terminal library (node-pty-box.ts).
//  3. One-off commands (`claude --version`, `claude auth status`) run in the box through `exec`.
// The page connects IN to this door (a page can only dial out), on loopback, and must show the token.
//
// Paths:  /ctl       the page's control line (one). JSON text both ways.
//         /fs        the shared folder (binary, fs-server.ts)
//         /pty-host  a terminal thread's end of one session   } joined by `id`, every message passed across untouched
//         /pty-box   the page's end of the same session       }
//         /tunnel    one connection a program in the box made to the app (a hook script's: see `tunnel` below)
//
// LEAVING THE APP (Destin's iPhone, build 23: every chat ended the moment the app was left or the phone locked).
// iOS cuts the page's connections to this door when the app goes off screen, but the box itself, and the programs
// in it, are only paused and run on when the app is back. So a cut connection is NOT the box ending:
//  - the page dials the control line again and says `back`; until then requests wait (`away`), for AWAY_MS at most;
//  - a session keeps its thread's end; the page dials its end again and both sides send what they held back;
//  - the shared folder keeps its open files per mount (`m=`), and the page sends unanswered requests again;
//  - if iOS also took the door itself (the listening port), it is opened again on the same port (`revive`).
// Only when the page stays away is the box taken as gone, and everything is ended as before.
import { WebSocketServer, createWebSocketStream, type WebSocket } from 'ws';
import type { Duplex } from 'stream';
import { randomBytes } from 'crypto';
import type { AddressInfo } from 'net';
import net from 'net';
import { serveFs, newFsMount, type FsMount } from './fs-server';

/** How long the page may stay away after its connections were cut before the box is taken as gone. Counted while
 *  the app runs (a paused app's timers do not tick), so this is time AFTER coming back, not time off screen. */
const AWAY_MS = 25_000;
/** Close code the page is given when it dials a session's end that no longer exists: hang the program up. */
const GONE = 4001;

export interface ExecResult { code: number | null; stdout: string; stderr: string }
export interface BoxBridge {
  port: number;
  token: string;
  /** Settles when the page has started the box and reported it ready; rejects if the box cannot run on this phone. */
  ready: Promise<{ claude: string | null; claudeError?: string }>;
  /** True while the page's control line is connected and the box reported ready. */
  isUp(): boolean;
  /** Run one command in the box and collect what it printed. */
  exec(file: string, args: string[], opts?: { env?: Record<string, string>; cwd?: string; timeoutMs?: number }): Promise<ExecResult>;
  /** Have the box listen on a socket file of its own (`boxSocket`); each connection a program in the box makes to
   *  it arrives at `onTunnel`. WHY: Claude Code's hook scripts report to the app over a local socket, and a socket
   *  of the phone is out of the box's reach. */
  tunnel(boxSocket: string, name: string, boxPort: number): Promise<void>;
  /** Connect to a port a program in the box is listening on (its own 127.0.0.1). */
  dial(boxPort: number): Promise<Duplex>;
  /** Make one more real folder appear in the box at its own path (a session's folder that is not under home). */
  share(folder: string): Promise<void>;
  close(): void;
  /** Test seam (desk rig, on-phone self-test): cut every connection of the page the way iOS does on leaving the app. */
  cutPageConnections(alsoThreads?: boolean): void;
}

// `early`: what the thread's end sent while the page's end was not there; `late`: the other way round.
// `lost`: runs out when the thread's end was cut and has not dialled back (then the session is over).
type Held = { data: Buffer; binary: boolean };
type Pair = { host?: WebSocket; box?: WebSocket; early: Held[]; late: Held[]; lost?: NodeJS.Timeout };
/** How long a session's thread may stay away after a cut before its program in the box is hung up. */
const HOST_AWAY_MS = 25_000;

/** How far the box's first start has got (the page's `progress` messages): getting its tools, or downloading Claude
 *  Code with `ratio` 0-1 of the program written so far. */
export interface BoxProgress { stage: 'ready' | 'tools' | 'download'; ratio?: number; /** The download's own size, MB (shown as "X of N MB"). */ mb?: number; /** While the tools install: packages done, and how many there are. */ toolsDone?: number; toolsTotal?: number }

export async function startBoxBridge(opts: { home: string; log?: (line: string) => void; onTunnel?: (name: string, connection: Duplex) => void; onProgress?: (p: BoxProgress) => void; /** Tests only: a shorter wait for the page's return. */ awayMs?: number }): Promise<BoxBridge> {
  const log = opts.log ?? (() => { /* quiet unless asked */ });
  const token = randomBytes(24).toString('hex');
  let wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((ok) => wss.once('listening', ok));
  const port = (wss.address() as AddressInfo).port;
  let ctl: WebSocket | null = null; let up = false; let closed = false;
  // `away`: the page's control line was cut and it has not dialled back yet. Requests made meanwhile wait in `held`.
  let away: NodeJS.Timeout | null = null; let knock: NodeJS.Timeout | null = null;
  const held: string[] = [];
  const pageSockets = new Set<WebSocket>();
  const mounts = new Map<string, FsMount>();
  let readyOk!: (v: { claude: string | null; claudeError?: string }) => void; let readyNo!: (e: Error) => void;
  const ready = new Promise<{ claude: string | null; claudeError?: string }>((ok, no) => { readyOk = ok; readyNo = no; });
  ready.catch(() => { /* benign: reported to whoever awaits `ready`; this only stops an "unhandled" warning */ });
  const waiting = new Map<number, { ok: (r: ExecResult) => void; no: (e: Error) => void; timer: NodeJS.Timeout }>();
  let nextId = 1;
  const pairs = new Map<string, Pair>();
  // WHY a list: the box may only read folders the backend chose to share. Home always; others by `share`.
  const shared = new Map<string, Promise<void>>([[opts.home, Promise.resolve()]]);
  const dials = new Map<string, { ok: (s: Duplex) => void; timer: NodeJS.Timeout }>();

  const join = (id: string, side: 'host' | 'box', ws: WebSocket, again = false) => {
    const pair = pairs.get(id) ?? { early: [], late: [] };
    pairs.set(id, pair); pair[side] = ws;
    if (side === 'host' && pair.lost) { clearTimeout(pair.lost); pair.lost = undefined; }
    const other = () => (side === 'host' ? pair.box : pair.host);
    ws.on('message', (data: Buffer, binary: boolean) => {
      const to = other();
      // WHY held: the thread speaks first (its "start this program" message) before the page has dialled in, and
      // either end may be away for a moment after a cut (see LEAVING THE APP).
      if (to && to.readyState === 1) to.send(data, { binary }); else (side === 'host' ? pair.early : pair.late).push({ data, binary });
    });
    const over = () => {
      if (pair.lost) { clearTimeout(pair.lost); pair.lost = undefined; }
      if (pairs.get(id) === pair) pairs.delete(id);
      try { pair.box?.close(); pair.host?.close(); } catch { /* benign: already closed */ }
    };
    ws.on('close', (code: number) => {
      // The page's end going is not the session ending: the thread's end stays, and what it sends meanwhile waits
      // in `early` for the page to dial this session again.
      if (side === 'box') { if (pair.box === ws) pair.box = undefined; return; }
      if (pair.host !== ws) return;
      pair.host = undefined;
      // The thread's end: cut with no goodbye (1006) it may dial back (node-pty-box.ts); a thread that ended looks
      // the same, so the session is closed only when it stays away. Closed properly, it is over now.
      if (code === 1006 && !closed) pair.lost = setTimeout(over, HOST_AWAY_MS); else over();
    });
    const mine = side === 'box' ? pair.early : pair.late;
    for (const m of mine) ws.send(m.data, { binary: m.binary });
    mine.length = 0;
    // The page is told a session wants its end; it answers by dialling /pty-box with the same id.
    if (side === 'host' && !again && !toPage(JSON.stringify({ op: 'pty', id }))) ws.close();
  };

  /** Send on the control line; while the page is away the message waits for it. False = there is no box. */
  const toPage = (text: string): boolean => {
    if (ctl && ctl.readyState === 1) { ctl.send(text); return true; }
    if (away) { held.push(text); return true; }
    return false;
  };
  /** The box is gone for good: everyone waiting is told, every session's line is closed. */
  const gone = () => {
    if (away) { clearTimeout(away); away = null; } if (knock) { clearInterval(knock); knock = null; }
    up = false; held.length = 0;
    for (const w of waiting.values()) { clearTimeout(w.timer); w.no(new Error('the box closed')); }
    waiting.clear();
    for (const p of pairs.values()) { if (p.lost) clearTimeout(p.lost); try { p.host?.close(); p.box?.close(); } catch { /* benign */ } }
    pairs.clear();
    for (const m of mounts.values()) m.end();
    mounts.clear();
  };
  /** Knock on our own door; if nobody answers, iOS took the listening port while the app was paused: open it again
   *  on the same port (the page keeps dialling it). The same test the app's own page door uses (remote-server.ts). */
  const revive = async () => {
    if (closed) return;
    const answers = await new Promise<boolean>((resolve) => {
      const probe = net.connect({ host: '127.0.0.1', port });
      const done = (ok: boolean) => { probe.destroy(); resolve(ok); };
      probe.setTimeout(1500, () => done(false));
      probe.once('connect', () => done(true)); probe.once('error', () => done(false));
    });
    if (answers || closed) return;
    log('[bridge] the door to the box stopped answering; opening it again');
    try { wss.close(); } catch { /* benign: already closed */ }
    const again = new WebSocketServer({ host: '127.0.0.1', port });
    again.on('error', (e: Error) => log(`[bridge] could not open the door again: ${String((e as Error).message)}`));
    again.on('connection', onConnection);
    wss = again;
  };

  const onConnection = (ws: WebSocket, req: { url?: string }) => {
    const u = new URL(req.url ?? '/', 'http://x');
    if (u.searchParams.get('token') !== token) { ws.close(); return; }
    const id = u.searchParams.get('id') ?? '';
    if (u.pathname !== '/pty-host') { pageSockets.add(ws); ws.on('close', () => pageSockets.delete(ws)); }
    if (u.pathname === '/fs') {
      const root = u.searchParams.get('root') ?? opts.home;
      if (!shared.has(root)) { ws.close(); return; }
      // One mount keeps its open files across the page's connections (it names itself with `m`).
      const key = u.searchParams.get('m') ?? '';
      let mount = key ? mounts.get(key) : undefined;
      if (!mount) { mount = newFsMount(root); if (key) mounts.set(key, mount); }
      return serveFs(ws, mount, !key);
    }
    const again = !!u.searchParams.get('again');
    // Dialling a session's end AGAIN for a session that ended meanwhile: the page hangs the program up (GONE); the
    // thread is closed properly, which it reports as the session's end.
    if (u.pathname === '/pty-host') { if (again && !pairs.has(id)) { ws.close(GONE); return; } return join(id, 'host', ws, again); }
    if (u.pathname === '/pty-box') { if (again && !pairs.has(id)) { ws.close(GONE); return; } return join(id, 'box', ws, again); }
    if (u.pathname === '/tunnel') {
      if (!opts.onTunnel) { ws.close(); return; }
      const stream = createWebSocketStream(ws);
      stream.on('error', () => { /* benign: the box's side went away mid-message; the relay logs its own end */ });
      return opts.onTunnel(id, stream);
    }
    if (u.pathname === '/dial') {
      const w = dials.get(id); if (!w) { ws.close(); return; }
      dials.delete(id); clearTimeout(w.timer);
      const stream = createWebSocketStream(ws);
      stream.on('error', () => { /* benign: either end went away; the caller's pipe ends with it */ });
      return w.ok(stream);
    }
    if (u.pathname !== '/ctl') { ws.close(); return; }
    ctl = ws;
    ws.on('message', (raw: Buffer) => {
      let m: any; try { m = JSON.parse(raw.toString()); } catch { return; }
      if (m.log) log(String(m.log));
      if (m.back && ctl === ws && away) {
        // The page is back after a cut: what waited for it is sent now.
        clearTimeout(away); away = null; if (knock) { clearInterval(knock); knock = null; }
        log(`[bridge] the box is back (${held.length} request(s) waited)`);
        for (const text of held.splice(0)) ws.send(text);
      }
      if (m.progress && opts.onProgress) { try { opts.onProgress(m.progress as BoxProgress); } catch { /* benign: a listener's own fault must not stop the start */ } }
      if (m.ready) { up = true; readyOk({ claude: m.claude ?? null, ...(m.claudeError ? { claudeError: String(m.claudeError) } : {}) }); }
      if (m.failed) readyNo(new Error(String(m.failed)));
      if (m.id && waiting.has(m.id)) {
        const w = waiting.get(m.id)!; waiting.delete(m.id); clearTimeout(w.timer);
        if (m.err) w.no(new Error(String(m.err))); else w.ok({ code: m.code ?? null, stdout: m.stdout ?? '', stderr: m.stderr ?? '' });
      }
    });
    ws.on('close', () => {
      if (ctl !== ws) return;
      ctl = null;
      // A box that never became ready, or one told to close, has nothing to come back to.
      if (!up || closed) { gone(); return; }
      // Otherwise the line was cut (the app left the screen) or the page ended. Which one shows within AWAY_MS:
      // a page that is still there dials back.
      if (away) return;
      log('[bridge] the line to the box was cut; waiting for it to come back');
      away = setTimeout(() => { away = null; log('[bridge] the box did not come back'); gone(); }, opts.awayMs ?? AWAY_MS);
      void revive(); knock = setInterval(() => { void revive(); }, 3000);
    });
  };
  wss.on('connection', onConnection);

  return {
    port, token, ready,
    isUp: () => up,
    share: (folder) => {
      // Anything under home is already there.
      if (folder === opts.home || folder.startsWith(opts.home + '/')) return Promise.resolve();
      const had = shared.get(folder); if (had) return had;
      const p = new Promise<void>((ok, no) => {
        if (!up) return no(new Error('the box is not running'));
        const id = nextId++;
        const timer = setTimeout(() => { waiting.delete(id); no(new Error('the box did not answer in time')); }, 35_000);
        waiting.set(id, { ok: (r) => (r.code === 0 ? ok() : no(new Error(r.stderr || 'the folder could not be shared with the box'))), no, timer });
        toPage(JSON.stringify({ op: 'mount', id, path: folder }));
      });
      shared.set(folder, p);
      // A failed share is not remembered, so the next session tries again.
      p.catch(() => { if (shared.get(folder) === p) shared.delete(folder); });
      return p;
    },
    exec: (file, args, o = {}) => new Promise<ExecResult>((ok, no) => {
      if (!up) return no(new Error('the box is not running'));
      const id = nextId++; const timeoutMs = o.timeoutMs ?? 30_000;
      // The page enforces the same limit inside the box; this one covers a page that stopped answering.
      const timer = setTimeout(() => { waiting.delete(id); no(new Error('the box did not answer in time')); }, timeoutMs + 5_000);
      waiting.set(id, { ok, no, timer });
      toPage(JSON.stringify({ op: 'exec', id, file, args, env: o.env, cwd: o.cwd, timeoutMs }));
    }),
    dial: (boxPort) => new Promise<Duplex>((ok, no) => {
      if (!up) return no(new Error('the box is not running'));
      const id = `d${nextId++}`;
      const timer = setTimeout(() => { dials.delete(id); no(new Error('the box did not answer in time')); }, 15_000);
      dials.set(id, { ok, timer });
      toPage(JSON.stringify({ op: 'dial', id, port: boxPort }));
    }),
    tunnel: (boxSocket, name, boxPort) => new Promise<void>((ok, no) => {
      if (!up) return no(new Error('the box is not running'));
      const id = nextId++;
      const timer = setTimeout(() => { waiting.delete(id); no(new Error('the box did not answer in time')); }, 60_000);
      waiting.set(id, { ok: (r) => (r.code === 0 ? ok() : no(new Error(r.stderr || 'the box could not open the socket'))), no, timer });
      toPage(JSON.stringify({ op: 'tunnel', id, listen: boxSocket, name, port: boxPort }));
    }),
    close: () => { closed = true; try { ctl?.close(); } catch { /* benign */ } gone(); wss.close(); },
    // `terminate` drops the socket with no goodbye, which is what the page sees when iOS cuts it (close code 1006).
    cutPageConnections: (all = false) => {
      for (const ws of Array.from(pageSockets)) ws.terminate();
      if (all) for (const p of pairs.values()) p.host?.terminate();
    },
  };
}
