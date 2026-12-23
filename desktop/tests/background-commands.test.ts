// Background shell commands (the ShellRegistry): the one owner of every command that outlives its call — starting it,
// reading what it printed, stopping it, announcing it, and what a card can say after the app restarted. Process tests
// need /bin/bash and skip on Windows; the Windows kill path is unit-mocked in shell-registry-win-kill.test.ts.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  ShellRegistry, MAX_EXPLICIT_RUNNING, RING_LINES, WIRE_TAIL_LINES, READ_MAX_BYTES, LONG_RUN_NOTICE_MS,
  formatElapsed, formatFinishedNotice, formatLongRunningNotice, stateText, spawnDetached,
} from '../src/main/harness/shell-registry';
import { RunningCalls } from '../src/main/harness/askpass/running-calls';
import { spillRoot, spillDirFor, sweepOldSpillFiles } from '../src/main/harness/tools/spill-paths';
import { CWD_SENTINEL, ENV_SENTINEL, stripSentinelLines, normalizeNewlines } from '../src/main/harness/tools/shell-text';
import { NativeHome } from '../src/main/native-home';
import { ShellSidecar, readPersistedShells, type PersistedShellRun } from '../src/main/harness/shell-sidecar';

const posix = process.platform !== 'win32';
const BASH = { shellCmd: '/bin/bash', shellArgs: ['-c'] };
const startSpec = (command: string, cwd: string, toolUseId = 'tu-1') => ({ toolUseId, command, cwd, ...BASH, env: { ...process.env, NO_COLOR: '1' } });
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const adoptSpec = (over: Record<string, unknown>) => ({ toolUseId: 'tu-h', command: 'x', startedAt: Date.now(), seedLog: null, recent: '', logPath: null, logStream: null, captureEnv: false, ...over }) as any;

describe('what the notices and views say', () => {
  it('formats elapsed time, run state and the finished notice with the facts a reader needs', () => {
    // Loose on purpose: the exact phrasing is not the contract, the numbers and who-stopped-it are.
    expect(formatElapsed(12_000)).toMatch(/^12\D*$/);
    expect(formatElapsed(182_000)).toMatch(/^3\D+0?2/);
    expect(formatElapsed(2_400_000)).toMatch(/^40\D*$/);
    expect(formatElapsed(3_900_000)).toMatch(/^1\D+5/);
    const base: any = { startedAt: 1_000, endedAt: 183_000 };
    const states = [
      stateText({ ...base, status: 'running', endedAt: undefined }, 183_000),
      stateText({ ...base, status: 'exited', exitCode: 0 }),
      stateText({ ...base, status: 'exited', exitCode: 4 }),
      stateText({ ...base, status: 'stopped', stopReason: 'user' }),
      stateText({ ...base, status: 'stopped', stopReason: 'assistant' }),
    ];
    expect(new Set(states).size).toBe(5);                     // every state, exit code and stopper reads differently
    expect(states[0]).toMatch(/running/i);                    // text sent to the model: the key word of each state
    expect(states[1]).toMatch(/exit/i);
    expect(states[3]).toMatch(/stopped/i);
    expect(states[2]).toContain('4');
    expect(states.every((s) => s.includes(formatElapsed(182_000)))).toBe(true);
    const run: any = { shellId: 'sh-9c10', command: './gradlew assembleDebug', status: 'exited', exitCode: 0, startedAt: 0, endedAt: 702_000, logPath: '/tmp/x/bash-1.txt' };
    const done = formatFinishedNotice(run, 'BUILD SUCCESSFUL');
    for (const part of ['sh-9c10', './gradlew assembleDebug', 'BUILD SUCCESSFUL', '/tmp/x/bash-1.txt', formatElapsed(702_000)]) expect(done).toContain(part);
    const stopped = formatFinishedNotice({ ...run, status: 'stopped', stopReason: 'user', endedAt: 192_000 }, '');
    expect(stopped).not.toBe(done);
    expect(stopped).toMatch(/stopped/i);
    expect(done).not.toMatch(/stopped/i);
    // an empty tail still keeps the notice's shape (header, command, tail line, log path): something stands in for the output
    const empty = formatFinishedNotice(run, '').split('\n');
    expect(empty).toHaveLength(done.split('\n').length);
    expect(empty[empty.length - 2].trim()).not.toBe('');
    expect(stopped).toContain(formatElapsed(192_000));
    const long = formatLongRunningNotice({ shellId: 'sh-9c10', command: './gradlew assembleDebug' }, 5 * 60_000);
    for (const part of ['sh-9c10', './gradlew assembleDebug', 'BashOutput', 'KillShell', formatElapsed(300_000)]) expect(long).toContain(part);
    expect(long).toMatch(/do not poll/);                      // text sent to the model: the anti-poll instruction
    expect(LONG_RUN_NOTICE_MS).toEqual([5 * 60_000, 15 * 60_000]);
  });

  it('strips only the probe lines, and turns a redrawing progress bar into lines while leaving CRLF alone', () => {
    expect(stripSentinelLines(`a\n${CWD_SENTINEL}/x\nb\n${ENV_SENTINEL}/tmp/e\n`)).toBe('a\nb\n');
    expect(stripSentinelLines('plain')).toBe('plain');
    // WHY: a \r-redrawn progress bar is ONE endless line otherwise; the ring never trims it.
    expect(normalizeNewlines('10%\r50%\r100%\n')).toBe('10%\n50%\n100%\n');
    expect(normalizeNewlines('a\r\nb\r\n')).toBe('a\nb\n');
  });
});

describe.skipIf(!posix)('running commands', () => {
  let dir: string;
  let reg: ShellRegistry;
  const mk = (opts: ConstructorParameters<typeof ShellRegistry>[1] = {}) => (reg = new ShellRegistry(`t-${path.basename(dir)}`, opts));
  const startOk = (r: ShellRegistry, spec: ReturnType<typeof startSpec> & { description?: string }) => {
    const res = r.start(spec);
    if (!res.ok) throw new Error('start failed');
    return res;
  };
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-reg-')); mk(); });
  afterEach(async () => { await reg.killAll('app-quit', { graceMs: 0 }); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); });

  it('a command gets an sh- id and a log from its first byte, ends with its real code and signal, and says so once', async () => {
    const exits: any[] = [];
    reg.on('exit', (r) => exits.push(r));
    const r = startOk(reg, { ...startSpec('echo hello; exit 3', dir), description: 'say hi' });
    expect(r.run.shellId).toMatch(/^sh-[0-9a-f]{4}$/);
    expect(r.run.explicit).toBe(true);
    expect(r.runningExplicit).toBe(1);
    await r.run.exited;
    expect(r.run).toMatchObject({ status: 'exited', exitCode: 3 });
    expect(r.run.endedAt).toBeGreaterThanOrEqual(r.run.startedAt);
    await reg.read(r.run.shellId);                            // flushes the log
    expect(fs.readFileSync(r.run.logPath, 'utf8')).toBe('hello\n');
    expect(exits).toHaveLength(1);
    expect(reg.list().map((x) => x.shellId)).toEqual([r.run.shellId]);
    // the view a card renders
    const v = reg.toView(r.run);
    expect(Object.keys(v).sort()).toEqual(['admin', 'command', 'description', 'detached', 'endedAt', 'exitCode', 'logPath', 'shellId', 'signal', 'startedAt', 'status', 'stopReason', 'tail', 'toolUseId']);
    expect(v).toMatchObject({ command: 'echo hello; exit 3', description: 'say hi', detached: false });
    // killed by a signal nobody sent: the signal is reported, not "exit ?"
    const k = startOk(reg, startSpec('kill -9 $$', dir, 'tu-k'));
    await k.run.exited;
    expect(reg.toView(k.run)).toMatchObject({ status: 'exited', signal: 'SIGKILL' });
    expect(reg.toView(k.run).exitCode).toBeUndefined();
  });

  it('a failure to register returns a specific error without publishing a run, and a log-stream error keeps the tail', async () => {
    // A file occupying this session's log-directory slot makes mkdir fail without touching anything real.
    const slot = spillDirFor((reg as any).sessionId);
    fs.mkdirSync(path.dirname(slot), { recursive: true });
    fs.writeFileSync(slot, 'block directory');
    try {
      expect(reg.start(startSpec('sleep 30', dir))).toMatchObject({ ok: false, reason: 'spawn-failed', detail: expect.stringMatching(/EEXIST|file already exists/) });
      expect(reg.list()).toEqual([]);
    } finally { fs.rmSync(slot, { force: true }); }
    const exits: any[] = [];
    reg.on('exit', (r) => exits.push(r));
    const result = startOk(reg, startSpec('echo retained', dir));
    result.run.logStream.emit('error', new Error('log stream unavailable'));
    await result.run.exited;
    expect(reg.tailText(result.run, 10)).toContain('retained');
    expect(exits).toHaveLength(1);
  });

  it('reading returns only what arrived since the last read, never twice even for simultaneous reads, and is bounded for a huge log', async () => {
    const r = startOk(reg, startSpec('echo one; sleep 0.5; echo two', dir));
    await vi.waitFor(() => expect(reg.tailText(r.run, 5)).toContain('one'));
    expect((await reg.read(r.run.shellId))!.text).toBe('one\n');
    await r.run.exited;
    expect((await reg.read(r.run.shellId))!.text).toBe('two\n');
    expect((await reg.read(r.run.shellId))!.text).toBe('');
    // WHY: a parallel tool batch can issue two BashOutput calls for one shell; unserialized, both read from the same cursor.
    const p = startOk(reg, startSpec('echo alpha; echo beta', dir, 'tu-p'));
    await p.run.exited;
    const [a, b] = await Promise.all([reg.read(p.run.shellId), reg.read(p.run.shellId)]);
    expect([a!.text, b!.text].sort()).toEqual(['', 'alpha\nbeta\n']);
    // 7 MB of output must not become a 7 MB string in the main process.
    const big = startOk(reg, startSpec(`for i in $(seq 1 200000); do echo "line-$i-padding-padding-padding"; done`, dir, 'tu-big'));
    await big.run.exited;
    const read = await reg.read(big.run.shellId);
    expect(read!.text.length).toBeLessThanOrEqual(READ_MAX_BYTES);
    expect(read!.truncated).toBe(true);
    expect(read!.text.endsWith('line-200000-padding-padding-padding\n')).toBe(true);
    expect((await reg.read(big.run.shellId))!.text).toBe('');   // the cursor moved to the END, so no replay of the tail
  }, 60_000);

  it('at most five run at once (naming them), a hand-off still joins, and Stop reaches the whole process tree', async () => {
    const ids: string[] = [];
    for (let i = 0; i < MAX_EXPLICIT_RUNNING; i++) ids.push(startOk(reg, startSpec('sleep 5', dir, `tu-${i}`)).run.shellId);
    expect(reg.start(startSpec('sleep 5', dir))).toEqual({ ok: false, reason: 'cap', running: ids });
    const child = spawnDetached('/bin/bash', ['-c', 'sleep 5'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
    const adopted = reg.adopt(adoptSpec({ command: 'sleep 5', cwd: dir, child }));
    expect(adopted).toMatchObject({ detached: true, explicit: false });
    expect(reg.runningExplicitIds()).toEqual(ids);
    expect(reg.list()).toHaveLength(MAX_EXPLICIT_RUNNING + 1);
    await reg.killAll('conversation-closed');
    expect(adopted.stopReason).toBe('conversation-closed');
    expect(reg.list().every((x) => x.status === 'stopped' && x.stopReason === 'conversation-closed')).toBe(true);
  });

  it('Stop reaches the grandchild, records who stopped it, and a second or unknown stop reports instead of pretending', async () => {
    const r = startOk(reg, startSpec('sleep 30 & echo "PID=$!"; wait', dir));
    await vi.waitFor(() => expect(reg.tailText(r.run, 5)).toMatch(/PID=\d+/));
    const pid = Number(/PID=(\d+)/.exec(reg.tailText(r.run, 5))![1]);
    expect(alive(pid)).toBe(true);
    expect((await reg.kill(r.run.shellId, 'assistant')).ok).toBe(true);
    expect(r.run).toMatchObject({ status: 'stopped', stopReason: 'assistant' });
    await vi.waitFor(() => expect(alive(pid)).toBe(false));
    expect((await reg.kill(r.run.shellId, 'user')).ok).toBe(false);
    expect((await reg.kill('sh-nope', 'user')).ok).toBe(false);
  });

  it('the ring keeps 200 lines, the card view carries 40, and change events are debounced', async () => {
    const views: any[] = [];
    reg.on('change', (v) => views.push(v));
    const r = startOk(reg, startSpec('seq 1 300', dir));
    await r.run.exited;
    await vi.waitFor(() => expect(r.run.tail).toHaveLength(RING_LINES));
    expect(r.run.tail[0]).toBe('101');
    const last = views[views.length - 1];
    expect(last).toMatchObject({ status: 'exited', toolUseId: 'tu-1', logPath: r.run.logPath });
    expect(last.tail.split('\n')).toHaveLength(WIRE_TAIL_LINES);
    expect(last.tail.endsWith('300')).toBe(true);
    expect(views.length).toBeLessThan(20);                    // 300 lines in well under a second: far fewer than 300 events
  });

  it('cleans what it shows: probe lines hidden but kept in the raw log (env file removed), seeded head stripped of colour, progress bars become lines', async () => {
    const envFile = path.join(dir, 'env-dump');
    fs.writeFileSync(envFile, 'FOO=1\0');
    const probe = spawnDetached('/bin/bash', ['-c', `echo out; printf '\\n${CWD_SENTINEL}%s\\n' "$PWD"; printf '\\n${ENV_SENTINEL}%s\\n' "${envFile}"`], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
    const run = reg.adopt(adoptSpec({ command: 'echo out', cwd: dir, child: probe, seedLog: 'head\n', recent: 'head\n', captureEnv: true }));
    await run.exited;
    const read = await reg.read(run.shellId);
    expect(read!.text).not.toContain(CWD_SENTINEL);
    expect(read!.text).not.toContain(ENV_SENTINEL);
    expect(read!.text).toContain('head\nout');
    expect(reg.tailText(run, 50)).not.toContain(ENV_SENTINEL);
    expect(fs.readFileSync(run.logPath, 'utf8')).toContain(CWD_SENTINEL);
    expect(fs.existsSync(envFile)).toBe(false);
    // WHY: bash.ts keeps headBuf RAW, so the registry must strip it too or BashOutput hands the model colour codes.
    const child = spawnDetached('/bin/bash', ['-c', 'echo tail-part'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
    const seeded = reg.adopt(adoptSpec({ toolUseId: 'tu-a', cwd: dir, child, seedLog: '\x1b[1mBOLD\x1b[0m head\n' }));
    await seeded.exited;
    expect((await reg.read(seeded.shellId))!.text).toBe('BOLD head\ntail-part\n');
    expect(fs.readFileSync(seeded.logPath, 'utf8')).not.toContain('\x1b');
    // WHY twenty runs: the loss of the last instant's output is a race between the child's `exit` and its last stdout chunk.
    for (let i = 0; i < 20; i++) {
      const r = startOk(reg, startSpec(`printf 'p 1\\rp 2\\rp 3\\n'`, dir, `tu-drain-${i}`));
      await r.run.exited;
      expect(r.run.tail).toEqual(['p 1', 'p 2', 'p 3']);
      expect(r.run.partial).toBe('');
    }
  });

  it('output split between two chunks stays whole: a multi-byte character, a colour code, a line break, and a replayed head ending in a return', async () => {
    // WHY: the euro sign is 3 bytes (e2 82 ac); the shell emits one byte, pauses so it arrives as its own chunk, then the
    // rest. Per-chunk decoding gave replacement marks.
    const euro = startOk(reg, startSpec("printf '\\xe2'; sleep 0.3; printf '\\x82\\xac\\n'", dir, 'tu-euro'));
    await euro.run.exited;
    await reg.read(euro.run.shellId);   // flushes the log
    expect(fs.readFileSync(euro.run.logPath, 'utf8')).toBe('\u20ac\n');
    expect(reg.tailText(euro.run, 5)).toBe('\u20ac');
    // WHY: a colour code (ESC[3 then 1m) and a CRLF (\r then \n) arrive as separate chunks. Per-chunk cleaning left "[3"/"1m"
    // junk and doubled the line break.
    const split = startOk(reg, startSpec("printf 'a\\033[3'; sleep 0.3; printf '1mred\\033[0m\\r'; sleep 0.3; printf '\\nb\\n'", dir, 'tu-split'));
    await split.run.exited;
    await reg.read(split.run.shellId);
    expect(fs.readFileSync(split.run.logPath, 'utf8')).toBe('ared\nb\n');
    expect(reg.tailText(split.run, 5)).toBe('ared\nb');
    // WHY: seedLog already covered `recent`; its held-back \r must not reach the live log as a stray blank line at the seam.
    const child = spawnDetached('/bin/bash', ['-c', 'echo live'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
    const replayed = reg.adopt(adoptSpec({ toolUseId: 'tu-cr', cwd: dir, child, seedLog: 'head\r', recent: 'head\r' }));
    await replayed.exited;
    // The log stream finishes writing after the process exits; under load that comes later, so wait on the file.
    await vi.waitFor(() => expect(fs.readFileSync(replayed.logPath, 'utf8')).toBe('head\nlive\n'));
  });

  it('a chunk delivered AFTER the exit event still lands in the tail, and a grandchild holding stdout cannot hold the run open', async () => {
    // WHY a staged child: the real race needs a slow runner. Node's documented order is exit → last data → close.
    const child: any = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    child.exitCode = null; child.signalCode = null; child.pid = 999_999_999; child.kill = () => true;
    let atExit: string[] | null = null;                       // what the finished notice quotes: the tail AT the exit event
    reg.on('exit', (r) => { if (r.toolUseId === 'tu-staged') atExit = [...r.tail]; });
    const run = reg.adopt(adoptSpec({ toolUseId: 'tu-staged', cwd: dir, child }));
    child.stdout.emit('data', 'p 1\n');
    child.exitCode = 0; child.emit('exit', 0, null);
    child.stdout.emit('data', 'p 2\n');
    child.emit('close', 0, null);
    await run.exited;
    expect(atExit).toEqual(['p 1', 'p 2']);
    expect(run.exitCode).toBe(0);
    // WHY no clock assertion: the run settled while the grandchild holding the pipe is STILL alive — only the grace timer can do that.
    const r = startOk(reg, startSpec('sleep 30 & echo $!; echo done', dir, 'tu-grace'));
    await r.run.exited;
    const pid = Number(r.run.tail[0]);
    try {
      expect(r.run.tail).toEqual([String(pid), 'done']);
      expect(alive(pid)).toBe(true);
    } finally { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
  });

  it('old output files are swept past the retention time and fresh ones kept, in any session folder', async () => {
    // WHY an isolated tmpdir: the sweep walks EVERY session folder under the spill root, and the real one is shared by
    // every run on the machine (measured 2026-12-13: ~3,500 folders / ~9,800 files, stat'd one by one). At load ~45 that
    // walk alone passed the 30 s budget. Pointing os.tmpdir() at a private dir keeps the test about "old goes, fresh stays".
    const priv = fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-root-'));
    // os.tmpdir() reads these on every call (POSIX: TMPDIR; Windows: TEMP/TMP), so stubbing the env redirects spillRoot().
    for (const k of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(k, priv);
    try {
      const sess = path.join(spillRoot(), `sweep-test-${process.pid}`);
      fs.mkdirSync(sess, { recursive: true });
      const old = path.join(sess, 'bash-old.txt'), fresh = path.join(sess, 'bash-fresh.txt');
      fs.writeFileSync(old, 'x'); fs.writeFileSync(fresh, 'x');
      const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
      fs.utimesSync(old, eightDaysAgo, eightDaysAgo);
      await sweepOldSpillFiles();
      expect(fs.existsSync(old)).toBe(false);
      expect(fs.existsSync(fresh)).toBe(true);
    } finally {
      // WHY finally: a failed assertion must not leave TMPDIR pointing at a dir about to be deleted for later tests.
      vi.unstubAllEnvs();
      fs.rmSync(priv, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
    }
  });
});

// `runningCalls` is real, but `recordSudoPath` is never called, so no real `sudo` is ever invoked.
describe.skipIf(!posix)('admin-password wiring', () => {
  let dir: string;
  let rc: RunningCalls;
  let reg: ShellRegistry;
  const admin = (r: { run: any }) => reg.toView(r.run).admin;
  const start = (command: string, id = 'tu-1') => { const res = reg.start(startSpec(command, dir, id)); if (!res.ok) throw new Error('start failed'); return res; };
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-reg-admin-')); rc = new RunningCalls(); reg = new ShellRegistry(`t-${path.basename(dir)}`, { runningCalls: rc }); });
  afterEach(async () => { await reg.killAll('app-quit', { graceMs: 0 }); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); });

  it('registers the root pid while running and removes it, and calls wipeUpfront, when the run exits', async () => {
    const wipeUpfront = vi.fn();
    reg = new ShellRegistry(`t-${path.basename(dir)}`, { runningCalls: rc, wipeUpfront });
    const r = start('sleep 5');
    const pid = r.run.child.pid!;
    await vi.waitFor(() => expect(rc.lookup(pid)?.toolCallId).toBe('tu-1'));
    await reg.kill(r.run.shellId, 'user', { graceMs: 0 });
    await vi.waitFor(() => expect(rc.lookup(pid)).toBeUndefined());
    expect(wipeUpfront).toHaveBeenCalledWith('tu-1');
  });

  // WHY: admin must come ONLY from acceptance (markAdmin), never a bare delivery — a wrong password is still "granted" in RunningCalls.
  it('a run is admin only when the password was ACCEPTED: before it registered, or while it runs; and the flag ends with the run', async () => {
    reg.markAdmin('tu-1');                                    // acceptance arrives BEFORE the run is registered
    const early = start('echo done');
    expect(admin(early)).toBe(true);
    await early.run.exited;
    expect(admin(early)).toBe(false);                         // cleared on exit
    const again = start('sleep 5', 'tu-1');                   // and a SECOND run for the same id does not inherit it
    expect(admin(again)).toBe(false);
    reg.markAdmin('no-such-tool-use-id');                     // unknown id: a no-op
    expect(admin(again)).toBe(false);
    const changes: any[] = [];
    reg.on('change', (v) => changes.push(v));
    reg.markAdmin('tu-1');
    expect(admin(again)).toBe(true);
    expect(changes.some((v) => v.admin === true)).toBe(true);
    await reg.kill(again.run.shellId, 'user', { graceMs: 0 });

    rc.markGranted('tu-2');                                   // delivered — but never accepted (could still be wrong)
    expect(admin(start('sleep 5', 'tu-2'))).toBe(false);
    // a plain foreground admin command never registers a run, so clearAccepted() is the ONLY thing that removes its entry
    reg.markAdmin('tu-3'); reg.clearAccepted('tu-3');
    expect(admin(start('sleep 5', 'tu-3'))).toBe(false);
    expect(() => reg.clearAccepted('never-marked')).not.toThrow();
  });
});

// A run still going at the 5- and 15-minute marks is announced once per mark (the anti-poll rule); marks are a test seam here.
describe.skipIf(!posix)('still-running marks', () => {
  // WHY a tolerance: libuv rounds timers to its own tick, so a 60 ms mark can report 59; the pin is that marks measure from the run's OWN start.
  const JITTER_MS = 5;
  let dir: string;
  let reg: ShellRegistry;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-reg-long-')); reg = new ShellRegistry(`t-${path.basename(dir)}`, { longRunNoticeMs: [60, 140] }); });
  afterEach(async () => { await reg.killAll('app-quit', { graceMs: 0 }); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); });

  it('a run still going at each mark says so once per mark from its own start; an adopted one counts its foreground time', async () => {
    const marks: Array<{ shellId: string; ms: number }> = [];
    reg.on('long-running', (run, ms) => marks.push({ shellId: run.shellId, ms }));
    const res = reg.start(startSpec('sleep 5', dir));
    if (!res.ok) throw new Error('start failed');
    await vi.waitFor(() => expect(marks).toHaveLength(2));
    expect(marks.map((m) => m.shellId)).toEqual([res.run.shellId, res.run.shellId]);
    expect(marks[0].ms).toBeGreaterThanOrEqual(60 - JITTER_MS);
    expect(marks[1].ms).toBeGreaterThanOrEqual(140 - JITTER_MS);
    expect(res.run.status).toBe('running');
    // Started 100 ms ago as far as the run is concerned: the 60 ms mark is already past, the 140 ms mark is 40 ms away.
    marks.length = 0;
    const child = spawnDetached('/bin/bash', ['-c', 'sleep 5'], { cwd: dir, env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] });
    const adopted = reg.adopt(adoptSpec({ toolUseId: 'tu-adopt', cwd: dir, child, startedAt: Date.now() - 100 }));
    await vi.waitFor(() => expect(marks.filter((m) => m.shellId === adopted.shellId)).toHaveLength(2));
    const mine = marks.filter((m) => m.shellId === adopted.shellId);
    expect(mine[0].ms).toBeGreaterThanOrEqual(100 - JITTER_MS);
    expect(mine[1].ms).toBeGreaterThanOrEqual(140 - JITTER_MS);
  });

  it('a run that finishes before a mark says nothing, and its pending marks are cleared on exit', async () => {
    const marks: number[] = [];
    reg.on('long-running', (_run, ms) => marks.push(ms));
    const res = reg.start(startSpec('echo hi', dir));
    if (!res.ok) throw new Error('start failed');
    expect(res.run.longRunTimers).toHaveLength(2);
    await res.run.exited;
    expect(res.run.longRunTimers).toHaveLength(0);            // the structural guard: nothing can fire for a run no longer running
    const atExit = marks.length;                              // WHY measured: under load even `echo` can outlive the 60 ms mark
    // settle (negative assertion): no mark may fire after exit.
    await new Promise((r) => setTimeout(r, 200));
    expect(marks).toHaveLength(atExit);
  });
});

// What a card can say after the app restarted.
describe.skipIf(!posix)('restart recovery', () => {
  let dir: string; let home: NativeHome; const CWD = '/work/proj'; const SID = 'sess-1';
  const regs: ShellRegistry[] = []; const sidecars: ShellSidecar[] = [];
  const mk = (id = SID) => {
    const sidecar = new ShellSidecar(home, CWD, id, 20);
    const r = new ShellRegistry(`t-${path.basename(dir)}-${id}`, { sidecar });
    regs.push(r); sidecars.push(sidecar);
    return { r, sidecar };
  };
  const startOk = (r: ShellRegistry, command: string, id: string) => { const res = r.start(startSpec(command, dir, id)); if (!res.ok) throw new Error('start failed'); return res; };
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-persist-')); home = new NativeHome(dir); });
  afterEach(async () => {
    for (const r of regs.splice(0)) await r.killAll('app-quit', { graceMs: 0 });
    for (const s of sidecars.splice(0)) await s.flush();   // a late save would race the folder's removal
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  });

  it('the real outcome is written to disk, and after a restart a finished command keeps its exit code and who stopped it', async () => {
    const { r, sidecar } = mk();
    const a = startOk(r, 'echo done; exit 7', 'tu-a'); const b = startOk(r, 'sleep 30', 'tu-b');
    await a.run.exited; await r.kill(b.run.shellId, 'assistant'); await sidecar.flush();
    const saved = await readPersistedShells(home, CWD, SID);
    expect(saved.find((s) => s.toolUseId === 'tu-a')).toMatchObject({ shellId: a.run.shellId, command: 'echo done; exit 7', status: 'exited', exitCode: 7 });
    expect(saved.find((s) => s.toolUseId === 'tu-a')!.tail).toContain('done');
    const { r: after } = mk();                                // a fresh registry = the app restarted
    const views = await after.restoreFrom(saved);
    const byTool = (id: string) => views.find((v) => v.toolUseId === id)!;
    expect(byTool('tu-a')).toMatchObject({ status: 'exited', exitCode: 7, restored: true });
    expect(byTool('tu-b')).toMatchObject({ status: 'stopped', stopReason: 'assistant', restored: true });
  });

  it('a command still running after a crash is reported running and Stop works', async () => {
    if (process.platform !== 'linux') return;                 // the identity check is Linux-only; other systems say "may still be running"
    const { r, sidecar } = mk();
    const res = startOk(r, 'sleep 60', 'tu-live');
    await vi.waitFor(async () => expect((await readPersistedShells(home, CWD, SID))[0]?.procStart).toBeTruthy());
    await sidecar.flush();
    const pid = res.run.child.pid!;
    // Simulate a crash: the old app is gone (its record claims "running" from another instance), the process lives on.
    const saved = (await readPersistedShells(home, CWD, SID)).map((p) => ({ ...p, ownerInstance: 'dead-instance' }));
    (r as any).runs.delete(res.run.shellId);                  // forget it without killing it
    const { r: after } = mk();
    const views = await after.restoreFrom(saved);
    expect(views[0]).toMatchObject({ status: 'running', restored: true });
    expect(alive(pid)).toBe(true);
    expect((await after.kill(res.run.shellId, 'user')).ok).toBe(true);
    expect(alive(pid)).toBe(false);
    expect(after.restoredViews()[0]).toMatchObject({ status: 'stopped', stopReason: 'user' });
  });

  it('a command that is gone is "ended, exit code unknown", never "stopped when the app quit"', async () => {
    const { r } = mk();
    const rec: PersistedShellRun = {
      shellId: 'sh-dead', toolUseId: 'tu-d', command: 'make', cwd: dir, status: 'running', detached: false,
      startedAt: 1, logPath: '/nope', tail: 'partial output', pid: 2 ** 22 + 12345, procStart: '1', ownerInstance: 'dead-instance',
    };
    const [v] = await r.restoreFrom([rec]);
    expect(v).toMatchObject({ status: 'exited', exitUnknown: true, restored: true, tail: 'partial output' });
    expect(v.exitCode).toBeUndefined();
    expect(v.stopReason).toBeUndefined();
  });
});
