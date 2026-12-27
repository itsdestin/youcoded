// The helper process that starts git and gh for the app (src/main/proc-runner, card #377): it must give back what the in-process calls gave, in the same
// shapes, survive its own death, and keep program starts out of THIS process.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import cp, { execFile, execFileSync, spawn } from 'child_process';
import { promisify } from 'util';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileBufferViaRunner, execFileViaRunner, helperPidForTests, runProcess, useHelperScriptForTests } from '../src/main/proc-runner/proc-runner';

const node = process.execPath;
const js = (code: string): string[] => ['-e', code];
const realExecFile = promisify(execFile);
let outDir = '';
let script = '';

// WHY compiled once for the whole file: the helper is plain JavaScript run by a separate process, and the source here is TypeScript. The same compiler the build uses emits it.
beforeAll(() => {
  outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-proc-helper-'));
  const tsc = path.join(__dirname, '..', 'node_modules', 'typescript', 'bin', 'tsc');
  const src = path.join(__dirname, '..', 'src', 'main', 'proc-runner');
  execFileSync(node, [tsc, path.join(src, 'helper-entry.ts'), path.join(src, 'exec-core.ts'), '--outDir', outDir, '--module', 'commonjs', '--target', 'es2022', '--skipLibCheck', '--types', 'node', '--moduleResolution', 'bundler', '--ignoreConfig'], { cwd: path.join(__dirname, '..'), stdio: 'pipe' });
  script = path.join(outDir, 'helper-entry.js');
}, 120_000);
afterAll(() => { useHelperScriptForTests(null); fs.rmSync(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

describe('through the helper process', () => {
  beforeAll(() => { useHelperScriptForTests(script); });

  it('gives back output and exit code; a non-zero exit is an answer, not an error', async () => {
    const r = await runProcess({ file: node, args: js('process.stdout.write("out");process.stderr.write("err");process.exit(3)') });
    expect(r.code).toBe(3); expect(r.stdout.toString()).toBe('out'); expect(r.stderr.toString()).toBe('err'); expect(r.killed).toBeNull();
    expect(Buffer.isBuffer(r.stdout)).toBe(true);
  });

  it('runs with exactly the environment and folder it was given, and none of the app\'s own', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-proc-cwd-'));
    process.env.YC_APP_ONLY_VARIABLE = 'secret';
    try {
      const r = await runProcess({ file: node, args: js('process.stdout.write(JSON.stringify({a:process.env.GIVEN,b:process.env.YC_APP_ONLY_VARIABLE,c:process.cwd()}))'), cwd: dir, env: { GIVEN: 'yes', PATH: process.env.PATH } });
      expect(JSON.parse(r.stdout.toString())).toEqual({ a: 'yes', c: fs.realpathSync(dir) });
    } finally { delete process.env.YC_APP_ONLY_VARIABLE; fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('feeds stdin and returns binary output byte for byte', async () => {
    const all = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    const r = await runProcess({ file: node, args: js('process.stdin.pipe(process.stdout)'), input: all });
    expect(r.stdout.equals(all)).toBe(true);
  });

  it('stops a program that runs past its time, with the signal asked for', async () => {
    const r = await runProcess({ file: node, args: js('setTimeout(()=>{},60000)'), timeoutMs: 300, killSignal: 'SIGKILL' });
    expect(r.killed).toBe('timeout'); expect(r.signal).toBe('SIGKILL');
  });

  it('stops a program that goes quiet, and a program that keeps talking is not stopped', async () => {
    const quiet = await runProcess({ file: node, args: js('console.log("a");setTimeout(()=>{},60000)'), idleMs: 400, killSignal: 'SIGTERM', tailBytes: 1024 });
    expect(quiet.killed).toBe('idle'); expect(quiet.stdout.toString()).toContain('a');
    const chatty = await runProcess({ file: node, args: js('let n=0;const t=setInterval(()=>{console.log(n++);if(n>8){clearInterval(t)}},100)'), idleMs: 400, tailBytes: 1024 });
    expect(chatty.killed).toBeNull(); expect(chatty.code).toBe(0);
  });

  it('keeps only the end of a long output when asked', async () => {
    const r = await runProcess({ file: node, args: js('for(let i=0;i<2000;i++)process.stdout.write("0123456789\\n")'), tailBytes: 100 });
    expect(r.stdout.length).toBe(100); expect(r.killed).toBeNull();
  });

  it('stops a program whose output passes the limit', async () => {
    const r = await runProcess({ file: node, args: js('for(let i=0;i<2000;i++)process.stdout.write("x".repeat(1000))'), maxStdout: 10_000, killSignal: 'SIGKILL', destroyPipes: true });
    expect(r.killed).toBe('size');
  });

  it('drops error output past its limit without stopping the program', async () => {
    const r = await runProcess({ file: node, args: js('process.stderr.write("e".repeat(200000));process.stdout.write("done")'), maxStderr: 64 * 1024, stderrOverflow: 'drop' });
    expect(r.killed).toBeNull(); expect(r.stdout.toString()).toBe('done'); expect(r.stderr.length).toBeLessThanOrEqual(64 * 1024 + 65536);
  });

  it('is stopped by the owner\'s signal, and a call whose signal already fired never starts the program', async () => {
    const ac = new AbortController();
    const pending = runProcess({ file: node, args: js('setTimeout(()=>{},60000)'), killSignal: 'SIGKILL' }, ac.signal);
    setTimeout(() => ac.abort(), 200);
    expect((await pending).killed).toBe('abort');
    const marker = path.join(os.tmpdir(), `yc-proc-never-${process.pid}`);
    fs.rmSync(marker, { force: true });
    const done = new AbortController(); done.abort();
    const r = await runProcess({ file: node, args: js(`require("fs").writeFileSync(${JSON.stringify(marker)},"ran")`) }, done.signal);
    expect(r.killed).toBe('abort'); expect(fs.existsSync(marker)).toBe(false);
  });

  it('says a program could not be started, by Node\'s own error name', async () => {
    const r = await runProcess({ file: 'yc-no-such-program-anywhere', args: [] });
    expect(r.spawnError?.code).toBe('ENOENT');
  });

  it('a helper that dies mid-call ends that call as lost (never run again), and the next call gets a fresh helper', async () => {
    const first = await runProcess({ file: node, args: js('process.stdout.write("hi")') });
    expect(first.stdout.toString()).toBe('hi');
    const pid = helperPidForTests();
    expect(pid).toBeGreaterThan(0);
    const marker = path.join(os.tmpdir(), `yc-proc-lost-${process.pid}`); fs.rmSync(marker, { force: true });
    const inFlight = runProcess({ file: node, args: js(`require("fs").appendFileSync(${JSON.stringify(marker)},"x");setTimeout(()=>{},3000)`) });
    await vi_waitFor(() => fs.existsSync(marker));
    process.kill(pid as number, 'SIGKILL');
    const lost = await inFlight;
    expect(lost.lost).toBe(true);
    const again = await runProcess({ file: node, args: js('process.stdout.write("back")') });
    expect(again.stdout.toString()).toBe('back'); expect(helperPidForTests()).not.toBe(pid);
    expect(fs.readFileSync(marker, 'utf8')).toBe('x');   // it ran once and was not started again
    fs.rmSync(marker, { force: true });
  });

  it('keeps program starts out of this process: a burst of 40 calls starts about one program here (the helper), not 40', async () => {
    await runProcess({ file: node, args: js('0') });   // the helper is up
    const proto = cp.ChildProcess.prototype as unknown as { spawn: (...a: unknown[]) => unknown };
    const orig = proto.spawn; let starts = 0;
    proto.spawn = function (this: unknown, ...a: unknown[]) { starts++; return orig.apply(this, a); };
    try { await Promise.all(Array.from({ length: 40 }, () => runProcess({ file: node, args: js('0') }))); } finally { proto.spawn = orig; }
    expect(starts).toBe(0);
  });

  it('when the app goes away it takes no new work, lets what is running finish (never stops it), then ends', async () => {
    const marker = path.join(os.tmpdir(), `yc-proc-finish-${process.pid}`); fs.rmSync(marker, { force: true });
    const h = spawn(node, [script], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'advanced' });
    await new Promise<void>((r) => h.once('message', () => r()));
    const started = path.join(os.tmpdir(), `yc-proc-started-${process.pid}`); fs.rmSync(started, { force: true });
    h.send({ t: 'run', id: 1, spec: { file: node, args: js(`require("fs").writeFileSync(${JSON.stringify(started)},"up");setTimeout(()=>require("fs").writeFileSync(${JSON.stringify(marker)},"finished"),700)`), env: { PATH: process.env.PATH } } });
    await vi_waitFor(() => fs.existsSync(started));
    const exited = new Promise<void>((r) => h.once('exit', () => r()));
    h.disconnect();
    await exited;
    expect(fs.readFileSync(marker, 'utf8')).toBe('finished');   // the program was allowed to finish, and only then did the helper end
    fs.rmSync(marker, { force: true }); fs.rmSync(started, { force: true });
  });

  it('a helper with nothing running ends at once when the app goes away', async () => {
    const h = spawn(node, [script], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'advanced' });
    await new Promise<void>((r) => h.once('message', () => r()));
    const exited = new Promise<void>((r) => h.once('exit', () => r()));
    h.disconnect();
    await exited;
  });

  it('a stop that arrives while the helper is still starting up is not lost: the program never runs', async () => {
    useHelperScriptForTests(script);   // a cold start: no helper is up
    const marker = path.join(os.tmpdir(), `yc-proc-cold-${process.pid}`); fs.rmSync(marker, { force: true });
    const ac = new AbortController();
    const pending = runProcess({ file: node, args: js(`require("fs").writeFileSync(${JSON.stringify(marker)},"ran");setTimeout(()=>{},4000)`) }, ac.signal);
    ac.abort();   // while ensureHelper() is still waiting for the helper to say it is ready
    const r = await pending;
    expect(r.killed).toBe('abort'); expect(fs.existsSync(marker)).toBe(false);
    // and a stop that comes after the run was sent still reaches the program
    const ac2 = new AbortController();
    const running = runProcess({ file: node, args: js('setTimeout(()=>{},60000)'), killSignal: 'SIGKILL' }, ac2.signal);
    setTimeout(() => ac2.abort(), 100);
    expect((await running).killed).toBe('abort');
  });
});

describe('without a helper (none compiled, or it will not start)', () => {
  it('runs in this process with the same answers, and does not keep retrying a helper that cannot start', async () => {
    useHelperScriptForTests(path.join(os.tmpdir(), 'yc-no-such-helper.js'));
    const a = await runProcess({ file: node, args: js('process.stdout.write("local");process.exit(2)') });
    expect(a.code).toBe(2); expect(a.stdout.toString()).toBe('local');
    const b = await runProcess({ file: node, args: js('process.stdout.write("again")') });
    expect(b.stdout.toString()).toBe('again');
    useHelperScriptForTests(null);
  }, 30_000);
});

describe('execFileViaRunner gives the same results and errors as promisify(execFile)', () => {
  beforeAll(() => { useHelperScriptForTests(script); });
  const same = async (args: string[], opts: Parameters<typeof execFileViaRunner>[2] = {}): Promise<void> => {
    const grab = async (f: () => Promise<unknown>): Promise<Record<string, unknown>> => {
      try { const v = await f() as { stdout: string; stderr: string }; return { ok: true, stdout: v.stdout, stderr: v.stderr }; }
      catch (e) { const x = e as { code: unknown; killed: unknown; signal: unknown; stdout: unknown; stderr: unknown; message: string }; return { ok: false, code: x.code, killed: x.killed, signal: x.signal, stdout: x.stdout, stderr: x.stderr, message: x.message }; }
    };
    const real = await grab(() => realExecFile(node, args, { encoding: 'utf8', ...opts }));
    const mine = await grab(() => execFileViaRunner(node, args, opts));
    expect(mine).toEqual(real);
  };
  it('success', () => same(js('process.stdout.write("a");process.stderr.write("b")')));
  it('a non-zero exit', () => same(js('process.stdout.write("a");process.stderr.write("oops");process.exit(5)')));
  it('a program that outruns its time', () => same(js('setTimeout(()=>{},60000)'), { timeout: 300 }));
  it('too much output', async () => {
    const a = await execFileViaRunner(node, js('process.stdout.write("x".repeat(100000))'), { maxBuffer: 1_000_000 }); expect(a.stdout.length).toBe(100000);
    await expect(execFileViaRunner(node, js('process.stdout.write("x".repeat(5000000))'), { maxBuffer: 1000 })).rejects.toMatchObject({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
  });
  it('too much output is cut at the limit, as execFile cuts it', async () => {
    const big = js('process.stdout.write("x".repeat(5000))');
    const real = await realExecFile(node, big, { encoding: 'utf8', maxBuffer: 1000 }).catch((e: { stdout: string }) => e.stdout);
    const mine = await execFileViaRunner(node, big, { maxBuffer: 1000 }).catch((e: { stdout: string }) => e.stdout);
    expect(typeof mine).toBe('string'); expect((mine as string).length).toBe((real as string).length); expect((mine as string).length).toBe(1000);
  });
  it('a program that is not there', async () => {
    const real = await realExecFile('yc-no-such-program-anywhere', []).catch((e: { code: unknown }) => e.code);
    await expect(execFileViaRunner('yc-no-such-program-anywhere', [])).rejects.toMatchObject({ code: real });
  });
  it('bytes come back as bytes', async () => {
    const r = await execFileBufferViaRunner(node, js('process.stdout.write(Buffer.from([0,255,128,10]))'));
    expect([...r.stdout]).toEqual([0, 255, 128, 10]);
  });
});

// A real wait on the thing itself, not a pause (tests/test-waits.test.ts).
async function vi_waitFor(cond: () => boolean): Promise<void> {
  const { vi } = await import('vitest');
  await vi.waitFor(() => { if (!cond()) throw new Error('not yet'); }, { timeout: 10_000, interval: 25 });
}

// The real callers, end to end through a real helper process: the sync folder's git (GitTransport) and the Mesh's git (CarrierGit).
describe('the real git callers through the helper', () => {
  beforeAll(() => { useHelperScriptForTests(script); });
  it('GitTransport pushes, pulls and lists history, and CarrierGit answers, with no program started in this process', async () => {
    const { GitTransport } = await import('../src/main/sync-spaces/git-transport');
    const { CarrierGit } = await import('../src/main/mesh/files/git-run');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-proc-git-'));
    const bare = path.join(tmp, 'remote.git'); fs.mkdirSync(bare);
    execFileSync('git', ['init', '--bare', '--initial-branch=main', bare]);
    const root = path.join(tmp, 'space'); fs.mkdirSync(root);
    const space = { id: 'project:proc', kind: 'project' as const, root };
    const t = new GitTransport({ deviceName: 'Proc' });
    await runProcess({ file: node, args: js('0') });   // the helper is up before the count starts
    const proto = cp.ChildProcess.prototype as unknown as { spawn: (...a: unknown[]) => unknown };
    const orig = proto.spawn; let starts = 0;
    proto.spawn = function (this: unknown, ...a: unknown[]) { starts++; return orig.apply(this, a); };
    try {
      await t.init(space); await t.setRemote(space, bare);
      fs.writeFileSync(path.join(root, 'a.md'), 'hello\n');
      const pushed = await t.push(space, 'first');
      expect(pushed.pushed).toBe(true);
      expect((await t.history(space, 5)).length).toBeGreaterThan(0);
      await t.pull(space);
      const g = new CarrierGit({ gitDir: path.join(root, '.youcoded', 'sync.git'), cwd: root });
      expect((await g.out(['rev-parse', 'HEAD'])).length).toBe(40);
      await expect(g.run(['no-such-subcommand'])).rejects.toMatchObject({ name: 'CarrierGitError' });
      expect((await g.run(['no-such-subcommand'], { ok: true })).code).not.toBe(0);
      const cut = new AbortController(); cut.abort();
      expect((await g.run(['rev-parse', 'HEAD'], { ok: true, signal: cut.signal })).code).toBe(124);
    } finally { proto.spawn = orig; fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
    expect(starts).toBe(0);
  }, 120_000);
});

// The installed app (and the headless super-host, which runs windowless under Electron too) starts the helper with its own executable as plain Node.
// Proves that way of starting works with the real Electron binary: no window, no display, the same answers.
describe('started by the Electron executable running as plain Node', () => {
  const electronPath = ((): string | null => { try { const p = require('electron') as unknown; return typeof p === 'string' && fs.existsSync(p) ? p : null; } catch { return null; } })();
  it.skipIf(!electronPath)('runs a program and answers, with no window', async () => {
    const h = spawn(electronPath as string, [script], { env: { ELECTRON_RUN_AS_NODE: '1', PATH: process.env.PATH }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });   // plain JSON on the channel here: this test runs under system Node, whose structured-clone format differs from Electron's; the app always starts the helper with its OWN executable, so both ends match there
    try {
      await new Promise<void>((resolve, reject) => { h.once('message', () => resolve()); h.once('exit', () => reject(new Error('the helper ended before it said it was ready'))); });
      const answer = new Promise<{ outcome: { stdout: { data: number[] }; code: number } }>((resolve) => h.on('message', (m: { t: string; outcome?: { stdout: { data: number[] }; code: number } }) => { if (m.t === 'done' && m.outcome) resolve({ outcome: m.outcome }); }));
      h.send({ t: 'run', id: 7, spec: { file: node, args: js('process.stdout.write("from electron-as-node")'), env: { PATH: process.env.PATH } } });
      const { outcome } = await answer;
      expect(Buffer.from(outcome.stdout.data).toString()).toBe('from electron-as-node'); expect(outcome.code).toBe(0);
    } finally { h.kill('SIGKILL'); }
  }, 60_000);
});
