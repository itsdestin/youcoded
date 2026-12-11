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
import { WebSocketServer, createWebSocketStream, type WebSocket } from 'ws';
import type { Duplex } from 'stream';
import { randomBytes } from 'crypto';
import type { AddressInfo } from 'net';
import { serveFs } from './fs-server';

export interface ExecResult { code: number | null; stdout: string; stderr: string }
export interface BoxBridge {
  port: number;
  token: string;
  /** Settles when the page has started the box and reported it ready; rejects if the box cannot run on this phone. */
  ready: Promise<{ claude: string | null }>;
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
}

type Pair = { host?: WebSocket; box?: WebSocket; early: { data: Buffer; binary: boolean }[] };

export async function startBoxBridge(opts: { home: string; log?: (line: string) => void; onTunnel?: (name: string, connection: Duplex) => void }): Promise<BoxBridge> {
  const log = opts.log ?? (() => { /* quiet unless asked */ });
  const token = randomBytes(24).toString('hex');
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((ok) => wss.once('listening', ok));
  let ctl: WebSocket | null = null; let up = false;
  let readyOk!: (v: { claude: string | null }) => void; let readyNo!: (e: Error) => void;
  const ready = new Promise<{ claude: string | null }>((ok, no) => { readyOk = ok; readyNo = no; });
  ready.catch(() => { /* benign: reported to whoever awaits `ready`; this only stops an "unhandled" warning */ });
  const waiting = new Map<number, { ok: (r: ExecResult) => void; no: (e: Error) => void; timer: NodeJS.Timeout }>();
  let nextId = 1;
  const pairs = new Map<string, Pair>();
  // WHY a list: the box may only read folders the backend chose to share. Home always; others by `share`.
  const shared = new Map<string, Promise<void>>([[opts.home, Promise.resolve()]]);
  const dials = new Map<string, { ok: (s: Duplex) => void; timer: NodeJS.Timeout }>();

  const join = (id: string, side: 'host' | 'box', ws: WebSocket) => {
    const pair = pairs.get(id) ?? { early: [] };
    pairs.set(id, pair); pair[side] = ws;
    const other = () => (side === 'host' ? pair.box : pair.host);
    ws.on('message', (data: Buffer, binary: boolean) => {
      const to = other();
      // WHY "early": the thread speaks first (its "start this program" message) before the page has dialled in.
      if (to && to.readyState === 1) to.send(data, { binary }); else if (side === 'host') pair.early.push({ data, binary });
    });
    ws.on('close', () => { pairs.delete(id); try { other()?.close(); } catch { /* benign: already closed */ } });
    if (side === 'box') { for (const m of pair.early) ws.send(m.data, { binary: m.binary }); pair.early.length = 0; }
    // The page is told a session wants its end; it answers by dialling /pty-box with the same id.
    else if (ctl && ctl.readyState === 1) ctl.send(JSON.stringify({ op: 'pty', id }));
    else ws.close();
  };

  wss.on('connection', (ws, req) => {
    const u = new URL(req.url ?? '/', 'http://x');
    if (u.searchParams.get('token') !== token) { ws.close(); return; }
    const id = u.searchParams.get('id') ?? '';
    if (u.pathname === '/fs') {
      const root = u.searchParams.get('root') ?? opts.home;
      if (!shared.has(root)) { ws.close(); return; }
      return serveFs(ws, root);
    }
    if (u.pathname === '/pty-host') return join(id, 'host', ws);
    if (u.pathname === '/pty-box') return join(id, 'box', ws);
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
      if (m.ready) { up = true; readyOk({ claude: m.claude ?? null }); }
      if (m.failed) readyNo(new Error(String(m.failed)));
      if (m.id && waiting.has(m.id)) {
        const w = waiting.get(m.id)!; waiting.delete(m.id); clearTimeout(w.timer);
        if (m.err) w.no(new Error(String(m.err))); else w.ok({ code: m.code ?? null, stdout: m.stdout ?? '', stderr: m.stderr ?? '' });
      }
    });
    ws.on('close', () => {
      // The page went away (closed, or ended by iOS): nothing in the box survives it, so every waiter is told now.
      if (ctl === ws) { ctl = null; up = false; }
      for (const w of waiting.values()) { clearTimeout(w.timer); w.no(new Error('the box closed')); }
      waiting.clear();
      for (const p of pairs.values()) { try { p.host?.close(); p.box?.close(); } catch { /* benign */ } }
      pairs.clear();
    });
  });

  return {
    port: (wss.address() as AddressInfo).port, token, ready,
    isUp: () => up,
    share: (folder) => {
      // Anything under home is already there.
      if (folder === opts.home || folder.startsWith(opts.home + '/')) return Promise.resolve();
      const had = shared.get(folder); if (had) return had;
      const p = new Promise<void>((ok, no) => {
        if (!ctl || ctl.readyState !== 1) return no(new Error('the box is not running'));
        const id = nextId++;
        const timer = setTimeout(() => { waiting.delete(id); no(new Error('the box did not answer in time')); }, 35_000);
        waiting.set(id, { ok: (r) => (r.code === 0 ? ok() : no(new Error(r.stderr || 'the folder could not be shared with the box'))), no, timer });
        ctl.send(JSON.stringify({ op: 'mount', id, path: folder }));
      });
      shared.set(folder, p);
      // A failed share is not remembered, so the next session tries again.
      p.catch(() => { if (shared.get(folder) === p) shared.delete(folder); });
      return p;
    },
    exec: (file, args, o = {}) => new Promise<ExecResult>((ok, no) => {
      if (!ctl || ctl.readyState !== 1) return no(new Error('the box is not running'));
      const id = nextId++; const timeoutMs = o.timeoutMs ?? 30_000;
      // The page enforces the same limit inside the box; this one covers a page that stopped answering.
      const timer = setTimeout(() => { waiting.delete(id); no(new Error('the box did not answer in time')); }, timeoutMs + 5_000);
      waiting.set(id, { ok, no, timer });
      ctl.send(JSON.stringify({ op: 'exec', id, file, args, env: o.env, cwd: o.cwd, timeoutMs }));
    }),
    dial: (boxPort) => new Promise<Duplex>((ok, no) => {
      if (!ctl || ctl.readyState !== 1) return no(new Error('the box is not running'));
      const id = `d${nextId++}`;
      const timer = setTimeout(() => { dials.delete(id); no(new Error('the box did not answer in time')); }, 15_000);
      dials.set(id, { ok, timer });
      ctl.send(JSON.stringify({ op: 'dial', id, port: boxPort }));
    }),
    tunnel: (boxSocket, name, boxPort) => new Promise<void>((ok, no) => {
      if (!ctl || ctl.readyState !== 1) return no(new Error('the box is not running'));
      const id = nextId++;
      const timer = setTimeout(() => { waiting.delete(id); no(new Error('the box did not answer in time')); }, 60_000);
      waiting.set(id, { ok: (r) => (r.code === 0 ? ok() : no(new Error(r.stderr || 'the box could not open the socket'))), no, timer });
      ctl.send(JSON.stringify({ op: 'tunnel', id, listen: boxSocket, name, port: boxPort }));
    }),
    close: () => { try { ctl?.close(); } catch { /* benign */ } wss.close(); },
  };
}
