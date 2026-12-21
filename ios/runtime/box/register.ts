// register.ts — plugs "the box" into the backend. Injected into the iPhone backend bundle ONLY (build-backend.mjs),
// like the built-in shell's register.ts. bridge.ts has the design; desktop/src/main/claude-box.ts is the socket
// this plugs into.
//
// The box is started the first time something needs Claude Code (a session, or the "is it signed in" question),
// not at launch: it costs memory and a second or two, and many people on an iPhone will never use Claude Code.
import { EventEmitter } from 'events';
import os from 'os';
import { Worker } from 'worker_threads';
import { setClaudeBox, hookInlet, noteClaudeBoxSetUp, publishClaudeBoxProgress } from '../../../desktop/src/main/claude-box';
import { BOX_HOOK_SOCKET, BOX_OPEN_SOCKET } from './node-pty-box-names';
import net from 'net';
import fs from 'fs';
import path from 'path';
import { hasHost, hostCall } from '../../../desktop/src/main/headless/host-bridge';
import { powerSaveBlocker } from '../../../desktop/src/main/headless/electron-headless';
import { log } from '../../../desktop/src/main/logger';
import { listenLoopbackSockets, type LoopbackListener } from '../../../desktop/src/main/providers/loopback-listener';
import { startBoxBridge, type BoxBridge } from './bridge';

/** What the backend expects a session's worker to look like (claude-box.ts keeps the type to itself). */
type SessionWorker = ReturnType<NonNullable<Parameters<typeof setClaudeBox>[0]>['startWorker']>;

// Set by the bundle's own banner (build-backend.mjs): where a file of the compiled tree lives on this phone.
declare const __ycPath: (rel: string) => string;

let starting: Promise<BoxBridge> | null = null;
let live: BoxBridge | null = null;

/** How long a start may go without any news (a stage, a package, a share of the download) before it is given up.
 *  WHY counted from the last news, not from the beginning (pre-merge review, 2026-12-16): the first start fetches a few
 *  hundred MB, so on a slow connection a fixed 15 minutes closed a download that was going fine, and trying again
 *  began it from nothing. */
const QUIET_LIMIT_MS = 15 * 60_000;

/** Start the bridge, ask the app to open the hidden page, and wait until the box says Claude Code is ready. */
function ensure(): Promise<BoxBridge> {
  // WHY (build 23 on the phone): when the app is left for a moment iOS cuts the box's connections and the box
  // stops. The finished start was remembered for good, so every chat after that was handed a dead box and ended at
  // once ("the box is not running"). A box that has stopped is forgotten here and started again.
  if (live && !live.isUp()) { log('INFO', 'box', 'the box had stopped; starting it again'); try { live.close(); } catch { /* benign: already closed */ } live = null; starting = null; }
  if (starting) return starting;
  // WHY the screen is held on (Destin okayed this for setup; pre-merge review, 2026-12-16): a locked iPhone suspends the
  // app within seconds, which cuts the box's connections and ends a first start's download. Holding it also buys iOS's
  // short extra time when the person leaves the app (RootViewController keepAwake). A later start takes a second or two.
  const awake = powerSaveBlocker.start();
  let gaveUp: ((e: Error) => void) | null = null; let quiet: NodeJS.Timeout | undefined; let lastNews = ''; let settled = false;
  const news = () => { if (settled) return; clearTimeout(quiet); quiet = setTimeout(() => gaveUp?.(new Error('the box did not start in time')), QUIET_LIMIT_MS); };
  const attempt = (async () => {
    const bridge = await startBoxBridge({
      home: os.homedir(), log: (line) => log('INFO', 'box', line),
      // A first start's stages and download share, for setup's card (claude-box.ts onClaudeBoxProgress).
      onProgress: (p) => {
        // The page repeats itself every second, so only a figure that moved counts as news.
        const said = JSON.stringify(p); if (said !== lastNews) { lastNews = said; news(); }
        publishClaudeBoxProgress(p);
      },
      // A hook script in the box dialled the app: hand its connection to the app's hook relay.
      onTunnel: (name, connection) => {
        if (name === 'open') return openFromBox(bridge, connection);
        const inlet = hookInlet(); if (name === 'hooks' && inlet) inlet(connection); else connection.destroy();
      },
    });
    try {
      // The first start downloads Claude Code (about 110 MB), so this may take a minute on a slow connection.
      await hostCall('boxStart', { port: bridge.port, token: bridge.token, home: os.homedir() }, 30_000);
      const up = await Promise.race([bridge.ready, new Promise<never>((_, no) => { gaveUp = no; news(); })]);
      // WHY the box's own words (first outside tester, 2026-12-13): the bare sentence left nothing to act on.
      if (!up.claude) throw new Error(`Claude Code could not be installed in the box${up.claudeError ? ` (${up.claudeError})` : ''}`);
      // Permission prompts and session start-up reach the app through Claude Code's hook scripts (node-pty-box.ts
      // gives each session this socket's name).
      await bridge.tunnel(BOX_HOOK_SOCKET, 'hooks', 5100);
      await bridge.tunnel(BOX_OPEN_SOCKET, 'open', 5101);
      log('INFO', 'box', `ready, Claude Code ${up.claude}`);
      live = bridge;
      // Any start that worked counts as set up, also one begun by opening a chat (which does not pass claude-box.ts's `ensure`).
      noteClaudeBoxSetUp();
      return bridge;
    } catch (e) {
      bridge.close();
      throw e;
    }
  })().finally(() => { settled = true; clearTimeout(quiet); powerSaveBlocker.stop(awake); });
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

const passing = new Set<number>();
function passPortIntoBox(bridge: BoxBridge, port: number): void {
  if (passing.has(port) || port < 1024 || port > 65535) return;
  passing.add(port);
  // The person is in Safari now: iOS's short extra time keeps the box alive while they sign in (see `awake` in ensure).
  const awake = powerSaveBlocker.start();
  let server: LoopbackListener | null = null; let over = false;
  const end = () => { if (over) return; over = true; clearTimeout(timer); passing.delete(port); powerSaveBlocker.stop(awake); server?.close(); };
  // A sign-in is given ten minutes everywhere in the app; after that the port is let go.
  const timer = setTimeout(end, 10 * 60_000);
  timer.unref?.();
  // WHY the shared listener: it answers on both of the phone's own addresses ("localhost" can mean either) and is
  // reopened when iOS took it away while the app was off screen, as for the ChatGPT sign-in.
  listenLoopbackSockets(port, (socket) => {
    // Held until the browser has its answer (the app is still off screen at this moment); the port itself stays open for
    // the page's last requests.
    socket.on('close', () => powerSaveBlocker.stop(awake));
    socket.on('error', () => { /* benign: the browser dropped the connection */ });
    bridge.dial(port).then((inBox) => { socket.pipe(inBox); inBox.pipe(socket); inBox.on('close', () => socket.destroy()); socket.on('close', () => inBox.destroy()); },
      () => socket.destroy());
  }, (message, reason) => log('WARN', 'box', message, { reason })).then(
    (s) => { server = s; if (over) s.close(); },
    (e) => { log('WARN', 'box', `could not listen for the sign-in to come back: ${String((e as Error)?.message ?? e)}`); end(); });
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
    if (m && m.type === 'spawn') log('INFO', 'box', 'session start asked', { command: (m as { command?: string }).command, args: (m as { args?: string[] }).args, folder: m.cwd });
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

/**
 * The box's self-test, run on the phone itself. WHY: nobody can tap an iPhone's screen from a computer, and each
 * "try it and send a screenshot" round cost a day. A file named `Logs/box-selftest` in the app's folder (dropped
 * there over the cable) makes the next launch run the same steps a person would: start the box, ask whether
 * Claude is signed in, get one reply, run one command, open one live session. The result is written beside it as
 * `Logs/box-selftest.json`, with no account details in it. Runs once per request file.
 */
async function selfTest(): Promise<void> {
  const logs = path.join(os.homedir(), 'Logs');
  const request = path.join(logs, 'box-selftest');
  if (!fs.existsSync(request)) return;
  try { fs.unlinkSync(request); } catch { /* benign: it then runs again next launch */ }
  const steps: { step: string; ok: boolean; seconds: number; detail: string }[] = [];
  const save = (done: boolean) => { try { fs.writeFileSync(path.join(logs, 'box-selftest.json'), JSON.stringify({ at: new Date().toISOString(), done, steps }, null, 2)); } catch { /* benign: the log has the steps too */ } };
  const step = async (name: string, run: () => Promise<string>): Promise<boolean> => {
    const t = Date.now(); let ok = true; let detail = '';
    try { detail = await run(); } catch (e) { ok = false; detail = String((e as Error)?.message ?? e); }
    steps.push({ step: name, ok, seconds: Math.round((Date.now() - t) / 100) / 10, detail: detail.slice(0, 400) });
    log(ok ? 'INFO' : 'ERROR', 'box', `self-test: ${name}`, { ok, detail: detail.slice(0, 400) });
    save(false);
    return ok;
  };
  // The folder a chat with no folder starts in (main/no-folder.ts): outside home, so it must be shared first.
  const folder = path.join(process.env.YOUCODED_USER_DATA ?? os.homedir(), 'No folder');
  let bridge!: BoxBridge;
  if (await step('box starts', async () => { bridge = await ensure(); return 'ready'; })) {
    await step('version', async () => (await bridge.exec('claude', ['--version'], { timeoutMs: 30_000 })).stdout.trim());
    const signedIn = await step('signed in', async () => {
      const r = await bridge.exec('claude', ['auth', 'status'], { timeoutMs: 30_000 });
      // Only these two fields: the full answer names the account.
      const j = JSON.parse(r.stdout) as { loggedIn?: boolean; authMethod?: string };
      if (!j.loggedIn) throw new Error('not signed in');
      return String(j.authMethod);
    });
    await step('chat folder shared', async () => { fs.mkdirSync(folder, { recursive: true }); await bridge.share(folder); return folder.replace(/^.*\/Application\//, '…/'); });
    const ask = async (prompt: string, extra: string[]) => {
      const r = await bridge.exec('claude', ['-p', prompt, ...extra], { cwd: folder, timeoutMs: 180_000 });
      if (r.code !== 0) throw new Error(`exit ${r.code}: ${(r.stderr || r.stdout).trim()}`);
      return r.stdout.trim();
    };
    if (signedIn) {
      await step('one reply', () => ask('Reply with only the word ready.', []));
      await step('one command', async () => {
        const out = await ask('Run this shell command and reply with only its output: echo box-$((40+2))', ['--allowedTools', 'Bash']);
        if (!out.includes('box-42')) throw new Error('unexpected: ' + out);
        return out;
      });
    }
    await step('live session opens', () => new Promise<string>((ok, no) => {
      const w = new ThreadWorker('self-test');
      let text = ''; let over = false;
      const finish = (e: Error | null, v = '') => { if (over) return; over = true; clearTimeout(timer); try { w.send({ type: 'kill' }); } catch { /* benign: already gone */ } setTimeout(() => w.kill(), 3000); if (e) no(e); else ok(v); };
      const timer = setTimeout(() => finish(new Error('nothing drawn in 60 s: ' + text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\s+/g, ' ').slice(-200))), 60_000);
      w.on('message', (m: { type?: string; data?: string; exitCode?: number }) => {
        if (m.type === 'data' && typeof m.data === 'string') { text += m.data; if (/Claude Code|Welcome|trust/i.test(text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''))) finish(null, 'first screen drawn'); }
        if (m.type === 'exit') finish(new Error(`ended at once, exit ${m.exitCode}: ` + text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\s+/g, ' ').slice(-200)));
      });
      w.on('error', (e: Error) => finish(e));
      w.send({ type: 'spawn', command: 'claude', args: [], cwd: folder, cols: 80, rows: 30, sessionId: 'self-test', pipeName: '' });
    }));
  }
  // What iOS does every time the app is left or the phone locked: it cuts the page's connections while the box is
  // only paused (bridge.ts, LEAVING THE APP). The same cut, made on purpose: a session must carry on through it.
  if (bridge) await step('a session carries on after its connections are cut', () => new Promise<string>((ok, no) => {
    const w = new ThreadWorker('self-test-cut');
    let text = ''; let over = false; let cut = false;
    const finish = (e: Error | null, v = '') => { if (over) return; over = true; clearTimeout(timer); try { w.send({ type: 'kill' }); } catch { /* benign: already gone */ } setTimeout(() => w.kill(), 3000); if (e) no(e); else ok(v); };
    const timer = setTimeout(() => finish(new Error((cut ? 'nothing came back after the cut: ' : 'the shell did not start: ') + text.replace(/\s+/g, ' ').slice(-160))), 45_000);
    w.on('message', (m: { type?: string; data?: string; exitCode?: number }) => {
      if (m.type === 'exit') finish(new Error(`the session ended, exit ${m.exitCode}`));
      if (m.type !== 'data' || typeof m.data !== 'string') return;
      text += m.data;
      if (!cut && text.includes('before-42')) {
        cut = true; const at = Date.now();
        bridge.cutPageConnections();
        setTimeout(() => { try { w.send({ type: 'input', data: 'echo after-$((50+5))\r' }); } catch (e) { finish(e as Error); } }, 500);
        const seen = setInterval(() => { if (over) clearInterval(seen); else if (text.includes('after-55')) { clearInterval(seen); finish(null, `back in ${Math.round((Date.now() - at) / 100) / 10} s`); } }, 100);
      }
    });
    w.on('error', (e: Error) => finish(e));
    w.send({ type: 'spawn', command: 'bash', args: ['--norc'], cwd: os.homedir(), cols: 80, rows: 30, sessionId: '', pipeName: '' });
    w.send({ type: 'input', data: 'echo before-$((40+2))\r' });
  }));
  // The box really stopping (iOS ended its page for memory): the next request must start a new one.
  if (bridge) await step('box starts again after stopping', async () => {
    bridge.close();
    await new Promise((r) => setTimeout(r, 1500));
    const again = await ensure();
    if (again === bridge) throw new Error('the stopped box was handed out again');
    return (await again.exec('claude', ['--version'], { timeoutMs: 30_000 })).stdout.trim();
  });
  save(true);
}
/**
 * Test tasks for the box, handed over the cable while the app is open. WHY (Destin, 2026-12-11: "give some
 * real/comprehensive test tasks to the iphone claude code session to see what roadblocks/errors/etc claude
 * encounters"): nobody can type into an iPhone from a computer. A file `Logs/box-run.json` in the app's folder,
 *   { "script": "<shell script>", "cwd"?: "<folder>", "minutes"?: 30 }
 * is run in the box as soon as it is seen; everything it prints goes to `Logs/box-run.out` as it happens (readable
 * over the cable while it runs), and `Logs/box-run.done` gets the exit code at the end. One at a time.
 * TEST TOOLING, in our own copy only: `__YC_DEV_TOOLS__` is false in the public copy (ios/runtime/build-backend.mjs).
 */
let taskRunning = false;
async function runTask(): Promise<void> {
  if (taskRunning) return;
  const logs = path.join(os.homedir(), 'Logs');
  const request = path.join(logs, 'box-run.json');
  if (!fs.existsSync(request)) return;
  taskRunning = true;
  // The screen stays on while a task runs: a locked phone pauses the box, and nobody is there to unlock it.
  const awake = powerSaveBlocker.start();
  const out = path.join(logs, 'box-run.out'); const done = path.join(logs, 'box-run.done');
  try {
    const task = JSON.parse(fs.readFileSync(request, 'utf8')) as { script?: string; cwd?: string; minutes?: number };
    fs.unlinkSync(request);
    try { fs.unlinkSync(done); } catch { /* benign: no earlier run */ }
    fs.writeFileSync(out, '');
    if (!task.script) throw new Error('no "script" in box-run.json');
    const bridge = await ensure();
    const cwd = task.cwd || os.homedir();
    await bridge.share(cwd);
    const t = Date.now();
    log('INFO', 'box', 'test task started', { cwd, minutes: task.minutes ?? 30 });
    // The script's own output is written by the box straight into the shared folder, so it can be read while it runs.
    const r = await bridge.exec('bash', ['-c', `{ ${task.script}\n} > "$YC_OUT" 2>&1`], { cwd, env: { YC_OUT: out }, timeoutMs: (task.minutes ?? 30) * 60_000 });
    fs.writeFileSync(done, JSON.stringify({ code: r.code, seconds: Math.round((Date.now() - t) / 1000), stderr: r.stderr.slice(-400) }));
    log('INFO', 'box', 'test task ended', { code: r.code, seconds: Math.round((Date.now() - t) / 1000) });
  } catch (e) {
    try { fs.writeFileSync(done, JSON.stringify({ failed: String((e as Error)?.message ?? e) })); } catch { /* benign: the log has it */ }
    log('ERROR', 'box', 'test task failed', { error: String((e as Error)?.message ?? e) });
  } finally { taskRunning = false; powerSaveBlocker.stop(awake); }
}
declare const __YC_DEV_TOOLS__: boolean | undefined;
if (typeof __YC_DEV_TOOLS__ !== 'undefined' && __YC_DEV_TOOLS__ && process.env.YOUCODED_BOX === '1' && hasHost()) setInterval(() => { void runTask(); }, 5000).unref?.();

// A moment after start-up, so the app's own launch is not slowed by it.
setTimeout(() => { if (process.env.YOUCODED_BOX === '1' && hasHost()) void selfTest().catch((e) => log('ERROR', 'box', 'self-test failed', { error: String(e) })); }, 4000);
