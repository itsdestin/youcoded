// The admin-password socket: a REAL unix socket in a temp dir,
// with `verify()` injected (so this exercises AskpassServer's OWN protocol
// logic — the 5-step handshake, byte cap, attempt counting, deliver/
// refuse/withdraw — independent of real /proc state or a real sudo).
// `resolvePeerPid` is left at its REAL implementation: the test client and
// this server run in the SAME process, so the kernel's own SO_PEERCRED
// genuinely reports `process.pid` for every connection here, which is also
// what proves the startup self-test (peer-cred.ts's `selfTest`) for real.
import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as net from 'net';
import { spawn } from 'child_process';
import { AskpassServer, type AskpassAskEvent } from '../src/main/harness/askpass/askpass-server';
import { selfTest as peerCredSelfTest } from '../src/main/harness/askpass/peer-cred';
import { RunningCalls } from '../src/main/harness/askpass/running-calls';
import type { ProcReader, ProcStat, PidHandle } from '../src/main/harness/askpass/proc-info';
import type { VerifyResult } from '../src/main/harness/askpass/verify';

/** "Still the same untraced, now-hardened process" for any pid: every connection here is this test process talking to itself. */
function makeHealthyReader(): ProcReader {
  return {
    exePath: async () => null, cmdline: async () => null, ppid: async () => null, uids: async () => null, comm: async () => null,
    environ: async () => null, // "now EACCES": the proof of hardening
    startTime: async () => 4242, // unchanged across pre/post-harden reads
    tracerPid: async () => 0,
    statPath: async (_p: string): Promise<ProcStat | null> => null,
    pidfdOpen: async (): Promise<PidHandle | null> => null,
  };
}

/** Every pidfdOpen returns a trackable handle, so the server's pin-holding is observable. */
function withTrackablePins(base: ProcReader): { reader: ProcReader; pins: Array<{ closed: boolean }> } {
  const pins: Array<{ closed: boolean }> = [];
  const reader: ProcReader = {
    ...base,
    pidfdOpen: async (): Promise<PidHandle | null> => {
      const pin = { closed: false };
      pins.push(pin);
      return { close(): void { pin.closed = true; } };
    },
  };
  return { reader, pins };
}

const cleanupDirs: string[] = [];
afterEach(() => { for (const dir of cleanupDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'youcoded-askpass-server-test-'));
  cleanupDirs.push(dir);
  return dir;
}

interface TestServerOptions { reader?: ProcReader; handshakeTimeoutMs?: number; hardenTimeoutMs?: number; verifyTimeoutMs?: number }

async function startTestServer(options: TestServerOptions = {}) {
  const runningCalls = new RunningCalls();
  let verifyResult: VerifyResult = { ok: false, reason: 'peer-unresolvable' };
  const server = new AskpassServer({
    execPath: '/fake/execPath', helperScriptRealpath: '/fake/askpass.cjs', runningCalls, platform: 'linux', socketDirOverride: makeTempDir(),
    reader: options.reader ?? makeHealthyReader(),
    handshakeTimeoutMs: options.handshakeTimeoutMs, hardenTimeoutMs: options.hardenTimeoutMs, verifyTimeoutMs: options.verifyTimeoutMs,
    verify: async () => verifyResult,
  });
  await server.start();
  expect(server.available).toBe(true);
  return { server, runningCalls, setVerifyResult: (r: VerifyResult) => { verifyResult = r; } };
}

/** The client half of the real protocol: connect, send the v:2 handshake, read lines back. */
class TestClient {
  readonly socket: net.Socket;
  private buffer = Buffer.alloc(0);

  constructor(socketPath: string) { this.socket = net.createConnection({ path: socketPath }); }
  connect(): Promise<void> {
    return new Promise((resolve, reject) => { this.socket.once('connect', resolve); this.socket.once('error', reject); });
  }
  send(obj: unknown): void { this.socket.write(JSON.stringify(obj) + '\n'); }

  nextLine(timeoutMs = 3000): Promise<string> {
    return new Promise((resolve, reject) => {
      const take = (): string | null => {
        const nl = this.buffer.indexOf(0x0a);
        if (nl === -1) return null;
        const line = this.buffer.subarray(0, nl).toString('utf8');
        this.buffer = this.buffer.subarray(nl + 1);
        return line;
      };
      const first = take();
      if (first !== null) { resolve(first); return; }
      const done = () => { clearTimeout(timer); this.socket.off('data', onData); this.socket.off('close', onClose); };
      const onData = (chunk: Buffer) => {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        const line = take();
        if (line !== null) { done(); resolve(line); }
      };
      const onClose = () => { done(); reject(new Error('socket closed before a line arrived')); };
      const timer = setTimeout(() => { done(); reject(new Error('timed out waiting for a line')); }, timeoutMs);
      this.socket.on('data', onData);
      this.socket.once('close', onClose);
    });
  }

  destroy(): void { this.socket.destroy(); }
}

function waitForAsk(server: AskpassServer): Promise<AskpassAskEvent> {
  return new Promise((resolve) => server.once('ask', resolve));
}

/** Runs handshake, verify and the harden round-trip; returns once the server has emitted 'ask'. */
async function driveToAsk(server: AskpassServer, socketPath: string): Promise<{ client: TestClient; ask: AskpassAskEvent }> {
  const client = new TestClient(socketPath);
  await client.connect();
  const askPromise = waitForAsk(server);
  client.send({ v: 2 });
  const hardenLine = await client.nextLine();
  expect(JSON.parse(hardenLine)).toEqual({ harden: true });
  client.send({ hardened: true });
  const ask = await askPromise;
  return { client, ask };
}

const OK_VERIFY_RESULT = (overrides?: Partial<Extract<VerifyResult, { ok: true }>>): VerifyResult => ({
  ok: true,
  sudoPid: 111,
  sudoArgv: ['sudo', 'apt', 'update'],
  sudoExePath: '/usr/bin/sudo',
  callRoot: 222,
  via: undefined,
  ...overrides,
});

// WHY these platform skips: the admin-password feature only ever starts on Linux; on Windows the socket listen is refused (EACCES)
// and on macOS the kernel peer-pid self-test and the OS-injected __CF_USER_TEXT_ENCODING make these fail for reasons no user can reach.
const NOT_LINUX = process.platform !== 'linux';

/** A started server with call root 222 registered and a healthy verify result — the setup most tests share. */
async function askSetup(opts: TestServerOptions & { verify?: Partial<Extract<VerifyResult, { ok: true }>>; specialist?: string } = {}) {
  const t = await startTestServer(opts);
  t.runningCalls.register(222, 1, { sessionId: 'sess-1', toolCallId: 'tool-1', ...(opts.specialist ? { specialist: opts.specialist } : {}) });
  t.setVerifyResult(OK_VERIFY_RESULT(opts.verify));
  return t;
}

/** Connects, sends the handshake and returns the first reply line (no harden step). */
async function handshake(server: AskpassServer): Promise<{ client: TestClient; reply: unknown }> {
  const client = new TestClient(server.socketPath!);
  await client.connect();
  client.send({ v: 2 });
  return { client, reply: JSON.parse(await client.nextLine()) };
}


describe.skipIf(NOT_LINUX)('the password prompt socket: a person answers', () => {
  it('delivers a typed password exactly once and wipes the caller\'s copy; refuse and unknown ids behave', async () => {
    const { server } = await askSetup({ specialist: 'reviewer', verify: { via: 'install.sh' } });
    const { client, ask } = await driveToAsk(server, server.socketPath!);
    // "via" and the specialist are carried through from verification onto the ask.
    expect(ask).toMatchObject({ sudoPid: 111, callRoot: 222, sessionId: 'sess-1', toolCallId: 'tool-1', attempt: 0, via: 'install.sh', specialist: 'reviewer' });

    const password = Buffer.from('sentinel-pw-deliver', 'utf8');
    expect(server.deliver(ask.askId, password)).toBe(true);
    expect(password.every((b) => b === 0)).toBe(true);
    expect(JSON.parse(await client.nextLine())).toEqual({ ok: true, password: 'sentinel-pw-deliver' });
    expect(server.deliver(ask.askId, Buffer.from('x'))).toBe(false); // already resolved
    expect(server.deliver('does-not-exist', Buffer.from('x'))).toBe(false);
    expect(server.refuse('does-not-exist')).toBe(false);
    client.destroy();

    const second = await driveToAsk(server, server.socketPath!);
    expect(server.refuse(second.ask.askId)).toBe(true);
    expect(JSON.parse(await second.client.nextLine())).toEqual({ ok: false });
    expect(server.refuse(second.ask.askId)).toBe(false);
    second.client.destroy();
    await server.stop();
  });

  it('a helper that goes away before an answer is reported as withdrawn and the ask is gone', async () => {
    const { server } = await askSetup();
    const { client, ask } = await driveToAsk(server, server.socketPath!);
    const withdrawn = new Promise<string>((resolve) => server.once('withdrawn', resolve));
    client.destroy();
    expect(await withdrawn).toBe(ask.askId);
    expect(server.refuse(ask.askId)).toBe(false);
    await server.stop();
  });

  it('counts wrong-password retries per sudo process, but a reused pid number is a brand-new attempt', async () => {
    const { server } = await askSetup({ verify: { sudoPid: 777 } });
    const first = await driveToAsk(server, server.socketPath!);
    expect(first.ask.attempt).toBe(0);
    server.refuse(first.ask.askId); // wrong password: sudo retries under the SAME sudo pid
    first.client.destroy();
    const retry = await driveToAsk(server, server.socketPath!);
    expect(retry.ask).toMatchObject({ attempt: 1, sudoPid: 777 });
    server.deliver(retry.ask.askId, Buffer.from('correct'));
    retry.client.destroy();
    await server.stop();

    // sudo pid 555 shows up under two DIFFERENT start times: a different process sharing the number, not a retry.
    const startTimes = [100, 200];
    let reads = 0;
    const reader: ProcReader = {
      ...makeHealthyReader(),
      startTime: async (pid: number) => (pid === process.pid ? 4242 : pid === 555 ? startTimes[reads++] ?? null : null),
    };
    const t = await startTestServer({ reader });
    t.runningCalls.register(222, 1, { sessionId: 'sess-A', toolCallId: 'tool-A' });
    t.runningCalls.register(333, 2, { sessionId: 'sess-B', toolCallId: 'tool-B' });
    t.setVerifyResult(OK_VERIFY_RESULT({ sudoPid: 555, callRoot: 222 }));
    const a = await driveToAsk(t.server, t.server.socketPath!);
    expect(a.ask.attempt).toBe(0);
    t.server.deliver(a.ask.askId, Buffer.from('pw-a'));
    a.client.destroy();
    t.setVerifyResult(OK_VERIFY_RESULT({ sudoPid: 555, callRoot: 333 }));
    const b = await driveToAsk(t.server, t.server.socketPath!);
    expect(b.ask).toMatchObject({ attempt: 0, callRoot: 333 });
    t.server.deliver(b.ask.askId, Buffer.from('pw-b'));
    b.client.destroy();
    await t.server.stop();
  });
});

describe.skipIf(NOT_LINUX)('the password prompt socket: refusals before anyone is asked', () => {
  it('a failed verification, or an unregistered call, is refused with no ask; the refusal names its call when there is one', async () => {
    const { server, runningCalls, setVerifyResult } = await startTestServer();
    let askFired = false;
    server.once('ask', () => { askFired = true; });
    const refused: unknown[] = [];
    server.on('refused', (e) => refused.push(e));

    // Unregistered peer: refused, and nothing to explain it on.
    setVerifyResult({ ok: false, reason: 'parent-not-setuid' });
    const lonely = await handshake(server);
    expect(lonely.reply).toEqual({ ok: false });
    // settle: nothing more should be reported for a peer that belongs to no call
    await new Promise((r) => setImmediate(r));
    expect(refused).toHaveLength(0);
    lonely.client.destroy();

    // Registered peer (this test process is the kernel peer): the reason reaches the call so its command can explain it.
    runningCalls.register(process.pid, 4242, { sessionId: 'sess-9', toolCallId: 'tool-9' });
    const known = await handshake(server);
    expect(known.reply).toEqual({ ok: false });
    await vi.waitFor(() => expect(refused).toEqual([{ toolCallId: 'tool-9', sessionId: 'sess-9', reason: 'parent-not-setuid' }]));
    known.client.destroy();

    // Verified but the call root is not registered: still refused.
    setVerifyResult(OK_VERIFY_RESULT());
    const unregistered = await handshake(server);
    expect(unregistered.reply).toEqual({ ok: false });
    expect(askFired).toBe(false);
    unregistered.client.destroy();
    await server.stop();
  });

  it('drops a connection that speaks the old protocol, or sends a line past the byte cap', async () => {
    const { server } = await startTestServer();
    const old = new TestClient(server.socketPath!);
    await old.connect();
    old.send({ v: 1 });
    await expect(old.nextLine(1000)).rejects.toThrow();
    const flood = new TestClient(server.socketPath!);
    await flood.connect();
    flood.socket.write(Buffer.alloc(4096, 'a'.charCodeAt(0))); // no newline anywhere, well over the cap
    await expect(flood.nextLine(2000)).rejects.toThrow();
    await server.stop();
  });

  it('drops a connection that never sends its handshake, or never confirms the hardening step', async () => {
    const silent = await startTestServer({ handshakeTimeoutMs: 30 });
    const quiet = new TestClient(silent.server.socketPath!);
    await quiet.connect();
    await expect(quiet.nextLine(2000)).rejects.toThrow();
    await silent.server.stop();

    const { server } = await askSetup({ hardenTimeoutMs: 30 });
    const { client, reply } = await handshake(server);
    expect(reply).toEqual({ harden: true });
    await expect(client.nextLine(2000)).rejects.toThrow(); // never replies {"hardened":true}
    client.destroy();
    await server.stop();
  });

  it('refuses and aborts a verification still mid-flight when its own timeout passes', async () => {
    let capturedSignal: AbortSignal | undefined;
    const server = new AskpassServer({
      execPath: '/fake/execPath', helperScriptRealpath: '/fake/askpass.cjs', runningCalls: new RunningCalls(),
      reader: makeHealthyReader(), platform: 'linux', socketDirOverride: makeTempDir(), verifyTimeoutMs: 30,
      verify: (_pid: number, signal?: AbortSignal) => { capturedSignal = signal; return new Promise<VerifyResult>(() => {}); }, // a hung ancestor walk
    });
    await server.start();
    const { client, reply } = await handshake(server);
    expect(reply).toEqual({ ok: false });
    expect(capturedSignal?.aborted).toBe(true);
    client.destroy();
    await server.stop();
  });
});

describe.skipIf(NOT_LINUX)('the password prompt socket: a helper that fails the hardening step is turned away', () => {
  // WHY: after the helper says it hardened itself, the server re-checks from outside; a lie must not reach a password.
  it.each([
    ['says something other than "hardened"', makeHealthyReader(), { nope: true }],
    ['is still readable from outside (not actually hardened)', { ...makeHealthyReader(), environ: async () => new Map([['A', '1']]) }, { hardened: true }],
    ['is being traced by something', { ...makeHealthyReader(), tracerPid: async () => 99 }, { hardened: true }],
    ['was swapped for another process (start time moved)', (() => { let n = 0; return { ...makeHealthyReader(), startTime: async () => 4242 + n++ }; })(), { hardened: true }],
  ])('a helper that %s gets a refusal and no ask', async (_n, reader, answer) => {
    const { server } = await askSetup({ reader });
    let asked = false;
    server.once('ask', () => { asked = true; });
    const { client, reply } = await handshake(server);
    expect(reply).toEqual({ harden: true });
    client.send(answer);
    expect(JSON.parse(await client.nextLine())).toEqual({ ok: false });
    expect(asked).toBe(false);
    client.destroy();
    await server.stop();
  });

  it('a connection whose kernel peer cannot be identified is refused', async () => {
    const dir = makeTempDir();
    const server = new AskpassServer({
      execPath: '/fake/execPath', helperScriptRealpath: '/fake/askpass.cjs', runningCalls: new RunningCalls(), reader: makeHealthyReader(),
      platform: 'linux', socketDirOverride: dir, resolvePeerPid: () => null,
    });
    await server.start();
    const { client, reply } = await handshake(server);
    expect(reply).toEqual({ ok: false });
    client.destroy();
    await server.stop();
  });

  it('stopping the server refuses whoever is still waiting for an answer', async () => {
    const t = await askSetup();
    const waiting = await driveToAsk(t.server, t.server.socketPath!);
    const answer = waiting.client.nextLine(); // listen before stopping: the refusal is written during stop()
    await t.server.stop();
    expect(JSON.parse(await answer)).toEqual({ ok: false });
    waiting.client.destroy();
  });
});

describe.skipIf(NOT_LINUX)('the helper pin stays open until the ask is settled', () => {
  // WHY: if the pin only covered verification, it would already be closed when 'ask' fires and a recycled pid could slip in.
  it.each([
    ['deliver', (s: AskpassServer, id: string) => s.deliver(id, Buffer.from('pw'))],
    ['refuse', (s: AskpassServer, id: string) => s.refuse(id)],
    ['withdraw', async (_s: AskpassServer, _id: string, c?: TestClient) => { c!.destroy(); }],
  ])('is open when the ask is raised and closes on %s', async (_n, finish) => {
    const { reader, pins } = withTrackablePins(makeHealthyReader());
    const { server } = await askSetup({ reader });
    const { client, ask } = await driveToAsk(server, server.socketPath!);
    expect(pins).toHaveLength(1);
    expect(pins[0].closed).toBe(false);
    await finish(server, ask.askId, client);
    await vi.waitFor(() => expect(pins[0].closed).toBe(true));
    client.destroy();
    await server.stop();
  });

  it('closes right away when verification fails, before any ask', async () => {
    const { reader, pins } = withTrackablePins(makeHealthyReader());
    const { server, setVerifyResult } = await startTestServer({ reader });
    setVerifyResult({ ok: false, reason: 'wrong-exe' });
    const { client } = await handshake(server);
    expect(pins).toHaveLength(1);
    expect(pins[0].closed).toBe(true);
    client.destroy();
    await server.stop();
  });
});

describe.skipIf(NOT_LINUX)('the socket file itself', () => {
  it('starts available with the kernel peer check agreeing, and re-creates a deleted file owner-only', async () => {
    const { server } = await startTestServer();
    const p = server.socketPath!;
    expect(await peerCredSelfTest(p)).toBe(true);
    // WHY: every native session's Bash env carries one socket path for the whole run; a deleted file must come back (socket-repair.ts).
    fs.unlinkSync(p);
    await server.ensureListening();
    expect(fs.statSync(p).mode & 0o777).toBe(0o600);
    await new Promise<void>((resolve, reject) => { const c = net.createConnection(p, () => { c.end(); resolve(); }); c.on('error', reject); });
    await server.stop();
    expect(fs.existsSync(p)).toBe(false);
  });

  // WHY: a crashed app left askpass-<pid>.sock files behind (11 found in the real runtime dir). start() sweeps its own dir; temp dir only.
  it('start() removes a dead pid\'s socket file and leaves a live pid\'s and an unrelated file alone', async () => {
    const dir = makeTempDir();
    const pidOf = (child: ReturnType<typeof spawn>, wait: 'close' | 'spawn'): Promise<number> => new Promise((resolve, reject) => {
      child.once('spawn', () => {
        if (child.pid === undefined) { reject(new Error('child never got a pid')); return; }
        const pid = child.pid;
        if (wait === 'spawn') resolve(pid); else child.once('close', () => resolve(pid));
      });
      child.once('error', reject);
    });
    const deadPid = await pidOf(spawn(process.execPath, ['-e', '']), 'close');
    const liveChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)']);
    const livePid = await pidOf(liveChild, 'spawn');
    const dead = path.join(dir, `askpass-${deadPid}.sock`);
    const live = path.join(dir, `askpass-${livePid}.sock`);
    const unrelated = path.join(dir, 'not-a-socket.txt');
    for (const f of [dead, live, unrelated]) fs.writeFileSync(f, '');
    const server = new AskpassServer({ execPath: '/fake/execPath', helperScriptRealpath: '/fake/askpass.cjs', runningCalls: new RunningCalls(), reader: makeHealthyReader(), platform: 'linux', socketDirOverride: dir });
    try {
      await server.start();
      expect(server.available).toBe(true);
      expect(fs.existsSync(dead)).toBe(false);
      expect(fs.existsSync(live)).toBe(true);
      expect(fs.existsSync(unrelated)).toBe(true);
    } finally {
      await server.stop();
      liveChild.kill();
    }
  });
});

// Cross-file discipline: the leaked sockets came from test code building a real AskpassServer against the real default dir.
// Isolation is `socketDirOverride`, or an `XDG_RUNTIME_DIR` redirect for tests that trigger the production wiring indirectly.
describe('no test file builds a password socket without isolating its directory', () => {
  it('every "new AskpassServer(" in tests/ shares its file with socketDirOverride or an XDG_RUNTIME_DIR override', () => {
    const testsDir = path.resolve(__dirname);
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { walk(full); continue; }
        if (!entry.name.endsWith('.test.ts') && !entry.name.endsWith('.test.tsx')) continue;
        const contents = fs.readFileSync(full, 'utf8');
        if (!contents.includes('new AskpassServer(')) continue;
        if (!contents.includes('socketDirOverride') && !contents.includes('XDG_RUNTIME_DIR')) offenders.push(path.relative(testsDir, full));
      }
    };
    walk(testsDir);
    expect(offenders).toEqual([]);
  });
});
