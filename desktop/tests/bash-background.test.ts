// G-1 background Bash — the Bash tool's half: foreground family kill (Task 2),
// run_in_background (Task 3), hand-off at the time limit (Task 4).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BashTool } from '../src/main/harness/tools/bash';
import { ShellRegistry, MAX_EXPLICIT_RUNNING } from '../src/main/harness/shell-registry';
import type { ToolContext } from '../src/main/harness/tools/types';

// Per-process: shell logs go to a fixed path outside the sandbox and shellId restarts at 1, so concurrent
// runs could collide.
const TEST_SESSION_ID = `bg-test-${process.pid}`;


const posix = process.platform !== 'win32';
function alive(pid: number): boolean { try { process.kill(pid, 0); return true; } catch { return false; } }
function waitFor(cond: () => boolean, ms = 5_000): Promise<void> {
  const start = Date.now();
  return new Promise((res, rej) => {
    const tick = () => { if (cond()) return res(); if (Date.now() - start > ms) return rej(new Error('waitFor timed out')); setTimeout(tick, 25); };
    tick();
  });
}

let dir: string;
let reg: ShellRegistry;
function ctx(over: Partial<ToolContext> = {}): ToolContext {
  return { sessionId: TEST_SESSION_ID, cwd: dir, signal: new AbortController().signal, readRegistry: new Map(), todos: [], toolCallId: 'toolu_bg', shells: reg, ...over } as ToolContext;
}
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bash-bg-')); reg = new ShellRegistry(TEST_SESSION_ID); });
afterEach(async () => { await reg.killAll('app-quit', { graceMs: 0 }); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); });

describe.skipIf(!posix)('foreground interrupt kills the grandchild and still resolves immediately', () => {
  it('sleep 30 & wait — abort resolves at once, the grandchild is gone within the grace period', async () => {
    const ac = new AbortController();
    const pidFile = path.join(dir, 'pid');
    const promise = BashTool.execute({ command: `sleep 30 & echo $! > "${pidFile}"; wait` }, ctx({ signal: ac.signal, shells: undefined }));
    await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() !== '');
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    expect(alive(pid)).toBe(true);
    const t0 = Date.now();
    ac.abort();
    const r = await promise;
    expect(Date.now() - t0).toBeLessThan(1_000);   // resolves NOW, never waits for 'close'
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/Canceled: the user interrupted this operation/);
    await waitFor(() => !alive(pid), 4_000);
    expect(alive(pid)).toBe(false);
  }, 15_000);
});

describe.skipIf(!posix)('run_in_background', () => {
  it('returns at once with the started-in-background text and a running registry entry; the tool result is not an error', async () => {
    const t0 = Date.now();
    const r = await BashTool.execute({ command: 'sleep 3', run_in_background: true }, ctx());
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/^Started in the background \(shell id sh-[0-9a-f]{4}\)\. You'll be told when it finishes\. BashOutput reads new output \(or lists runs\); KillShell stops it\. Running now: 1 of 5\.$/);
    const run = reg.list()[0];
    expect(run.status).toBe('running');
    expect(run.toolUseId).toBe('toolu_bg');
    expect(run.explicit).toBe(true);
  });

  it('a background start never changes the working directory or the env', async () => {
    let tracked: string | undefined;
    let env: unknown;
    fs.mkdirSync(path.join(dir, 'sub'));
    await BashTool.execute({ command: 'cd sub; export FOO=1', run_in_background: true }, ctx({ setShellCwd: (n) => { tracked = n; }, setShellEnv: (e) => { env = e; } }));
    await reg.list()[0].exited;
    expect(tracked).toBeUndefined();
    expect(env).toBeUndefined();
  });

  it('stdin is closed: a command that waits for input fails fast instead of hanging', async () => {
    await BashTool.execute({ command: 'read line; echo "got=$line"; exit 7', run_in_background: true }, ctx());
    const run = reg.list()[0];
    await Promise.race([run.exited, new Promise((_, rej) => setTimeout(() => rej(new Error('hung on stdin')), 3_000))]);
    expect(run.exitCode).toBe(7);
  });

  it('persistent_env + run_in_background is refused in one sentence', async () => {
    const r = await BashTool.execute({ command: 'echo x', run_in_background: true, persistent_env: true }, ctx());
    expect(r.isError).toBe(true);
    expect(r.text).toBe('Bash rejected: persistent_env cannot be combined with run_in_background — a background command never reports its environment back. Drop one of the two.');
    expect(reg.list()).toHaveLength(0);
  });

  it('with no registry in the context, run_in_background is refused (never silently foregrounded)', async () => {
    const r = await BashTool.execute({ command: 'echo x', run_in_background: true }, ctx({ shells: undefined }));
    expect(r.isError).toBe(true);
    expect(r.text).toBe('Bash rejected: background execution is not available in this session.');
  });

  it('the 6th explicit start is refused naming the running ids', async () => {
    for (let i = 0; i < MAX_EXPLICIT_RUNNING; i++) await BashTool.execute({ command: 'sleep 5', run_in_background: true }, ctx());
    const ids = reg.runningExplicitIds();
    const r = await BashTool.execute({ command: 'sleep 5', run_in_background: true }, ctx());
    expect(r.isError).toBe(true);
    expect(r.text).toBe(`5 background commands are already running (${ids.join(', ')}). Stop one with KillShell before starting another.`);
  });
});

describe.skipIf(!posix)('hand-off registration failure', () => {
  it('settles with the registration error after output without claiming a background run', async () => {
    const error = Object.assign(new Error('mkdir denied'), { code: 'EACCES' });
    const adopt = vi.spyOn(reg, 'adopt').mockImplementation(() => { throw error; });
    const r = await BashTool.execute({ command: 'echo early; node -e "setTimeout(()=>{}, 4000)"', timeout: 200 }, ctx());
    expect(adopt).toHaveBeenCalledOnce();
    expect(r.isError).toBe(true);
    expect(r.text).toContain('mkdir denied');
    expect(r.text).toContain('early');
    expect(r.text).not.toContain('handed off to the background');
    expect(reg.list()).toHaveLength(0);
    adopt.mockRestore();
  });

  it.each(['close', 'error'] as const)('a child %s racing failed setup keeps its first settled result', async (event) => {
    const adopt = vi.spyOn(reg, 'adopt').mockImplementation((spec) => {
      if (event === 'close') spec.child.emit('close', 7);
      else spec.child.emit('error', new Error('child failed during setup'));
      throw new Error('registration failed after child event');
    });
    try {
      const result = await BashTool.execute({ command: 'echo early; node -e "setTimeout(()=>{}, 4000)"', timeout: 200 }, ctx());
      expect(adopt).toHaveBeenCalledOnce();
      expect(result.isError).toBe(true);
      expect(result.text).toContain(event === 'error' ? 'child failed during setup' : 'exit 7');
      expect(result.text).not.toContain('handed off to the background');
      expect(reg.list()).toEqual([]);
    } finally { adopt.mockRestore(); }
  });

  it('an abort during successful adoption leaves the registry owning cleanup but reports cancellation', async () => {
    const ac = new AbortController();
    const original = reg.adopt.bind(reg);
    const adopt = vi.spyOn(reg, 'adopt').mockImplementation((spec) => {
      ac.abort();
      return original(spec);
    });
    try {
      const result = await BashTool.execute({ command: 'echo early; node -e "setTimeout(()=>{}, 4000)"', timeout: 200 }, ctx({ signal: ac.signal }));
      expect(adopt).toHaveBeenCalledOnce();
      expect(result.text).toContain('Canceled: the user interrupted this operation.');
      expect(result.text).not.toContain('handed off to the background');
      expect(reg.list()).toHaveLength(1);
      await reg.list()[0].exited;
    } finally { adopt.mockRestore(); }
  });

  it('an abort racing a failed adoption settles once as canceled without a phantom run', async () => {
    const ac = new AbortController();
    const adopt = vi.spyOn(reg, 'adopt').mockImplementation(() => {
      ac.abort();
      throw new Error('registration failed after abort');
    });
    try {
      const result = await BashTool.execute({ command: 'echo early; node -e "setTimeout(()=>{}, 4000)"', timeout: 200 }, ctx({ signal: ac.signal }));
      expect(adopt).toHaveBeenCalledOnce();
      expect(result.isError).toBe(true);
      expect(result.text).toContain('Canceled: the user interrupted this operation.');
      expect(result.text).not.toContain('handed off to the background');
      expect(reg.list()).toEqual([]);
    } finally { adopt.mockRestore(); }
  });
});

describe.skipIf(!posix)('hand-off at the time limit', () => {
  it('a foreground command at its limit is adopted — no SIGKILL, no exit 124, text names the id', async () => {
    const r: any = await BashTool.execute({ command: 'echo early; node -e "setTimeout(()=>{}, 4000)"', timeout: 400 }, ctx());
    expect(r.isError).toBeFalsy();
    expect(r.timedOut).toBe(false);
    expect(r.text).toMatch(/^Still running after \d+s — handed off to the background \(shell id sh-[0-9a-f]{4}\)\. You'll be told when it finishes\./);
    expect(r.text).not.toMatch(/exit 124|SIGKILL|force-killed/);
    expect(r.text).toContain('early');                       // output so far, under the usual bounds
    const run = reg.list()[0];
    expect(run.status).toBe('running');
    expect(run.detached).toBe(true);
    expect(run.explicit).toBe(false);
    expect(r.handedOffTo).toBe(run.shellId);
    expect(r.text).toContain(`log: ${run.logPath}`);
    expect(alive(run.child.pid!)).toBe(true);                // the SAME process, never restarted
    await reg.kill(run.shellId, 'assistant');
  });

  it('a leading `sleep` is never handed off — it times out and reports as today', async () => {
    const r: any = await BashTool.execute({ command: 'sleep 5', timeout: 300 }, ctx());
    expect(r.isError).toBe(true);
    expect(r.timedOut).toBe(true);
    expect(r.text).toContain('· exit 124]');
    expect(reg.list()).toHaveLength(0);
  }, 10_000);

  it('a handed-off run applies neither cwd nor persistent_env; the env temp file is removed; the sentinel is filtered on read', async () => {
    let tracked: string | undefined;
    let env: unknown;
    fs.mkdirSync(path.join(dir, 'sub'));
    const r = await BashTool.execute(
      { command: 'cd sub && export FOO=bar && sleep 1', timeout: 200, persistent_env: true },
      ctx({ setShellCwd: (n) => { tracked = n; }, setShellEnv: (e) => { env = e; } }),
    );
    expect(r.text).toMatch(/handed off to the background/);
    const run = reg.list()[0];
    await run.exited;
    // `exited` does not wait for the log flush; reg.read() does, a raw read would race it.
    await run.logDone;
    expect(run.exitCode).toBe(0);
    expect(tracked).toBeUndefined();
    expect(env).toBeUndefined();
    const raw = fs.readFileSync(run.logPath, 'utf8');
    expect(raw).toContain('__YC_CWD__');
    const envFile = /__YC_ENVFILE__(.+)/.exec(raw)![1].trim();
    expect(fs.existsSync(envFile)).toBe(false);
    const read = await reg.read(run.shellId);
    expect(read!.text).not.toContain('__YC_');
    expect(reg.tailText(run, 50)).not.toContain('__YC_');
  });

  it('hand-off at the cap still succeeds (D5)', async () => {
    for (let i = 0; i < MAX_EXPLICIT_RUNNING; i++) await BashTool.execute({ command: 'sleep 5', run_in_background: true }, ctx());
    const r = await BashTool.execute({ command: 'node -e "setTimeout(()=>{}, 4000)"', timeout: 200 }, ctx());
    expect(r.text).toMatch(/handed off to the background/);
    expect(reg.list()).toHaveLength(MAX_EXPLICIT_RUNNING + 1);
  });

  it('with no registry in the context the old kill still applies', async () => {
    const r: any = await BashTool.execute({ command: 'node -e "setTimeout(()=>{}, 4000)"', timeout: 200 }, ctx({ shells: undefined }));
    expect(r.isError).toBe(true);
    expect(r.text).toContain('· exit 124]');
  });
});

describe.skipIf(!posix)('a foreground command never waits on input', () => {
  // With the default piped input, `rg word` (no folder) sat for the whole time limit and then found "nothing".
  it('a command that reads its input gets end-of-file at once', async () => {
    const r = await BashTool.execute({ command: 'cat; echo done', timeout: 3_000 }, ctx());
    expect(r.text).toMatch(/done[\s\S]*· exit 0\]/);
    expect(reg.list()).toHaveLength(0);
  }, 10_000);
});

// Card #220: `server &` looked stuck until the time limit, then was marked finished while it kept running.
describe.skipIf(!posix)('something a foreground command leaves running', () => {
  const pidOf = (f: string) => Number(fs.readFileSync(f, 'utf8').trim());

  it('returns at once, shows as running, and Stop ends it', async () => {
    const pidFile = path.join(dir, 'pid');
    const t0 = Date.now();
    const r = await BashTool.execute({ command: `sleep 30 & echo $! > "${pidFile}"; echo started`, timeout: 8_000 }, ctx());
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain('started');
    expect(r.text).toMatch(/still running.*\(shell id sh-[0-9a-f]{4}\)/);
    expect(r.text).toContain('· exit 0]');
    const run = reg.list()[0];
    expect(run.status).toBe('running');
    await new Promise((res) => setTimeout(res, 400));
    expect(run.status).toBe('running'); // not settled just because the shell itself has exited
    await reg.kill(run.shellId, 'user');
    expect(run.status).toBe('stopped');
    expect(alive(pidOf(pidFile))).toBe(false);
  }, 20_000);

  it('Stop ends one that ignores the polite signal', async () => {
    const pidFile = path.join(dir, 'pid');
    await BashTool.execute({ command: `(trap '' TERM; exec sleep 30) & echo $! > "${pidFile}"`, timeout: 8_000 }, ctx());
    await new Promise((res) => setTimeout(res, 200));
    await reg.kill(reg.list()[0].shellId, 'user', { graceMs: 100 });
    await waitFor(() => !alive(pidOf(pidFile)), 3_000);
  }, 20_000);

  // It may be an app with unsaved work (`kate notes.txt &`): only an explicit Stop ends it.
  it('closing the chat or quitting the app leaves it running', async () => {
    const pidFile = path.join(dir, 'pid');
    await BashTool.execute({ command: `sleep 30 & echo $! > "${pidFile}"`, timeout: 8_000 }, ctx());
    await reg.killAll('conversation-closed', { graceMs: 100 });
    await reg.killAll('app-quit', { graceMs: 0 });
    await new Promise((res) => setTimeout(res, 300));
    expect(alive(pidOf(pidFile))).toBe(true);
    process.kill(pidOf(pidFile));
  }, 20_000);

  // The command is over once its shell exits: a held administrator password must not wait for the leftover.
  it('ends the call\'s administrator access when the shell exits', async () => {
    const pidFile = path.join(dir, 'pid');
    const wipeUpfront = vi.fn();
    const unregister = vi.fn();
    await BashTool.execute(
      { command: `sleep 30 & echo $! > "${pidFile}"`, timeout: 8_000 },
      ctx({ adminPasswordService: { wipeUpfront }, runningCalls: { registerPid: vi.fn(async () => {}), unregister, release: () => false } as any }),
    );
    expect(reg.list()[0].status).toBe('running');
    expect(unregister).toHaveBeenCalled();
    expect(wipeUpfront).toHaveBeenCalled();
    process.kill(pidOf(pidFile));
  }, 20_000);

  // Something that left the command's process group but kept its output cannot be followed: say so.
  it.skipIf(process.platform !== 'linux')('says so when it may have left something running that it cannot follow', async () => {
    const pidFile = path.join(dir, 'pid');
    const r = await BashTool.execute({ command: `setsid sleep 4 & echo $! > "${pidFile}"; echo ok`, timeout: 8_000 }, ctx());
    expect(r.text).toContain('may still be running');
    expect(reg.list()).toHaveLength(0);
  }, 20_000);

  it('is reported finished when it ends by itself, with later output kept', async () => {
    await BashTool.execute({ command: `(sleep 2; echo later) & echo now`, timeout: 8_000 }, ctx());
    const run = reg.list()[0];
    await run.exited;
    expect(run.status).toBe('exited');
    expect(run.exitCode).toBe(0);
    expect((await reg.read(run.shellId))!.text).toContain('later');
  }, 20_000);

  it('a daemon that closed its output is left alone', async () => {
    const pidFile = path.join(dir, 'pid');
    const r = await BashTool.execute({ command: `sleep 5 >/dev/null 2>&1 & echo $! > "${pidFile}"` }, ctx());
    expect(r.text).not.toContain('shell id');
    expect(reg.list()).toHaveLength(0);
    process.kill(pidOf(pidFile));
  });
});
