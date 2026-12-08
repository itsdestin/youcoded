// A Claude automation run that was cut off by closing the app carries on after a restart, like the app's own
// models do: finished steps are not redone, the half-done step asks first, a session that cannot be resumed
// starts over (after asking), and a run's saved session is deleted with it. Nothing here touches the real
// ~/.claude: every folder is a temp one.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { claudeEngine, type ClaudeProcess } from '../src/main/automations/claude-engine';
import type { EngineRun } from '../src/main/automations/automation-runner';
import type { StoredAutomation } from '../src/main/automations/automation-store';
import { AutomationStore } from '../src/main/automations/automation-store';
import { AutomationsService } from '../src/main/automations/automations-service';
import { automationProjectDir, claudeSessionFile, removeClaudeJobSessions, removeClaudeSession, savedClaudeRun } from '../src/main/automations/automation-sessions';
import { isAutomationSlug } from '../src/main/slug-encoding';

let root: string;
beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), 'claude-resume-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });

const dir = () => path.join(root, '.youcoded', 'automations');
const projects = () => path.join(root, 'claude-projects');
const workDirFor = (id: string) => path.join(dir(), 'work', id);
const ID = '11111111-2222-4333-8444-555555555555';
const ID2 = '66666666-7777-4888-8999-aaaaaaaaaaaa';

const job = (over: Partial<StoredAutomation> = {}): StoredAutomation => ({
  id: 'one', name: 'One', instruction: 'do it', links: [], start: { kind: 'button', label: 'Run' }, model: 'Haiku', subscription: true,
  runsOn: { runtime: 'claude', modelId: 'haiku' }, tools: [], whenAsk: 'wait', waitHours: 1, noAnswer: 'skip', late: 'run', overlap: 'skip-new',
  unlisted: { sites: 'never', commands: 'never' }, devices: [], notify: { needs: false, news: false, fails: false }, enabled: true, ...over,
});

/** Stand-in for `claude` that can be started more than once. Each start gets a script: what to print, then how to end. */
function fakeClaude(scripts: ((c: { print: (m: unknown) => void; close: (code: number) => void; err: (t: string) => void }) => void)[]) {
  const starts: { args: string[]; written: any[] }[] = [];
  const spawnClaude = (args: string[]): ClaudeProcess => {
    const out = new EventEmitter(); const err = new EventEmitter(); const proc = new EventEmitter();
    const rec = { args, written: [] as any[] }; starts.push(rec);
    const script = scripts[starts.length - 1];
    queueMicrotask(() => setTimeout(() => script({ print: (m) => out.emit('data', `${JSON.stringify(m)}\n`), close: (c) => proc.emit('close', c), err: (t) => err.emit('data', t) }), 5));
    return {
      stdin: { write: (t: string) => { rec.written.push(JSON.parse(t)); }, end: () => {} },
      stdout: { on: (e: string, fn: (c: string) => void) => out.on(e, fn) }, stderr: { on: (e: string, fn: (c: string) => void) => err.on(e, fn) },
      on: (e: string, fn: (...a: any[]) => void) => proc.on(e, fn), kill: () => proc.emit('close', null),
    } as unknown as ClaudeProcess;
  };
  return { spawnClaude, starts };
}
const ok = (c: { print: (m: unknown) => void; close: (n: number) => void }) => { c.print({ type: 'result', subtype: 'success', is_error: false, result: 'Summary: Done.\nTell them: no' }); c.close(0); };

const engineWith = (f: ReturnType<typeof fakeClaude>) => claudeEngine({
  dir, workDirFor, projectsDir: projects, spawnClaude: f.spawnClaude, pageDir: async () => null, pagesProgram: async () => 'x',
});
const runOf = (over: Partial<EngineRun> = {}): EngineRun => ({
  runId: 'r1', job: job(), instruction: 'do it', current: () => job(), ask: async () => ({ allow: true, note: '' }), spent: async () => true, ...over,
});
/** Put a saved Claude session where Claude Code would, and remember it as the run's session. */
function saveSession(rows: unknown[], id = ID) {
  const file = claudeSessionFile(projects(), workDirFor('one'), id)!;
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const note = path.join(dir(), 'runs', 'one', 'r1.claude-session');
  mkdirSync(path.dirname(note), { recursive: true });
  writeFileSync(note, id);
  return { file, note };
}
const userRow = { type: 'user', message: { role: 'user', content: 'do it' } };
const toolUse = (id: string, name: string, input: Record<string, unknown>) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
const toolResult = (id: string) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });

describe('claude run: saves its session', () => {
  it('starts with a session id it wrote down, and deletes the session when the run ends', async () => {
    let sessionSeen = ''; let file = '';
    const f = fakeClaude([(c) => {
      // By now Claude Code would have written its session; the engine has already written the id down.
      sessionSeen = readFileSync(path.join(dir(), 'runs', 'one', 'r1.claude-session'), 'utf8');
      file = claudeSessionFile(projects(), workDirFor('one'), sessionSeen)!;
      mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, '{}\n');
      ok(c);
    }]);
    const end = await engineWith(f)(runOf()).done;
    const a = f.starts[0].args;
    expect(a[a.indexOf('--session-id') + 1]).toBe(sessionSeen);
    expect(a).not.toContain('--no-session-persistence');
    expect(a).not.toContain('--resume');
    expect(end).toEqual({ summary: 'Done.', news: false });
    expect(existsSync(file)).toBe(false);
  });

  it('never saves a session it could not hide: outside the automations folder it starts over as before', async () => {
    const f = fakeClaude([ok]);
    const handle = claudeEngine({ dir: () => path.join(root, 'elsewhere'), workDirFor: (id) => path.join(root, 'elsewhere', 'work', id), projectsDir: projects, spawnClaude: f.spawnClaude, pageDir: async () => null, pagesProgram: async () => 'x' })(runOf());
    await handle.done;
    expect(f.starts[0].args).toContain('--no-session-persistence');
    expect(f.starts[0].args).not.toContain('--session-id');
  });
});

describe('claude run: carrying on after the app closed', () => {
  it('resumes the saved session, asks about the half-done step, and does not start over', async () => {
    saveSession([userRow, toolUse('t1', 'Bash', { command: 'echo done' }), toolResult('t1'), toolUse('t2', 'Bash', { command: 'mail -s hi sam' })]);
    const f = fakeClaude([ok]);
    const asked: any[] = [];
    const handle = engineWith(f)(runOf({ resume: true, ask: async (q) => { asked.push(q); return { allow: false, note: '' }; } }));
    const end = await handle.done;
    const a = f.starts[0].args;
    expect(a[a.indexOf('--resume') + 1]).toBe(ID);
    expect(a).not.toContain('--session-id');
    // Only the step with no result is asked about, in the app's own words.
    expect(asked).toEqual([{ action: 'Run a step again that may have already run', detail: 'Run a command: mail -s hi sam' }]);
    expect(f.starts[0].written[0].message.content).toContain('Carry on from where you stopped');
    expect(f.starts[0].written[0].message.content).toContain('Do not run it again');
    expect(f.starts[0].written[0].message.content).not.toContain('echo done');
    expect(end.startedOver).toBeUndefined();
  });

  it('a yes on the half-done step tells the run to do it again', async () => {
    saveSession([userRow, toolUse('t2', 'Write', { file_path: '/x/y.txt' })]);
    const f = fakeClaude([ok]);
    await engineWith(f)(runOf({ resume: true })).done;
    expect(f.starts[0].written[0].message.content).toContain('The person says to run it again');
  });

  it('with nothing saved, asks before starting over and says "started over"', async () => {
    const f = fakeClaude([ok]);
    const asked: any[] = [];
    const end = await engineWith(f)(runOf({ resume: true, ask: async (q) => { asked.push(q); return { allow: true, note: '' }; } })).done;
    expect(asked).toEqual([{ action: 'Start this run again from the beginning', detail: 'It was cut off when YouCoded closed and may repeat steps it already did.' }]);
    expect(f.starts[0].args).toContain('--session-id');
    expect(end.startedOver).toBe(true);
  });

  it('a saved session Claude Code cannot resume falls back to starting over, with a new session', async () => {
    const { file } = saveSession([userRow]);
    const f = fakeClaude([(c) => { c.err('No conversation found'); c.close(1); }, ok]);
    const asked: any[] = [];
    const end = await engineWith(f)(runOf({ resume: true, ask: async (q) => { asked.push(q); return { allow: true, note: '' }; } })).done;
    expect(f.starts).toHaveLength(2);
    expect(f.starts[0].args).toContain('--resume');
    expect(f.starts[1].args).toContain('--session-id');
    expect(f.starts[1].args[f.starts[1].args.indexOf('--session-id') + 1]).not.toBe(ID);
    expect(f.starts[1].written[0].message.content).toBe('do it');
    expect(asked.map((q) => q.action)).toContain('Start this run again from the beginning');
    expect(end.startedOver).toBe(true);
    expect(existsSync(file)).toBe(false); // the abandoned session is gone
  });

  it('a run whose program died with the app keeps its session for the next start', async () => {
    let file = '';
    const g = fakeClaude([(c) => {
      const sid = readFileSync(path.join(dir(), 'runs', 'one', 'r1.claude-session'), 'utf8');
      file = claudeSessionFile(projects(), workDirFor('one'), sid)!;
      mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, '{}\n');
      c.close(1);
    }]);
    await expect(engineWith(g)(runOf()).done).rejects.toThrow();
    expect(existsSync(file)).toBe(true);
  });
});

describe('saved sessions are read and removed only inside an automation folder', () => {
  it('savedClaudeRun lists steps with no result and ignores a half-written last line', async () => {
    const { file } = saveSession([userRow, toolUse('a', 'Read', { file_path: '/p' }), toolResult('a'), toolUse('b', 'Edit', { file_path: '/q' })]);
    writeFileSync(file, readFileSync(file, 'utf8') + '{"type":"assis');
    expect(await savedClaudeRun(file)).toEqual({ cutOff: [{ tool: 'Edit', input: { file_path: '/q' } }] });
    expect(await savedClaudeRun(path.join(root, 'nope.jsonl'))).toBeNull();
    writeFileSync(file, JSON.stringify({ type: 'system' }) + '\n');
    expect(await savedClaudeRun(file)).toBeNull(); // nothing to continue from
  });

  it('refuses any folder or id that is not an automation session', async () => {
    expect(automationProjectDir(projects(), path.join(root, 'Documents', 'notes'))).toBeNull();
    expect(claudeSessionFile(projects(), workDirFor('one'), '../../settings')).toBeNull();
    // A chat's own session folder is never touched.
    const chat = path.join(projects(), '-home-me-code'); mkdirSync(chat, { recursive: true }); writeFileSync(path.join(chat, `${ID}.jsonl`), '{}');
    await removeClaudeSession(projects(), path.join(root, 'home', 'me', 'code'), ID);
    await removeClaudeJobSessions(projects(), path.join(root, 'home', 'me', 'code'));
    expect(existsSync(path.join(chat, `${ID}.jsonl`))).toBe(true);
  });

  it('isAutomationSlug recognises a run folder on Linux and Windows paths, and nothing else', () => {
    expect(isAutomationSlug('-home-destin--youcoded-automations-work-abc')).toBe(true);
    expect(isAutomationSlug('C--Users-Destin--youcoded-automations-work-abc')).toBe(true);
    expect(isAutomationSlug('-home-destin-youcoded-dev')).toBe(false);
    expect(isAutomationSlug('-home-destin--youcoded-automations')).toBe(false);
  });
});

describe('deleting removes the saved sessions', () => {
  it('deleting an automation deletes all its saved Claude sessions and nothing else', async () => {
    const service = new AutomationsService({ dir, engineFor: () => () => { throw new Error('unused'); }, broadcast: () => {}, claudeProjectsDir: projects });
    await service.store.save(job());
    saveSession([userRow]); saveSession([userRow], ID2);
    const other = claudeSessionFile(projects(), workDirFor('two'), ID)!; mkdirSync(path.dirname(other), { recursive: true }); writeFileSync(other, '{}');
    const chat = path.join(projects(), '-home-me-code'); mkdirSync(chat, { recursive: true }); writeFileSync(path.join(chat, 'keep.jsonl'), '{}');
    await service.remove('one');
    await service.store.whenSaved();
    expect(existsSync(automationProjectDir(projects(), workDirFor('one'))!)).toBe(false);
    expect(existsSync(path.join(dir(), 'runs', 'one'))).toBe(false);
    expect(existsSync(other)).toBe(true); // another automation's session
    expect(readdirSync(chat)).toEqual(['keep.jsonl']);
  });

  it('a run that falls off the newest-50 list takes its saved session with it', async () => {
    const dropped: string[] = [];
    const store = new AutomationStore(dir, { claudeSessionDropped: async (_j, s) => { dropped.push(s); } });
    await store.save(job());
    saveSession([userRow]); // note for run r1
    await store.startRun('one', { id: 'r1', startedAt: 1, outcome: 'done', summary: '', tokens: 0 });
    for (let i = 0; i < 50; i++) await store.startRun('one', { id: `n${i}`, startedAt: 100 + i, outcome: 'done', summary: '', tokens: 0 });
    await store.whenSaved();
    expect(dropped).toEqual([ID]);
    expect(existsSync(path.join(dir(), 'runs', 'one', 'r1.claude-session'))).toBe(false);
  });
});
