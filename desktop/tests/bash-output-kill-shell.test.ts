// G-1 companions: BashOutput (new output since the last look / list mode) and
// KillShell. Registry-backed with real bash where a process is needed.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BashOutputTool, BASH_OUTPUT_MAX_LINES } from '../src/main/harness/tools/bash-output';
import { KillShellTool } from '../src/main/harness/tools/kill-shell';
import { ShellRegistry, shellListLines } from '../src/main/harness/shell-registry';
import type { ToolContext } from '../src/main/harness/tools/types';

// Per-process. Background shell logs land in
// `os.tmpdir()/youcoded-harness-bash-output/<sessionId>/bash-<ms>-<shellId>.txt`
// — a fixed path outside the vitest HOME sandbox, and `shellId` restarts at 1 in
// every process, so two concurrent runs could mint the SAME filename within one
// millisecond and write over each other. Same class as the shared spill dir
// fixed in assistant-file-tools.test.ts (2026-08-28).
const TEST_SESSION_ID = `bo-test-${process.pid}`;


const posix = process.platform !== 'win32';
const BASH = { shellCmd: '/bin/bash', shellArgs: ['-c'] };
let dir: string;
let reg: ShellRegistry;
function ctx(over: Partial<ToolContext> = {}): ToolContext {
  return { sessionId: TEST_SESSION_ID, cwd: dir, signal: new AbortController().signal, readRegistry: new Map(), todos: [], shells: reg, ...over } as ToolContext;
}
function start(command: string, toolUseId = 'tu') {
  const r = reg.start({ toolUseId, command, cwd: dir, ...BASH, env: { ...process.env, NO_COLOR: '1' } });
  if (!r.ok) throw new Error('start failed');
  return r.run;
}
// WHY vi.waitFor: a hand-rolled real-time poll with its own 5 s budget outran a loaded machine;
// vi.waitFor carries the suite's measured budget (tests/setup-waitfor.ts).
function waitFor(cond: () => boolean): Promise<void> {
  return vi.waitFor(() => { if (!cond()) throw new Error('not yet'); });
}
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bo-')); reg = new ShellRegistry(TEST_SESSION_ID); });
afterEach(async () => { await reg.killAll('app-quit', { graceMs: 0 }); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); });

describe('schemas', () => {
  it('BashOutput: shell_id optional, strict; KillShell: shell_id required, strict; neither ever asks', () => {
    expect(BashOutputTool.inputSchema.safeParse({}).success).toBe(true);
    expect(BashOutputTool.inputSchema.safeParse({ shell_id: 'sh-1', extra: 1 }).success).toBe(false);
    expect(KillShellTool.inputSchema.safeParse({}).success).toBe(false);
    expect(KillShellTool.inputSchema.safeParse({ shell_id: 'sh-1' }).success).toBe(true);
    expect(BashOutputTool.permissionSubject?.({ shell_id: 'sh-1' })).toBeUndefined();
    expect(KillShellTool.permissionSubject?.({ shell_id: 'sh-1' })).toBeUndefined();
    expect(BashOutputTool.shortDescription).toBeTruthy();
    expect(KillShellTool.shortDescription).toBeTruthy();
  });
  it('without a registry: list mode says none, id mode says unknown', async () => {
    const r = await BashOutputTool.execute({}, ctx({ shells: undefined }));
    expect(r.text.trim().length).toBeGreaterThan(0); // says there are none (not an empty reply)
    const k = await KillShellTool.execute({ shell_id: 'sh-1' }, ctx({ shells: undefined }));
    expect(k.isError).toBe(true);
    expect(k.text).toContain('sh-1'); // names the id it could not find
  });
});

describe.skipIf(!posix)('BashOutput', () => {
  it('id mode: header + new output since the last look; then the "nothing new" sentence', async () => {
    // WHY a gate file, not `sleep 0.5`: the command must stay "still running, nothing new" for
    // exactly as long as the first two looks take. A fixed half second let "two" arrive between
    // the looks on a slow machine (macOS CI, 2026-11-05: the second look returned the
    // first-look text). The test now releases "two" itself, after both looks.
    const gate = path.join(dir, 'release-two');
    const run = start(`echo one; while [ ! -e '${gate}' ]; do sleep 0.05; done; echo two`);
    await waitFor(() => reg.tailText(run, 5).includes('one'));
    const a = await BashOutputTool.execute({ shell_id: run.shellId }, ctx());
    expect(a.text).toMatch(new RegExp(`^${run.shellId} · running · \\d+s\\none$`));
    const b = await BashOutputTool.execute({ shell_id: run.shellId }, ctx());
    expect(b.text).toMatch(new RegExp(`^No new output from ${run.shellId} since your last look \\(still running · \\d+s\\)\\. You'll be told when it finishes — do NOT poll for it\\.$`));
    fs.writeFileSync(gate, '');
    await run.exited;
    const c = await BashOutputTool.execute({ shell_id: run.shellId }, ctx());
    expect(c.text).toMatch(new RegExp(`^${run.shellId} · exited 0 · \\d+s\\ntwo$`));
    const d = await BashOutputTool.execute({ shell_id: run.shellId }, ctx());
    expect(d.text).toMatch(new RegExp(`^No new output from ${run.shellId} since your last look \\(exited 0 · \\d+s\\)\\.$`));
  });
  it('id mode is bounded in lines, and the moreHint names the log path', async () => {
    const run = start('seq 1 500');
    await run.exited;
    const r = await BashOutputTool.execute({ shell_id: run.shellId }, ctx());
    expect(r.bounds).toEqual({ shown: BASH_OUTPUT_MAX_LINES, total: 500, unit: 'lines', moreHint: `the earlier lines are in the log: ${run.logPath}` });
    // header + 200 lines is the TOOL's own body; defineTool renders one more
    // line from `bounds` (composeNotice) — the tool never writes that prose.
    const lines = r.text.split('\n');
    expect(lines[0]).toMatch(/^sh-[0-9a-f]{4} · exited 0 · \d+s$/);
    expect(lines.slice(1, BASH_OUTPUT_MAX_LINES + 1)).toEqual(Array.from({ length: BASH_OUTPUT_MAX_LINES }, (_, i) => String(301 + i)));
    expect(lines[BASH_OUTPUT_MAX_LINES + 1]).toContain(run.logPath);
    expect(lines).toHaveLength(BASH_OUTPUT_MAX_LINES + 2);
  });
  it('list mode: one line per run with state, elapsed, first 60 chars of the command', async () => {
    const a = start('sleep 5', 'a');
    const b = start(`echo ${'x'.repeat(80)}`, 'b');
    await b.exited;
    const r = await BashOutputTool.execute({}, ctx());
    const lines = r.text.split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(new RegExp(`^${a.shellId} · running · \\d+s · sleep 5$`));
    // 60-char budget: 55 kept + the ellipsis. 'echo ' eats 5 of the 55.
    expect(lines[1]).toMatch(new RegExp(`^${b.shellId} · exited 0 · \\d+s · echo ${'x'.repeat(50)}…$`));
  });
  it('unknown id names the running ids', async () => {
    const a = start('sleep 5', 'a');
    const r = await BashOutputTool.execute({ shell_id: 'sh-zzzz' }, ctx());
    expect(r.isError).toBe(true);
    expect(r.text).toBe(`No background command sh-zzzz. Running: ${a.shellId}.`);
  });
});

describe.skipIf(!posix)('KillShell', () => {
  it('stops the family, waits for the exit, returns the Stopped sentence + last lines + log path', async () => {
    const run = start('echo starting; sleep 30 & wait');
    await waitFor(() => reg.tailText(run, 5).includes('starting'));
    const r = await KillShellTool.execute({ shell_id: run.shellId }, ctx());
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(new RegExp(`^Stopped ${run.shellId} after \\d+s \\(was: echo starting; sleep 30 & wait\\)\\. Last lines:\\n`));
    expect(r.text).toContain('\nstarting\n');
    expect(r.text.endsWith(`Full log: ${run.logPath}`)).toBe(true);
    expect(run.status).toBe('stopped');
    expect(run.stopReason).toBe('assistant');
  });
  it('an already-ended run gets its current state in one sentence, never a fake "stopped"', async () => {
    const run = start('exit 4');
    await run.exited;
    const r = await KillShellTool.execute({ shell_id: run.shellId }, ctx());
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(new RegExp(`^${run.shellId} is not running — exited 4 · \\d+s\\.$`));
  });
});

// Card #220 (a): a command from BEFORE an app restart. The registry knows it only as a
// "restored" record; the model's tools used to say "No background command sh-x ... none"
// about it — false for a finished one (it existed, with a real outcome) and for one still alive.
describe.skipIf(!posix)('commands restored after a restart', () => {
  const rec = (over: Record<string, unknown>) => ({
    shellId: 'sh-old1', toolUseId: 'tu-old', command: 'npm run dev', cwd: '/tmp', status: 'exited', exitCode: 3,
    detached: true, startedAt: 1_000, endedAt: 61_000, logPath: '/tmp/old.log', tail: 'last words', ownerInstance: 'dead-instance', ...over,
  }) as any;
  it('BashOutput by id tells the truth about a finished pre-restart command', async () => {
    await reg.restoreFrom([rec({})]);
    const r = await BashOutputTool.execute({ shell_id: 'sh-old1' }, ctx());
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain('sh-old1');
    expect(r.text).toContain('exited 3');
    expect(r.text).toContain('last words');
    expect(r.text).toContain('/tmp/old.log');
    expect(r.text).not.toMatch(/^No background command/);
  });
  // Card #220 item 3: asked in the first moment after reopening, before the saved list finished loading.
  it('BashOutput and KillShell wait for the saved list to load before answering', async () => {
    let release!: () => void;
    reg.restoreReady = new Promise<void>((r) => { release = r; }).then(() => reg.restoreFrom([rec({})])).then(() => undefined);
    let answered = false;
    const pending = BashOutputTool.execute({ shell_id: 'sh-old1' }, ctx()).then((r) => { answered = true; return r; });
    const pendingKill = KillShellTool.execute({ shell_id: 'sh-old1' }, ctx());
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    expect(answered).toBe(false); // still waiting, not saying "No background command"
    release();
    const r = await pending;
    expect(r.text).toContain('last words');
    expect(r.text).not.toMatch(/^No background command/);
    const k = await pendingKill;
    expect(k.text).toContain('is not running');
    expect(k.text).not.toMatch(/^No background command/);
  });
  it('BashOutput list mode includes pre-restart commands', async () => {
    await reg.restoreFrom([rec({})]);
    const r = await BashOutputTool.execute({}, ctx());
    expect(r.text).toContain('sh-old1');
    expect(r.text).toContain('npm run dev');
  });
  it('a pre-restart command whose end was not seen is reported as such, never as a plain exit', async () => {
    await reg.restoreFrom([rec({ exitCode: undefined, pid: 2 ** 22 + 999, procStart: '1', status: 'running' })]);
    const r = await BashOutputTool.execute({ shell_id: 'sh-old1' }, ctx());
    expect(r.text).toMatch(/while the app was closed/);
    expect(r.text).toMatch(/exit code unknown/);
    // WHY: the plain "ended, end not seen" state must NOT claim the command may still be alive.
    expect(r.text).not.toMatch(/may still be running/);
  });
  it('a pre-restart command that may still be alive says so, and KillShell NEVER signals it', async () => {
    if (process.platform !== 'linux') return;
    const { spawn } = await import('child_process');
    const child = spawn('/bin/bash', ['-c', 'sleep 60'], { detached: true, stdio: 'ignore' });
    child.unref();
    try {
      // No start stamp: we cannot prove the process is ours, so it is "maybe still running".
      await reg.restoreFrom([rec({ status: 'running', exitCode: undefined, endedAt: undefined, pid: child.pid, procStart: undefined })]);
      const out = await BashOutputTool.execute({ shell_id: 'sh-old1' }, ctx());
      expect(out.text).toMatch(/may still be running/);
      const k = await KillShellTool.execute({ shell_id: 'sh-old1' }, ctx());
      expect(k.isError).toBe(true);
      expect(k.text).toMatch(/^sh-old1 cannot be stopped from here — /);
      expect(k.text).not.toMatch(/is not running/);
      expect(() => process.kill(child.pid!, 0)).not.toThrow(); // still alive: nothing was signalled
    } finally {
      try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* already gone */ }
    }
  });
  it('KillShell refuses, and signals nothing, when the saved start stamp no longer matches the process', async () => {
    if (process.platform !== 'linux') return;
    const { spawn } = await import('child_process');
    const child = spawn('/bin/bash', ['-c', 'sleep 60'], { detached: true, stdio: 'ignore' });
    child.unref();
    try {
      const { processStartStamp } = await import('../src/main/harness/shell-sidecar');
      const procStart = await processStartStamp(child.pid!);
      await reg.restoreFrom([rec({ status: 'running', exitCode: undefined, endedAt: undefined, pid: child.pid, procStart })]);
      // The number is now "reused": pretend the saved stamp belonged to an earlier process.
      (reg as any).restored.get('sh-old1').rec.procStart = 'not-this-process';
      const k = await KillShellTool.execute({ shell_id: 'sh-old1' }, ctx());
      expect(k.isError).toBe(true);
      expect(k.text).toMatch(/is not running/);
      expect(k.text).not.toMatch(/^Stopped/);
      expect(() => process.kill(child.pid!, 0)).not.toThrow();
    } finally {
      try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* already gone */ }
    }
  });
  it('the task-list lines include pre-restart commands with their true state', async () => {
    await reg.restoreFrom([rec({}), rec({ shellId: 'sh-old2', exitCode: undefined, pid: 2 ** 22 + 999, procStart: '1', status: 'running' })]);
    const lines = shellListLines(reg);
    expect(lines.some((l) => l.startsWith('sh-old1 · exited 3'))).toBe(true);
    expect(lines.some((l) => l.startsWith('sh-old2 · ended while the app was closed · exit code unknown'))).toBe(true);
  });
  it('KillShell on a finished pre-restart command says its real state, not "No background command"', async () => {
    await reg.restoreFrom([rec({})]);
    const k = await KillShellTool.execute({ shell_id: 'sh-old1' }, ctx());
    expect(k.isError).toBe(true);
    expect(k.text).toMatch(/^sh-old1 is not running — exited 3/);
  });
  it('KillShell stops a pre-restart command that is verifiably still alive', async () => {
    if (process.platform !== 'linux') return;
    const { spawn } = await import('child_process');
    const child = spawn('/bin/bash', ['-c', 'sleep 60'], { detached: true, stdio: 'ignore' });
    child.unref();
    const { processStartStamp } = await import('../src/main/harness/shell-sidecar');
    const procStart = await processStartStamp(child.pid!);
    await reg.restoreFrom([rec({ status: 'running', exitCode: undefined, endedAt: undefined, pid: child.pid, procStart })]);
    const list = await BashOutputTool.execute({}, ctx());
    expect(list.text).toMatch(/sh-old1 · running/);
    const k = await KillShellTool.execute({ shell_id: 'sh-old1' }, ctx());
    expect(k.isError).toBeFalsy();
    expect(k.text).toContain('sh-old1');
    expect(() => process.kill(child.pid!, 0)).toThrow();
  });
});
