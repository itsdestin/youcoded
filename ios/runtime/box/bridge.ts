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
import { WebSocketServer, type WebSocket } from 'ws';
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
  close(): void;
}

type Pair = { host?: WebSocket; box?: WebSocket; early: { data: Buffer; binary: boolean }[] };

export async function startBoxBridge(opts: { home: string; log?: (line: string) => void }): Promise<BoxBridge> {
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
    if (u.pathname === '/fs') return serveFs(ws, opts.home);
    if (u.pathname === '/pty-host') return join(id, 'host', ws);
    if (u.pathname === '/pty-box') return join(id, 'box', ws);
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
    exec: (file, args, o = {}) => new Promise<ExecResult>((ok, no) => {
      if (!ctl || ctl.readyState !== 1) return no(new Error('the box is not running'));
      const id = nextId++; const timeoutMs = o.timeoutMs ?? 30_000;
      // The page enforces the same limit inside the box; this one covers a page that stopped answering.
      const timer = setTimeout(() => { waiting.delete(id); no(new Error('the box did not answer in time')); }, timeoutMs + 5_000);
      waiting.set(id, { ok, no, timer });
      ctl.send(JSON.stringify({ op: 'exec', id, file, args, env: o.env, cwd: o.cwd, timeoutMs }));
    }),
    close: () => { try { ctl?.close(); } catch { /* benign */ } wss.close(); },
  };
}
