// Who may receive a typed admin password: verifyAskpassPeer driven by a fake /proc (no real /proc, no real sudo).
// The accept path (with and without a wrapper script), then every way an impostor or a recycled pid gets refused.
import { describe, it, expect } from 'vitest';
import { verifyAskpassPeer, type VerifyDeps } from '../src/main/harness/askpass/verify';
import { RunningCalls } from '../src/main/harness/askpass/running-calls';
import type { ProcReader, ProcStat, PidHandle } from '../src/main/harness/askpass/proc-info';

const EXEC_PATH = '/opt/YouCoded/youcoded';
const HELPER_SCRIPT = '/opt/YouCoded/resources/app.asar.unpacked/scripts/askpass/askpass.cjs';
const OUR_UID = 1000;
const SUDO = '/usr/bin/sudo';

interface FakeProc {
  ppid: number | null; exePath: string | null; cmdline: string[] | null; environ: Map<string, string> | null;
  startTime: number | null; tracerPid: number; uids: { real: number; effective: number } | null; comm: string | null;
}

/** In-memory /proc by pid. `recycled` pids report a different start time from their second read on (the pid-reuse race). */
class FakeProcReader implements ProcReader {
  private readonly reads = new Map<number, number>();
  constructor(private readonly procs: Map<number, FakeProc>, private readonly stats: Map<string, ProcStat>, private readonly recycled = new Set<number>()) {}
  async exePath(pid: number) { return this.procs.get(pid)?.exePath ?? null; }
  async cmdline(pid: number) { return this.procs.get(pid)?.cmdline ?? null; }
  async environ(pid: number) { return this.procs.get(pid)?.environ ?? null; }
  async ppid(pid: number) { return this.procs.get(pid)?.ppid ?? null; }
  async startTime(pid: number) {
    const t = this.procs.get(pid)?.startTime ?? null;
    if (t === null) return null;
    const n = (this.reads.get(pid) ?? 0) + 1;
    this.reads.set(pid, n);
    return n > 1 && this.recycled.has(pid) ? t + 999 : t;
  }
  async tracerPid(pid: number) { return this.procs.get(pid)?.tracerPid ?? -1; }
  async statPath(p: string) { return this.stats.get(p) ?? null; }
  async pidfdOpen(_pid: number): Promise<PidHandle | null> { return null; } // always the start-time-only fallback
  async uids(pid: number) { return this.procs.get(pid)?.uids ?? null; }
  async comm(pid: number) { return this.procs.get(pid)?.comm ?? null; }
}

const user = { real: OUR_UID, effective: OUR_UID };
const scriptProc = (ppid: number, script: string | null, startTime: number): FakeProc => ({
  ppid, exePath: '/bin/bash', cmdline: script === null ? null : ['bash', script], environ: null, startTime, tracerPid: 0, uids: user, comm: 'bash',
});
const DIR: ProcStat = { uid: 0, mode: 0o755, isFile: false, isDirectory: true };
const SETUID_SUDO: ProcStat = { uid: 0, mode: 0o4755, isFile: true, isDirectory: false };
const fileStat = (uid: number, mode: number): ProcStat => ({ uid, mode, isFile: true, isDirectory: false });
const GOOD_ENVIRON = new Map([['ELECTRON_RUN_AS_NODE', '1'], ['YOUCODED_ASKPASS_SOCKET', '/run/user/1000/youcoded/askpass-123.sock']]);

const baseFilesystem = () => new Map<string, ProcStat>([['/', DIR], ['/usr', DIR], ['/usr/bin', DIR], [SUDO, SETUID_SUDO]]);

/** The legitimate tree: helper(500) -> sudo(400) -> call root shell(300). Each refusal row breaks exactly one thing. */
function goodProcs(): Map<number, FakeProc> {
  return new Map<number, FakeProc>([
    [500, { ppid: 400, exePath: EXEC_PATH, cmdline: [EXEC_PATH, HELPER_SCRIPT], environ: new Map(GOOD_ENVIRON), startTime: 50000, tracerPid: 0, uids: user, comm: 'youcoded' }],
    // WHY exe and environ are null: a real setuid sudo's are EACCES to us; verification must work from uids/comm instead.
    [400, { ppid: 300, exePath: null, environ: null, cmdline: ['sudo', 'apt', 'update'], startTime: 40000, tracerPid: 0, uids: { real: OUR_UID, effective: 0 }, comm: 'sudo' }],
    [300, { ppid: 2, exePath: '/bin/bash', cmdline: ['bash'], environ: null, startTime: 30000, tracerPid: 0, uids: user, comm: 'bash' }],
  ]);
}

interface Opts { registerRoot?: { pid: number; startTime: number }; recycled?: Set<number>; retryMs?: number; pollMs?: number; skipRegister?: boolean }
function makeDeps(procs: Map<number, FakeProc>, stats: Map<string, ProcStat>, opts: Opts = {}): VerifyDeps {
  const runningCalls = new RunningCalls();
  if (!opts.skipRegister) {
    const r = opts.registerRoot ?? { pid: 300, startTime: 30000 };
    runningCalls.register(r.pid, r.startTime, { sessionId: 's1', toolCallId: 't1' });
  }
  return {
    reader: new FakeProcReader(procs, stats, opts.recycled), execPath: EXEC_PATH, helperScriptRealpath: HELPER_SCRIPT, runningCalls,
    platform: 'linux', registrationRetryMs: opts.retryMs ?? 0, registrationPollMs: opts.pollMs, ourUid: OUR_UID,
  };
}
const verify = (procs = goodProcs(), stats = baseFilesystem(), opts?: Opts) => verifyAskpassPeer(500, makeDeps(procs, stats, opts));

describe('a password is only handed to the genuine helper under a genuine sudo', () => {
  it('accepts the real chain, naming the outermost wrapper script the person approved (or none for a direct sudo)', async () => {
    expect(await verify()).toEqual({ ok: true, sudoPid: 400, sudoArgv: ['sudo', 'apt', 'update'], sudoExePath: SUDO, callRoot: 300, via: undefined });

    // call root -> install.sh -> helper.sh -> sudo: the card names install.sh, not the implementation detail it runs.
    const procs = goodProcs();
    procs.get(400)!.ppid = 350;
    procs.set(350, scriptProc(360, 'helper.sh', 35000));
    procs.set(360, scriptProc(300, 'install.sh', 36000));
    expect(await verify(procs)).toMatchObject({ ok: true, via: 'install.sh', callRoot: 300 });
  });

  it('refuses rather than reporting "direct" when a wrapper script hop cannot be read', async () => {
    const procs = goodProcs();
    procs.get(400)!.ppid = 350;
    procs.set(350, scriptProc(300, null, 35000));
    expect(await verify(procs)).toEqual({ ok: false, reason: 'via-chain-unreadable' });
  });

  it('accepts an absolute sudo path and checks that exact path, never a fixed-location fallback', async () => {
    const procs = goodProcs();
    procs.get(400)!.cmdline = ['/opt/vendor/sudo', 'apt', 'update'];
    const stats = baseFilesystem();
    stats.delete(SUDO); // proves the fixed list is not consulted
    stats.set('/opt/vendor', DIR); stats.set('/opt', DIR); stats.set('/opt/vendor/sudo', SETUID_SUDO);
    expect(await verify(procs, stats)).toMatchObject({ ok: true, sudoExePath: '/opt/vendor/sudo' });
  });

  it('stops with "aborted" on a cancelled signal, and refuses outright on macOS while that is off', async () => {
    const controller = new AbortController();
    controller.abort();
    expect(await verifyAskpassPeer(500, { ...makeDeps(goodProcs(), baseFilesystem()), signal: controller.signal })).toEqual({ ok: false, reason: 'aborted' });
    expect(await verifyAskpassPeer(500, { ...makeDeps(goodProcs(), baseFilesystem()), platform: 'darwin' })).toEqual({ ok: false, reason: 'macos-disabled' });
  });

  // Each row breaks one thing; the reason must be the specific one (callers show different explanations).
  type Setup = (p: Map<number, FakeProc>, f: Map<string, ProcStat>, o: Opts) => void;
  it.each<[string, Setup, string]>([
    ['a helper whose real exe is not our own', (p) => { p.get(500)!.exePath = '/tmp/evil-node'; }, 'wrong-exe'],
    ['extra argv (--require)', (p) => { p.get(500)!.cmdline = [EXEC_PATH, '--require=/tmp/evil.js', HELPER_SCRIPT]; }, 'wrong-argv'],
    ['a helper pointing at the wrong script', (p) => { p.get(500)!.cmdline = [EXEC_PATH, '/tmp/not-the-real-askpass.cjs']; }, 'wrong-argv'],
    ['an extra environment variable (NODE_OPTIONS hijack)', (p) => { p.get(500)!.environ = new Map([...GOOD_ENVIRON, ['NODE_OPTIONS', '--require=/tmp/evil.js']]); }, 'wrong-env-keys'],
    ['a missing environment variable', (p) => { const e = new Map(GOOD_ENVIRON); e.delete('YOUCODED_ASKPASS_SOCKET'); p.get(500)!.environ = e; }, 'wrong-env-keys'],
    ['a traced helper', (p) => { p.get(500)!.tracerPid = 12345; }, 'traced'],
    ['a fake sudo with the wrong kernel-set name', (p) => { p.get(400)!.comm = 'notsudo'; }, 'parent-not-sudo-basename'],
    ['a parent that never reached effective uid 0', (p) => { p.get(400)!.uids = user; }, 'parent-euid-not-root'],
    ['a root-effective parent that belongs to another user', (p) => { p.get(400)!.uids = { real: OUR_UID + 1, effective: 0 }; }, 'parent-real-uid-mismatch'],
    ['a bare "sudo" with no fixed install location on this machine', (_p, f) => f.clear(), 'no-verified-sudo-candidate'],
    ['an absolute sudo path failing the ownership check, without falling back to /usr/bin/sudo', (p, f) => {
      p.get(400)!.cmdline = ['/opt/vendor/sudo', 'apt', 'update'];
      f.set('/opt/vendor', DIR); f.set('/opt', DIR); f.set('/opt/vendor/sudo', fileStat(1000, 0o4755));
    }, 'parent-not-root-owned'],
    ['a sudo that is not setuid', (_p, f) => { f.set(SUDO, fileStat(0, 0o755)); }, 'parent-not-setuid'],
    ['a sudo not owned by root', (_p, f) => { f.set(SUDO, fileStat(1000, 0o4755)); }, 'parent-not-root-owned'],
    ['a sudo writable by group/other', (_p, f) => { f.set(SUDO, fileStat(0, 0o4757)); }, 'parent-writable-by-group-or-other'],
    ['a user-writable directory on the way up to /', (_p, f) => { f.set('/usr/bin', { ...DIR, mode: 0o777 }); }, 'ancestor-dir-writable-by-group-or-other'],
    ['a directory on the way up that is not root-owned', (_p, f) => { f.set('/usr', { ...DIR, uid: 1000 }); }, 'ancestor-dir-not-root-owned'],
    ['no ancestor being a registered call', (_p, _f, o) => { o.registerRoot = { pid: 999, startTime: 1 }; }, 'no-registered-ancestor'],
    ['a call-root pid reused since it registered (start time disagrees)', (_p, _f, o) => { o.registerRoot = { pid: 300, startTime: 999999 }; }, 'call-root-starttime-mismatch'],
    ['the helper pid recycled mid-check', (_p, _f, o) => { o.recycled = new Set([500]); }, 'starttime-changed-mid-check'],
    ['the sudo pid recycled mid-check', (_p, _f, o) => { o.recycled = new Set([400]); }, 'starttime-changed-mid-check'],
    ['the call-root pid recycled mid-check', (_p, _f, o) => { o.recycled = new Set([300]); }, 'starttime-changed-mid-check'],
  ])('refuses %s', async (_n, setup, reason) => {
    const procs = goodProcs(); const stats = baseFilesystem(); const opts: Opts = {};
    setup(procs, stats, opts);
    expect(await verify(procs, stats, opts)).toEqual({ ok: false, reason });
  });
});

// WHY: bash's foreground registerPid() is fire-and-forget async, so a command whose first statement is `sudo -A` can reach
// verification before the call registers; the check retries for a short window, but never accepts a wrong incarnation.
describe('a call that registers a moment late', () => {
  const late = (startTime: number, afterMs: number, retryMs: number) => {
    const deps = makeDeps(goodProcs(), baseFilesystem(), { skipRegister: true, retryMs, pollMs: 15 });
    if (afterMs >= 0) setTimeout(() => deps.runningCalls.register(300, startTime, { sessionId: 's1', toolCallId: 't1' }), afterMs);
    return verifyAskpassPeer(500, deps);
  };

  it('is accepted within the retry window, and refused once the window passes with nothing registered', async () => {
    expect(await late(30000, 60, 500)).toMatchObject({ ok: true, callRoot: 300 });
    expect(await late(0, -1, 80)).toEqual({ ok: false, reason: 'no-registered-ancestor' });
  });

  it('is refused when what registers is a different incarnation of the pid (wrong start time)', async () => {
    expect(await late(99999, 40, 200)).toEqual({ ok: false, reason: 'no-registered-ancestor' });
  });
});
