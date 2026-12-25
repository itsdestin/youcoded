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
import { automationProjectDir, claudeSessionFile, parseRunNote, removeClaudeJobSessions, removeClaudeSession, savedClaudeRun } from '../src/main/automations/automation-sessions';
import { ccProjectSlug, isAutomationSlug } from '../src/main/slug-encoding';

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

let quitting = false;
beforeEach(() => { quitting = false; });
const engineWith = (f: ReturnType<typeof fakeClaude>) => claudeEngine({
  dir, workDirFor, projectsDir: projects, spawnClaude: f.spawnClaude, pageDir: async () => null, pagesProgram: async () => 'x', isQuitting: () => quitting,
});
const noteFile = () => path.join(dir(), 'runs', 'one', 'r1.claude-session');
const noteOf = () => parseRunNote(readFileSync(noteFile(), 'utf8'))!;
const runOf = (over: Partial<EngineRun> = {}): EngineRun => ({
  runId: 'r1', job: job(), instruction: 'do it', current: () => job(), ask: async () => ({ allow: true, note: '' }), spent: async () => true, ...over,
});
/** Put a saved Claude session where Claude Code would, and remember it as the run's session.
 *  `allowed` = the tool-call ids this app said yes to (absent = the record is missing, so every step is asked about). */
function saveSession(rows: unknown[], opts: { id?: string; resumes?: number; afterRow?: number; allowed?: string[] } = {}) {
  const id = opts.id ?? ID;
  const file = claudeSessionFile(projects(), workDirFor('one'), id)!;
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  mkdirSync(path.dirname(noteFile()), { recursive: true });
  writeFileSync(noteFile(), JSON.stringify({ id, resumes: opts.resumes ?? 0, afterRow: opts.afterRow ?? 0 }));
  if (opts.allowed) writeFileSync(`${noteFile()}.allowed`, opts.allowed.map((x) => `${x}\n`).join(''));
  return { file, note: noteFile() };
}
const userRow = { type: 'user', message: { role: 'user', content: 'do it' } };
const toolUse = (id: string, name: string, input: Record<string, unknown>) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
const toolResult = (id: string) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });

describe('claude run: saves its session', () => {
  // WHY: the session is deleted so a run never shows as a chat, but "Open conversation" still has to show it.
  it('keeps a copy of the conversation beside the run before deleting the session', async () => {
    let file = '';
    const f = fakeClaude([(c) => {
      file = claudeSessionFile(projects(), workDirFor('one'), noteOf().id)!;
      mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, `${JSON.stringify(userRow)}\n`);
      ok(c);
    }]);
    await engineWith(f)(runOf()).done;
    expect(existsSync(file)).toBe(false);
    expect(readFileSync(path.join(dir(), 'runs', 'one', 'r1.claude.jsonl'), 'utf8')).toContain('do it');
  });

  it('starts with a session id it wrote down, and deletes the session when the run ends', async () => {
    let sessionSeen = ''; let file = '';
    const f = fakeClaude([(c) => {
      // By now Claude Code would have written its session; the engine has already written the id down.
      sessionSeen = noteOf().id;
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
    saveSession([userRow, toolUse('t1', 'Bash', { command: 'echo done' }), toolResult('t1'), toolUse('t2', 'Bash', { command: 'mail -s hi sam' })], { allowed: ['t1', 't2'] });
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
    saveSession([userRow, toolUse('t2', 'Write', { file_path: '/x/y.txt' })], { allowed: ['t2'] });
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

  it('a run whose program ended because the app is closing keeps its session for the next start', async () => {
    let file = '';
    const g = fakeClaude([(c) => {
      const sid = noteOf().id;
      file = claudeSessionFile(projects(), workDirFor('one'), sid)!;
      mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, '{}\n');
      quitting = true; // the app began closing, and that is what ended the program
      c.close(1);
    }]);
    await expect(engineWith(g)(runOf()).done).rejects.toThrow();
    expect(existsSync(file)).toBe(true);
    expect(existsSync(noteFile())).toBe(true);
  });
});

describe('saved sessions are read and removed only inside an automation folder', () => {
  it('savedClaudeRun lists steps with no result and ignores a half-written last line', async () => {
    const { file } = saveSession([userRow, toolUse('a', 'Read', { file_path: '/p' }), toolResult('a'), toolUse('b', 'Edit', { file_path: '/q' })]);
    writeFileSync(file, readFileSync(file, 'utf8') + '{"type":"assis');
    expect(await savedClaudeRun(file)).toEqual({ cutOff: [{ id: 'b', tool: 'Edit', input: { file_path: '/q' } }], rows: 4 });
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
    saveSession([userRow]); saveSession([userRow], { id: ID2 });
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

// ---- the reviewer's follow-ups (F1-F6) -------------------------------------------------------------------------

describe('F1: a step cut off once is asked about once, not after every restart', () => {
  it('two restarts in a row: the second asks only about steps cut off after the first pick-up', async () => {
    saveSession([userRow, toolUse('t1', 'Bash', { command: 'mail -s hi sam' })], { allowed: ['t1'] });
    // First restart: asked about t1. The program is then cut off again (app closing) before it finishes.
    const f1 = fakeClaude([(c) => { quitting = true; c.close(1); }]);
    const asked1: any[] = [];
    await expect(engineWith(f1)(runOf({ resume: true, ask: async (q) => { asked1.push(q); return { allow: false, note: '' }; } })).done).rejects.toThrow();
    expect(asked1.map((q) => q.detail)).toEqual(['Run a command: mail -s hi sam']);
    expect(noteOf()).toMatchObject({ resumes: 1, afterRow: 2 });
    // Claude Code never wrote a result for t1; it added the resume message and then did something new, also cut off.
    const file = claudeSessionFile(projects(), workDirFor('one'), ID)!;
    writeFileSync(file, readFileSync(file, 'utf8') + [userRow, toolUse('t2', 'Write', { file_path: '/x' })].map((r) => JSON.stringify(r)).join('\n') + '\n');
    writeFileSync(`${noteFile()}.allowed`, 't1\nt2\n');
    quitting = false;
    const f2 = fakeClaude([ok]);
    const asked2: any[] = [];
    await engineWith(f2)(runOf({ resume: true, ask: async (q) => { asked2.push(q); return { allow: false, note: '' }; } })).done;
    expect(asked2.map((q) => q.detail)).toEqual(['Write a file: /x']); // t1 is not asked about again
    expect(f2.starts[0].written[0].message.content).not.toContain('mail -s hi sam');
  });
});

describe('F2: only steps that changed something and were allowed are asked about', () => {
  it('read-only steps just run again', async () => {
    saveSession([userRow, toolUse('a', 'Read', { file_path: '/p' }), toolUse('b', 'Glob', { pattern: '*' }), toolUse('c', 'Grep', { pattern: 'x' }), toolUse('d', 'TodoWrite', { todos: [] })], { allowed: ['a', 'b', 'c', 'd'] });
    const f = fakeClaude([ok]);
    const asked: any[] = [];
    await engineWith(f)(runOf({ resume: true, ask: async (q) => { asked.push(q); return { allow: true, note: '' }; } })).done;
    expect(asked).toEqual([]);
    expect(f.starts[0].args).toContain('--resume');
  });

  it('a step that never got the app\'s OK never ran, so it is not asked about; an allowed one is', async () => {
    saveSession([userRow, toolUse('waits', 'Bash', { command: 'rm -rf x' }), toolUse('ran', 'Write', { file_path: '/w' })], { allowed: ['ran'] });
    const f = fakeClaude([ok]);
    const asked: any[] = [];
    await engineWith(f)(runOf({ resume: true, ask: async (q) => { asked.push(q); return { allow: false, note: '' }; } })).done;
    expect(asked.map((q) => q.detail)).toEqual(['Write a file: /w']);
  });

  it('with no record of the app\'s answers, every changing step is asked about (never a silent skip)', async () => {
    saveSession([userRow, toolUse('x', 'Bash', { command: 'ls' }), toolUse('y', 'Read', { file_path: '/r' })]);
    const f = fakeClaude([ok]);
    const asked: any[] = [];
    await engineWith(f)(runOf({ resume: true, ask: async (q) => { asked.push(q); return { allow: false, note: '' }; } })).done;
    expect(asked.map((q) => q.detail)).toEqual(['Run a command: ls']);
  });

  it('the engine writes down each step it says yes to, before answering', async () => {
    let seenAllowed = '';
    const f = fakeClaude([async (c) => {
      c.print({ type: 'control_request', request_id: 'q1', request: { subtype: 'can_use_tool', tool_name: 'Glob', input: { pattern: '*' }, tool_use_id: 'toolu_1' } });
      await new Promise((r) => setTimeout(r, 40));
      seenAllowed = readFileSync(`${noteFile()}.allowed`, 'utf8');
      ok(c);
    }]);
    await engineWith(f)(runOf()).done;
    expect(seenAllowed).toBe('toolu_1\n');
  });
});

describe('F3: a run that ends while the app is open deletes its session at once', () => {
  it('failed (program ended on its own) deletes the session and notes', async () => {
    let file = '';
    const f = fakeClaude([(c) => { file = claudeSessionFile(projects(), workDirFor('one'), noteOf().id)!; mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, '{}\n'); c.close(1); }]);
    await expect(engineWith(f)(runOf()).done).rejects.toThrow();
    expect(existsSync(file)).toBe(false);
    expect(existsSync(noteFile())).toBe(false);
    expect(existsSync(`${noteFile()}.allowed`)).toBe(false);
  });

  it('stopped by the person deletes it too', async () => {
    let file = '';
    const f = fakeClaude([(c) => { file = claudeSessionFile(projects(), workDirFor('one'), noteOf().id)!; mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, '{}\n'); }]);
    const handle = engineWith(f)(runOf());
    await expect.poll(() => file).not.toBe('');
    handle.stop();
    await handle.done.catch(() => {});
    expect(existsSync(file)).toBe(false);
  });
});

describe('F4: only a MISSING session starts over; any other failed resume is retried in place', () => {
  const engineFast = (f: ReturnType<typeof fakeClaude>, delays: number[]) => claudeEngine({
    dir, workDirFor, projectsDir: projects, spawnClaude: f.spawnClaude, pageDir: async () => null, pagesProgram: async () => 'x', isQuitting: () => quitting, retryDelaysMs: delays,
  });
  const fail = (message: string) => (c: { err: (t: string) => void; close: (n: number) => void }) => { c.err(message); c.close(1); };

  it('offline twice then back: resumes the same session, asks nothing more, does not start over', async () => {
    saveSession([userRow]);
    const f = fakeClaude([fail('Error: offline'), fail('Error: offline'), ok]);
    const asked: any[] = [];
    const end = await engineFast(f, [1, 1])(runOf({ resume: true, ask: async (q) => { asked.push(q); return { allow: true, note: '' }; } })).done;
    expect(f.starts).toHaveLength(3);
    for (const st of f.starts) expect(st.args[st.args.indexOf('--resume') + 1]).toBe(ID);
    expect(asked).toEqual([]);
    expect(end.startedOver).toBeUndefined();
    expect(existsSync(noteFile())).toBe(false); // finished: cleaned up
  });

  it.each(['Error: offline', '401 authentication_error', 'rate limit reached'])('%s on every try fails with its own words and deletes the session and notes', async (message) => {
    const { file } = saveSession([userRow], { allowed: [] });
    const f = fakeClaude([fail(message), fail(message), fail(message)]);
    const asked: any[] = [];
    await expect(engineFast(f, [1, 1])(runOf({ resume: true, ask: async (q) => { asked.push(q); return { allow: true, note: '' }; } })).done).rejects.toThrow(message);
    expect(f.starts).toHaveLength(3);
    expect(asked).toEqual([]);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(noteFile())).toBe(false);
    expect(existsSync(`${noteFile()}.allowed`)).toBe(false);
  });

  it('the app closing during the wait stops the retries and keeps the session for the next start', async () => {
    const { file } = saveSession([userRow]);
    const f = fakeClaude([(c) => { quitting = true; c.err('Error: offline'); c.close(1); }]);
    await expect(engineFast(f, [1, 1])(runOf({ resume: true })).done).rejects.toThrow('offline');
    expect(f.starts).toHaveLength(1);
    expect(existsSync(file)).toBe(true);
  });
});

describe('F6: a crash loop gives up, and a deleted automation gets no folder back', () => {
  it('after 3 pick-ups the run fails with the existing wording and its session is cleaned up', async () => {
    const { file } = saveSession([userRow], { resumes: 3 });
    const f = fakeClaude([]);
    await expect(engineWith(f)(runOf({ resume: true })).done).rejects.toThrow('Claude Code stopped before finishing (code unknown).');
    expect(f.starts).toHaveLength(0);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(noteFile())).toBe(false);
  });

  it('each pick-up counts', async () => {
    saveSession([userRow]);
    const f = fakeClaude([(c) => { quitting = true; c.close(1); }]);
    await expect(engineWith(f)(runOf({ resume: true, ask: async () => ({ allow: false, note: '' }) })).done).rejects.toThrow();
    expect(noteOf().resumes).toBe(1);
  });

  it('a run of a deleted automation writes no runs/<id> folder', async () => {
    const f = fakeClaude([ok]);
    await engineWith(f)(runOf({ current: () => undefined })).done;
    expect(existsSync(path.join(dir(), 'runs'))).toBe(false);
  });
});

describe('slug rules', () => {
  it('a Windows-style work folder goes through the real slug rule and is still recognised', () => {
    for (const p of ['C:\\Users\\Destin\\.youcoded\\automations\\work\\abc', 'c:/Users/Destin/.youcoded/automations/work/abc']) {
      expect(isAutomationSlug(ccProjectSlug(p)), p).toBe(true);
    }
    expect(isAutomationSlug(ccProjectSlug('C:\\Users\\Destin\\Documents\\automations'))).toBe(false);
  });

  it('a path so long that Claude Code truncates its slug cannot be hidden, so nothing is saved', async () => {
    const longRoot = path.join(root, 'a'.repeat(230));
    const wd = (id: string) => path.join(longRoot, '.youcoded', 'automations', 'work', id);
    expect(isAutomationSlug(ccProjectSlug(wd('one')))).toBe(false); // the marker fell off the end
    expect(automationProjectDir(projects(), wd('one'))).toBeNull();
    const f = fakeClaude([ok]);
    await claudeEngine({ dir: () => path.join(longRoot, '.youcoded', 'automations'), workDirFor: wd, projectsDir: projects, spawnClaude: f.spawnClaude, pageDir: async () => null, pagesProgram: async () => 'x' })(runOf()).done;
    expect(f.starts[0].args).toContain('--no-session-persistence');
    expect(f.starts[0].args).not.toContain('--session-id');
  });
});
