// The assistant's command tool (Bash), its to-do list tool and the tool-wrapper deadline, run for real
// against a temp folder. Text these return goes to the model, so its key idea is checked with loose patterns.
import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Spy on spawn (real one kept) to see exactly what the shell was launched with.
const spawnSpy = vi.fn();
vi.mock('child_process', async (importActual) => {
  const actual = await importActual<typeof import('child_process')>();
  return { ...actual, spawn: (...args: any[]) => { spawnSpy(...args); return (actual.spawn as any)(...args); } };
});
import { BashTool, rebaseReportedCwd } from '../src/main/harness/tools/bash';
import { TodoWriteTool } from '../src/main/harness/tools/todo-write';
import { defineTool } from '../src/main/harness/tools/registry';
import type { ToolContext, ToolResultPayload } from '../src/main/harness/tools/types';
import { toolSandbox, makeCtx, TEST_SESSION_ID } from './helpers/tool-rig';

const box = toolSandbox();
type BashResult = ToolResultPayload & { truncated: boolean; outputPath?: string; timedOut?: boolean };
const sh = (command: string, c: ToolContext = box.ctx, extra: object = {}) => BashTool.execute({ command, ...extra }, c) as Promise<BashResult>;
const node = (js: string) => `node -e "${js}"`;
const body = (text: string) => text.split('\n[cwd:')[0]; // the command's own output, metadata line split off
const PWD = 'pwd -W 2>/dev/null || pwd'; // bare `pwd` prints /tmp/... under Git Bash
// Compare through .native: on Windows an 8.3 SHORT root never matches `pwd -W`'s LONG form.
const canon = (p: string) => { try { return fs.realpathSync.native(p); } catch { return fs.realpathSync(p); } };
// A context that remembers the shell's folder (and env) between calls, like a real session.
function session(root: string): ToolContext {
  const c = makeCtx(root);
  c.setShellCwd = (n) => { c.shellCwd = n; };
  c.setShellEnv = (n) => { c.shellEnv = n; };
  return c;
}
const sub = (name = 'sub') => { fs.mkdirSync(path.join(box.dir, name), { recursive: true }); return path.join(box.dir, name); };

describe('Bash results', () => {
  it('every result states the folder and exit code, a failure is an error with a readable empty body, and colour is stripped', async () => {
    const ok = await sh('echo hello-world');
    expect(ok.isError).toBeFalsy();
    expect(ok.text).toContain('hello-world');
    expect(ok.text).toContain(`[cwd: ${box.dir} · exit 0]`);
    expect(ok.bounds).toBeUndefined();
    expect(ok.truncated).toBe(false);
    expect(ok.outputPath).toBeUndefined();

    const bad = await sh('exit 42');
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain('· exit 42]'); // in the metadata line, not duplicated as a prefix
    expect(bad.text).not.toContain('(exit code');
    expect(bad.text.startsWith('(no output)')).toBe(true); // a positive "ran, produced nothing", not a blank line
    expect(bad.timedOut).toBe(false);

    const colour = await sh(node("process.stdout.write('\\u001b[32m✓\\u001b[39m passed')"));
    expect(colour.text).toContain('✓ passed');
    expect(colour.text).not.toContain('\x1b[');
    expect((await sh('echo "NO_COLOR=$NO_COLOR FORCE_COLOR=$FORCE_COLOR"')).text).toMatch(/NO_COLOR=1.*FORCE_COLOR=0/s);
  });

  it('a command that cannot even start says where it tried to run', async () => {
    // A FILE as the working folder makes spawn fail (sync on POSIX, async on Windows); either way the folder is named.
    const fileCwd = path.join(box.dir, 'not-a-dir.txt');
    fs.writeFileSync(fileCwd, 'x');
    const r = await sh('echo hi', makeCtx(fileCwd));
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/Failed to start shell/);
    expect(r.text).toContain(fileCwd);
  });

  it('a timeout is an error with the sentinel exit, a typed flag and force-kill wording, and the folder is still reported', async () => {
    const r = await sh('sleep 5', box.ctx, { timeout: 500 });
    expect(r.isError).toBe(true);
    expect(r.timedOut).toBe(true);
    expect(r.text).toContain('· exit 124]');
    expect(r.text).toMatch(/timed out after 500ms/i);
    expect(r.text).toMatch(/force-killed|SIGKILL/);
    expect(r.text).toMatch(/incomplete/);
    expect(r.text).toContain('[cwd:');
  }, 15_000);

  it('stopping the turn kills the running command instead of hanging', async () => {
    const ac = new AbortController();
    const pending = sh('node -e "setTimeout(()=>{},10000)"', makeCtx(box.dir, ac.signal));
    setTimeout(() => ac.abort(), 100);
    expect((await pending).isError).toBe(true);
  });
});

describe('Bash long output', () => {
  afterEach(() => {
    // This run's spill folder only, never the shared parent.
    fs.rmSync(path.join(os.tmpdir(), 'youcoded-harness-bash-output', TEST_SESSION_ID), { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  });

  it('reports the TRUE output size in the unit it counted, with a hint to read the saved file', async () => {
    const huge = await sh(node("process.stdout.write('z'.repeat(400000))"));
    expect(huge.bounds?.unit).toBe('chars');
    expect(huge.bounds?.total).toBe(400_000); // not the size of the retained buffer
    expect(huge.bounds?.moreHint).toMatch(/Read that file/);
    expect(huge.text).not.toContain('204800');

    // 50,000 chars sits in a range that once produced a bare notice with no hint.
    const mid = await sh(node("process.stdout.write('z'.repeat(50000))"));
    expect(mid.bounds?.moreHint).toBeTruthy();
    expect(mid.text).not.toContain('[output truncated: showing');

    // A multi-byte character is one char, not three bytes: the label must match what was counted.
    const wide = await sh(node("process.stdout.write('\\u4f60'.repeat(60000))"));
    expect(wide.bounds?.unit).toBe('chars');
    expect(wide.bounds?.total).toBeGreaterThan(55_000); // a stray replacement char may shift it a little
    expect(wide.bounds?.total).toBeLessThan(65_000); // ... but nowhere near 180,000 bytes
    expect(wide.text).toContain('chars output');
    expect(wide.text).not.toContain('bytes output');

    // Coloured output: shown and total measured in the same currency, before colour is stripped.
    const col = await sh(node("for(let i=0;i<3000;i++)process.stdout.write('\\u001b[32mline'+i+'\\u001b[39m\\n')"));
    expect(col.text).not.toMatch(/\x1b\[/);
    expect(col.bounds!.total as number).toBeGreaterThanOrEqual(col.bounds!.shown);
    expect(col.bounds!.shown).toBeGreaterThan(body(col.text).length);
  }, 60_000);

  it('shows a small head and tail, cut on whole lines, spills everything to a named file, and tells the model what was elided', async () => {
    const r = await sh(node('for(let i=1;i<=20000;i++)console.log(i)'));
    const visible = body(r.text);
    expect(visible.length).toBeLessThan(4_500); // order of magnitude below the old ~28,000
    expect(visible.startsWith('1\n')).toBe(true);
    expect(visible.trimEnd().endsWith('20000')).toBe(true);
    expect(visible).toContain('[...]');
    for (const line of visible.split('\n')) if (line && line !== '[...]') expect(line).toMatch(/^\d+$/); // never cut mid-number
    expect(r.truncated).toBe(true);
    expect(fs.existsSync(r.outputPath!)).toBe(true);
    expect(visible).not.toContain('\n10000\n');
    const spilled = fs.readFileSync(r.outputPath!, 'utf8');
    expect(spilled).toContain('\n10000\n'); // the elided middle is in the file
    expect(spilled.startsWith('1\n2\n3')).toBe(true);
    expect(r.text).toContain(r.outputPath!);
    expect(r.bounds?.moreHint).toMatch(/lines elided/);
    expect(r.bounds?.moreHint).toMatch(/head|tail|grep/);
    expect(BashTool.description).toContain('4,000 chars');
    expect(BashTool.description).toContain('100 lines'); // the description must name BOTH triggers

    // Only the line cap trips here; the report must give the line dimension and agree with the hint.
    const lines = await sh(node("for(let i=1;i<=120;i++)console.log('L'+i)"));
    expect(lines.truncated).toBe(true);
    expect(lines.text).toMatch(/\d+ chars \/ 120 lines output, showing \d+ chars \/ 100 lines/);
    expect(lines.bounds?.moreHint).toContain('20 lines elided');

    // One huge line trips only the char cap: stay in chars, never claim "0 lines shown".
    const one = await sh(node("process.stdout.write('x'.repeat(60000))"));
    expect(one.truncated).toBe(true);
    expect(one.text).toContain('chars output, showing');
    expect(one.text).not.toMatch(/showing \d+ chars \/ 0 lines/);
  }, 60_000);

  it('is honest when the spill file cannot be written, instead of naming a fake path', async () => {
    vi.doMock('fs', async (importActual) => {
      const actual = await importActual<typeof import('fs')>();
      return { ...actual, mkdirSync: () => { throw new Error('EACCES: permission denied (simulated)'); } };
    });
    vi.resetModules();
    try {
      const failing = await import('../src/main/harness/tools/bash');
      const r: any = await failing.BashTool.execute({ command: node('for(let i=1;i<=20000;i++)console.log(i)') }, box.ctx);
      expect(r.outputPath).toBeUndefined();
      expect(r.text).toMatch(/could NOT be saved to disk/);
      expect(r.text).toContain('EACCES');
    } finally {
      vi.doUnmock('fs');
      vi.resetModules();
    }
  }, 30_000);
});

describe('Bash remembers the folder between calls', () => {
  it('a cd carries to the next call, is reported in the root spelling, and the internal marker never reaches the model', async () => {
    sub();
    const c = session(box.dir);
    const first = await sh('cd sub && echo moved', c);
    expect(first.text).toContain('moved');
    expect(first.text).not.toContain('__YC_CWD__');
    expect(first.text).not.toMatch(/Shell cwd was reset/); // a cd INTO the workspace is not a reset
    expect(first.text).toContain(`[cwd: ${path.join(box.dir, 'sub')} · exit 0]`);
    expect(canon(body((await sh(PWD, c)).text).trim())).toBe(canon(path.join(box.dir, 'sub')));

    // A context with nothing to remember it still works, statelessly.
    expect(body((await sh('echo plain', makeCtx(box.dir))).text).trim()).toBe('plain');
    // Colour codes around a cd must not disturb the marker.
    const c2 = session(box.dir);
    sub('coloured');
    await sh(node("process.stdout.write('\\u001b[31mred\\u001b[0m')") + ' && cd coloured', c2);
    expect(c2.shellCwd).toBe(path.join(box.dir, 'coloured'));
  });

  it('a cd outside the workspace is undone, with a notice that comes BEFORE the output', async () => {
    const c = session(box.dir);
    const r = await sh(`cd ${JSON.stringify(os.tmpdir())} && echo MARKER_AFTER_THE_CD`, c);
    const noticeAt = r.text.search(/Shell cwd was reset to/);
    expect(noticeAt).toBeGreaterThanOrEqual(0);
    expect(noticeAt).toBeLessThan(r.text.indexOf('MARKER_AFTER_THE_CD')); // read top-down, the model must see it first
    expect(canon(body((await sh(PWD, c)).text).trim())).toBe(canon(box.dir));
  });

  it('keeps the right folder and exit code through awkward commands', async () => {
    const c = session(box.dir);
    sub();
    expect((await sh('exit 3', c)).text).toContain('· exit 3]'); // the folder probe must not eat the exit code
    expect((await sh('false &&', c)).isError).toBe(true); // a dangling && must not turn a failure into success

    // Output arriving AFTER the folder marker is kept and does not corrupt the path.
    const late = await sh('cd sub && { sleep 0.2; echo LATE-OUTPUT >&2; } &', c);
    expect(late.text).toContain('LATE-OUTPUT');
    expect(late.text).not.toMatch(/Shell cwd was reset/);
    expect(String(c.shellCwd ?? box.dir)).not.toContain('LATE-OUTPUT');

    // A command that blows past the output cap must not lose the cd.
    const c2 = session(box.dir);
    await sh(`cd sub && ${node("for(let i=0;i<3000;i++)console.log('X'.repeat(100))")}`, c2);
    expect(canon(body((await sh(PWD, c2)).text).trim())).toBe(canon(path.join(box.dir, 'sub')));

    // The remembered folder was deleted: fall back to the root rather than fail.
    const c3 = session(box.dir);
    const gone = sub('gone');
    await sh('cd gone', c3);
    fs.rmSync(gone, { recursive: true });
    const back = await sh(PWD, c3);
    expect(back.isError).toBeFalsy();
    expect(canon(body(back.text).trim())).toBe(canon(box.dir));
  });

  it('exported variables are lost by default with a warning at the moment of the mistake, and kept only when asked', async () => {
    expect((await sh('export FOO=bar')).text).toMatch(/export FOO.*won't persist|won't persist.*export FOO/s);
    fs.writeFileSync(path.join(box.dir, 'act.sh'), 'export ACTIVATED=1\n');
    expect((await sh('source act.sh')).text).toMatch(/won't persist/);
    expect((await sh('export FOO=bar && echo $FOO')).text).not.toMatch(/won't persist/); // used in the same call: fine
    const c = session(box.dir);
    const kept = await sh('export MY_TOKEN=abc123', c, { persistent_env: true });
    expect(kept.isError).toBeFalsy();
    expect(kept.text).not.toMatch(/won't persist/);
    expect((await sh('echo "got:$MY_TOKEN"', c)).text).toContain('got:abc123');
    // Default behaviour must not change: without the flag the next call sees nothing.
    const c2 = session(box.dir);
    await sh('export MY_TOKEN=abc123', c2);
    const next = (await sh('echo "got:$MY_TOKEN"', c2)).text;
    expect(next).toContain('got:');
    expect(next).not.toContain('abc123');
    // Folder and variable persistence work together in one call.
    sub();
    const c3 = session(box.dir);
    await sh('cd sub && export MY_TOKEN=abc123', c3, { persistent_env: true });
    const both = await sh(PWD, c3);
    expect(body(both.text).trim().replace(/\\/g, '/')).toContain('/sub');
    expect(both.text).not.toMatch(/Shell cwd was reset/);
  });

  it('after the shell has moved, a missing path that exists under the workspace root is pointed out', async () => {
    fs.mkdirSync(path.join(box.dir, 'config'));
    fs.writeFileSync(path.join(box.dir, 'config', 'app.toml'), 'port = 1\n');
    const c = session(box.dir);
    await sh('cd config', c);
    expect(c.shellCwd).toBe(path.join(box.dir, 'config'));
    const hit = await sh('cat config/app.toml', c);
    expect(hit.isError).toBe(true);
    expect(hit.text).toContain(path.join(box.dir, 'config', 'app.toml'));
    expect(hit.text).toContain('workspace root');
    // No hint when it exists nowhere, or when the shell never left the root.
    expect((await sh('cat config/ghost.toml', c)).text).not.toContain('workspace root');
    const atRoot = await sh('cat ghost.toml');
    expect(atRoot.isError).toBe(true);
    expect(atRoot.text).not.toContain('workspace root');
  });

  it('without Git Bash on Windows it runs stateless: the command reaches the shell unwrapped and the start folder is still reported', async () => {
    const realPlatform = process.platform;
    try {
      vi.doMock('fs', async (importActual) => ({ ...(await importActual<typeof import('fs')>()), existsSync: () => false })); // no Git Bash anywhere
      vi.doMock('which', () => ({ sync: () => null }));
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      vi.resetModules();
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      spawnSpy.mockClear();
      const win = await import('../src/main/harness/tools/bash');
      win.resetShellCache();
      expect(win.getShell().label).toBe('PowerShell'); // the fallback really engaged
      const r = await win.BashTool.execute({ command: 'echo hi' }, box.ctx);
      // A bash-shaped folder probe would be a syntax error for PowerShell, not a no-op.
      expect(spawnSpy.mock.calls.at(-1)?.[1]?.at(-1)).toBe('echo hi');
      expect(r.text).toContain(`[cwd: ${box.dir} ·`);
    } finally {
      Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
      vi.doUnmock('fs');
      vi.doUnmock('which');
      vi.resetModules();
    }
  }, 30_000);
});

describe('Bash with a symlinked workspace root', () => {
  it('names the root as the model was given it, tracks cds in that spelling, and still catches an escape', async () => {
    const real = fs.mkdtempSync(path.join(os.tmpdir(), 'cwd-real-'));
    const link = path.join(os.tmpdir(), `cwd-link-${process.pid}-${Math.random().toString(36).slice(2)}`);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cwd-outside-'));
    const sibling = real + 'c';
    fs.symlinkSync(real, link);
    fs.mkdirSync(path.join(real, 'sub'));
    fs.mkdirSync(sibling);
    try {
      // The shell reports the resolved path; the model keeps seeing its own spelling.
      expect(rebaseReportedCwd(link, real)).toBe(link);
      expect(rebaseReportedCwd(link, path.join(real, 'sub'))).toBe(path.join(link, 'sub'));
      expect(rebaseReportedCwd(link, outside)).toBeNull(); // so the scope guard still fires
      expect(rebaseReportedCwd(link, sibling)).toBeNull(); // a name that merely starts like the root is not inside it

      const plain = await sh('echo hi', makeCtx(link));
      expect(plain.text).toContain(`[cwd: ${link} · exit 0]`);
      expect(plain.text).not.toContain(real);
      let tracked: string | undefined;
      const inside = await sh('cd sub', { ...makeCtx(link), shellCwd: undefined, setShellCwd: (n) => { tracked = n; } });
      expect(tracked).toBe(path.join(link, 'sub'));
      expect(inside.text).not.toMatch(/Shell cwd was reset/);
      const escape = await sh(`cd ${JSON.stringify(outside)}`, { ...makeCtx(link), shellCwd: undefined, setShellCwd: () => {} });
      expect(escape.text).toMatch(/Shell cwd was reset to/);
    } finally {
      try { fs.unlinkSync(link); } catch { /* best-effort */ }
      for (const d of [real, outside, sibling]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
    }
  });
});

describe('to-do list and tool deadline', () => {
  it('TodoWrite replaces the whole list and summarises it', async () => {
    box.ctx.todos.push({ content: 'stale', status: 'pending', activeForm: 'Staling' });
    const r = await TodoWriteTool.execute({
      todos: [
        { content: 'One', status: 'completed', activeForm: 'Doing one' },
        { content: 'Two', status: 'in_progress', activeForm: 'Doing two' },
      ],
    }, box.ctx);
    expect(box.ctx.todos.map((t) => t.content)).toEqual(['One', 'Two']);
    expect(r.text).toMatch(/2 items, 1 completed/);
  });

  it('a tool with a deadline ends with a timed-out error without aborting the turn; one without is never given one; an interrupt still gets through', async () => {
    let toolSignal: AbortSignal | undefined;
    const stuck = defineTool<Record<string, never>>({
      name: 'Stuck', description: 'never resolves', inputSchema: undefined as any, caps: { maxChars: 1000, timeoutMs: 20 },
      permissionSubject: () => undefined,
      execute(_a, c) { toolSignal = c.signal; return new Promise(() => {}); },
    });
    const turn = new AbortController();
    const r = await stuck.execute({}, makeCtx(box.dir, turn.signal));
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/Stuck timed out after/);
    expect(toolSignal?.aborted).toBe(true); // the tool's own kill wiring fires
    expect(turn.signal.aborted).toBe(false); // the conversation keeps going

    const plain = defineTool<Record<string, never>>({
      name: 'Plain', description: 'resolves late', inputSchema: undefined as any, permissionSubject: () => undefined,
      execute: () => new Promise((res) => setTimeout(() => res({ text: 'late' }), 30)),
    });
    expect((await plain.execute({}, { ...makeCtx(box.dir), toolTimeoutMs: 1 })).text).toBe('late');

    const waits = defineTool<Record<string, never>>({
      name: 'Waits', description: 'ends on abort', inputSchema: undefined as any, caps: { maxChars: 1000, timeoutMs: 60_000 },
      permissionSubject: () => undefined,
      execute: (_a, c) => new Promise((res) => { c.signal.addEventListener('abort', () => res({ text: 'stopped', isError: true }), { once: true }); }),
    });
    const t2 = new AbortController();
    const pending = waits.execute({}, makeCtx(box.dir, t2.signal));
    t2.abort();
    expect((await pending).text).toBe('stopped');
  });
});
