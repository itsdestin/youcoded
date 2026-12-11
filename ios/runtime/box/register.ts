// register.ts — plugs "the box" into the backend. Injected into the iPhone backend bundle ONLY (build-backend.mjs),
// like the built-in shell's register.ts. bridge.ts has the design; desktop/src/main/claude-box.ts is the socket
// this plugs into.
//
// The box is started the first time something needs Claude Code (a session, or the "is it signed in" question),
// not at launch: it costs memory and a second or two, and many people on an iPhone will never use Claude Code.
import { EventEmitter } from 'events';
import os from 'os';
import { Worker } from 'worker_threads';
import { setClaudeBox, hookInlet } from '../../../desktop/src/main/claude-box';
import { BOX_HOOK_SOCKET, BOX_OPEN_SOCKET } from './node-pty-box-names';
import net from 'net';
import { hasHost, hostCall } from '../../../desktop/src/main/headless/host-bridge';
import { log } from '../../../desktop/src/main/logger';
import { startBoxBridge, type BoxBridge } from './bridge';

/** What the backend expects a session's worker to look like (claude-box.ts keeps the type to itself). */
type SessionWorker = ReturnType<NonNullable<Parameters<typeof setClaudeBox>[0]>['startWorker']>;

// Set by the bundle's own banner (build-backend.mjs): where a file of the compiled tree lives on this phone.
declare const __ycPath: (rel: string) => string;

let starting: Promise<BoxBridge> | null = null;

/** Start the bridge, ask the app to open the hidden page, and wait until the box says Claude Code is ready. */
function ensure(): Promise<BoxBridge> {
  if (starting) return starting;
  const attempt = (async () => {
    const bridge = await startBoxBridge({
      home: os.homedir(), log: (line) => log('INFO', 'box', line),
      // A hook script in the box dialled the app: hand its connection to the app's hook relay.
      onTunnel: (name, connection) => {
        if (name === 'open') return openFromBox(bridge, connection);
        const inlet = hookInlet(); if (name === 'hooks' && inlet) inlet(connection); else connection.destroy();
      },
    });
    try {
      // The first start downloads Claude Code (about 110 MB), so this may take a minute on a slow connection.
      await hostCall('boxStart', { port: bridge.port, token: bridge.token, home: os.homedir() }, 30_000);
      const up = await Promise.race([
        bridge.ready,
        new Promise<never>((_, no) => setTimeout(() => no(new Error('the box did not start in time')), 15 * 60_000)),
      ]);
      if (!up.claude) throw new Error('Claude Code could not be installed in the box');
      // Permission prompts and session start-up reach the app through Claude Code's hook scripts (node-pty-box.ts
      // gives each session this socket's name).
      await bridge.tunnel(BOX_HOOK_SOCKET, 'hooks', 5100);
      await bridge.tunnel(BOX_OPEN_SOCKET, 'open', 5101);
      log('INFO', 'box', `ready, Claude Code ${up.claude}`);
      return bridge;
    } catch (e) {
      bridge.close();
      throw e;
    }
  })();
  starting = attempt;
  // A failed start is not remembered: the next request tries again (the phone may have been offline).
  attempt.catch((e) => { log('ERROR', 'box', `start failed: ${String((e as Error)?.message ?? e)}`); if (starting === attempt) starting = null; });
  return attempt;
}

/** Claude Code in the box asked for a web page to be opened (its sign-in page, mostly): open it on the phone.
 *  WHY the port: Claude Code's sign-in ends with the browser coming back to "this computer" on a port Claude Code
 *  listens on. Claude Code is in the box, the browser is on the phone, so for the length of a sign-in the phone
 *  listens on that same port and passes each connection into the box. That is what lets sign-in finish by itself,
 *  as on a computer, with no code to copy. */
function openFromBox(bridge: BoxBridge, connection: import('stream').Duplex): void {
  let text = '';
  connection.setEncoding('utf8');
  connection.on('data', (d: string) => { if (text.length < 8192) text += d; });
  connection.on('error', () => { /* benign: nothing was asked for */ });
  connection.on('end', () => {
    connection.destroy();
    let url: URL;
    try { url = new URL(text.trim()); } catch { return; }
    // Only web pages; the app's own opener applies its usual rules after this.
    if (url.protocol !== 'https:') return;
    const back = url.searchParams.get('redirect_uri');
    const port = back && /^http:\/\/localhost:(\d+)\//.exec(back)?.[1];
    if (port) passPortIntoBox(bridge, Number(port));
    hostCall('openExternal', { url: url.href }).catch((e) => log('WARN', 'box', `could not open a page for Claude Code: ${String((e as Error)?.message ?? e)}`));
  });
}

const passing = new Map<number, net.Server>();
function passPortIntoBox(bridge: BoxBridge, port: number): void {
  if (passing.has(port) || port < 1024 || port > 65535) return;
  const server = net.createServer((socket) => {
    socket.on('error', () => { /* benign: the browser dropped the connection */ });
    bridge.dial(port).then((inBox) => { socket.pipe(inBox); inBox.pipe(socket); inBox.on('close', () => socket.destroy()); socket.on('close', () => inBox.destroy()); },
      () => socket.destroy());
  });
  server.on('error', (e) => { passing.delete(port); log('WARN', 'box', `could not listen for the sign-in to come back: ${String(e.message)}`); });
  server.listen(port, '127.0.0.1');
  passing.set(port, server);
  // A sign-in is given ten minutes everywhere in the app; after that the port is let go.
  const timer = setTimeout(() => { passing.delete(port); server.close(); }, 10 * 60_000);
  timer.unref?.();
}

/** A session's terminal worker: pty-worker.js on a thread (pty-thread.ts), shaped like the worker PROGRAM the
 *  session manager starts everywhere else, so nothing there changes. */
class ThreadWorker extends EventEmitter {
  connected = true;
  readonly stderr = null;
  private thread: Worker | null = null;
  private held: unknown[] = [];

  constructor(sessionId: string) {
    super();
    ensure().then((bridge) => {
      if (!this.connected) return;
      const thread = new Worker(__ycPath('dist/ios-box/pty-thread.js'), {
        workerData: { port: bridge.port, token: bridge.token, id: sessionId, home: os.homedir() },
      });
      this.thread = thread;
      thread.on('message', (m) => {
        // WHY logged: build 21 on the phone ended every session at once and left no trace of why.
        if (m && m.type === 'exit') log(m.exitCode ? 'WARN' : 'INFO', 'box', 'session program ended', { sessionId, exitCode: m.exitCode });
        this.emit('message', m);
      });
      thread.on('error', (e) => { log('ERROR', 'box', 'session thread failed', { sessionId, error: String(e) }); this.emit('error', e); });
      thread.on('exit', (code) => { this.end(); this.emit('exit', code, null); this.emit('close', code, null); });
      this.bridge = bridge;
      const held = this.held; this.held = [];
      for (const m of held) this.post(m);
    }, (e) => {
      // The box could not start: reported the way a worker program that failed to start is.
      this.connected = false;
      this.emit('error', e instanceof Error ? e : new Error(String(e)));
    });
  }

  private bridge: BoxBridge | null = null;
  private before: Promise<unknown> = Promise.resolve();

  /**
   * Hand one message to the thread, in order. WHY "start" waits: a session's folder may be outside the home folder
   * (a new chat with no folder lives in the app's private data), and the box only sees folders shared with it.
   * Build 21 started Claude Code in a folder the box did not have, and the session ended at once.
   */
  private post(message: unknown): void {
    const m = message as { type?: string; cwd?: string };
    if (m && m.type === 'spawn' && m.cwd && this.bridge) {
      const bridge = this.bridge; const cwd = m.cwd;
      this.before = this.before.then(() => bridge.share(cwd)).catch((e) => log('ERROR', 'box', 'could not share the session folder', { folder: cwd, error: String((e as Error)?.message ?? e) }));
    }
    this.before = this.before.then(() => { this.thread?.postMessage(message); });
  }

  private end(): void {
    if (!this.connected) return;
    this.connected = false;
    this.emit('disconnect');
  }

  send(message: unknown, cb?: (error: Error | null) => void): boolean {
    if (!this.connected) throw new Error('the session\'s worker is gone');
    // Messages sent while the box is still starting wait for it (the session manager sends "spawn" at once).
    if (this.thread) this.post(message); else this.held.push(message);
    if (cb) setImmediate(() => cb(null));
    return true;
  }

  disconnect(): void {
    if (!this.connected) return;
    // pty-worker.js ends its program and itself when its parent hangs up; a thread is told so in a message.
    this.thread?.postMessage({ __disconnect: true });
    this.end();
  }

  kill(): boolean {
    void this.thread?.terminate();
    return true;
  }
}

setClaudeBox({
  // The app says at start-up whether this iPhone's iOS can run the box (BackendRunner.swift sets YOUCODED_BOX).
  available: () => process.env.YOUCODED_BOX === '1' && hasHost(),
  ensure: async () => { await ensure(); },
  startWorker: (sessionId) => new ThreadWorker(sessionId) as unknown as SessionWorker,
  runClaude: async (args, timeoutMs = 20_000) => {
    const bridge = await ensure();
    const r = await bridge.exec('claude', args, { timeoutMs });
    if (r.code === 0) return { stdout: r.stdout, stderr: r.stderr };
    // The shape execFile gives a failed command: callers read `stdout` off it (a signed-out `auth status` exits 1).
    throw Object.assign(new Error(`claude ${args.join(' ')} exited with ${r.code}`), { code: r.code, stdout: r.stdout, stderr: r.stderr });
  },
});
