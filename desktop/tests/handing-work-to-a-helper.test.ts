// The assistant's Task tool: how a chat hands work to a helper (specialist), what it refuses, what it asks the
// person to approve, and how it manages a helper it already started. Drives the REAL createTaskTool against a
// fake host (reserve/release/spawn) so task.ts's own gating, release-in-finally and model resolution is what runs.
// The host side of helper runs is covered by native-host-helper-runs / native-host-helper-usage.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs'; import * as os from 'os'; import * as path from 'path';
import { asSchema } from 'ai';
import { createTaskTool } from '../src/main/harness/tools/task';
import type { ToolContext } from '../src/main/harness/tools/types';
import { SPECIALIST_SPAWN_BUDGET_PER_SESSION, HOSTED_MAX_CONCURRENT_SPECIALISTS } from '../src/main/harness/specialists/limits';
import { DelegatedModels } from '../src/main/harness/specialists/delegated-models';
import { NativeHome } from '../src/main/native-home';
import { NativeSessionHost } from '../src/main/harness/native-session-host';
import { SessionStore } from '../src/main/harness/session-store';
import { SpecialistCatalog } from '../src/main/harness/specialists/catalog';
import { resolveSpecialist as resolveRealSpecialist, type SpecialistDefinition, type SpecialistRoster } from '../src/main/harness/specialists/registry';
import { ruleMatches } from '../src/shared/subject-glob';
import type { PermissionRule } from '../src/shared/permission-types';
import type { CatalogModel, ModelBinding } from '../src/shared/provider-types';

// Resolve the fixture the way permissionSubject does (Windows puts '/proj' on the current drive).
const dirKey = (workDir: string, sessionCwd?: string): string =>
  path.resolve(sessionCwd ?? process.cwd(), workDir).replace(/\\/g, '/');

// WHY the cast: the host's specialist services have ~10 members and each test wires only what its path calls.
type Specialists = NonNullable<NonNullable<ToolContext['services']>['specialists']>;
const asSpecialists = (partial: Record<string, unknown>): Specialists => partial as unknown as Specialists;

const PARENT: ModelBinding = { providerId: 'openrouter', modelId: 'parent-model' };
const AUTO_BUDGET: ModelBinding = { providerId: 'openrouter', modelId: 'deepseek/deepseek-v4-flash-0731' };
const AUTO_CATALOG: CatalogModel[] = [
  { id: AUTO_BUDGET.modelId, providerId: 'openrouter', label: 'DeepSeek' },
  { id: 'moonshotai/kimi-k3', providerId: 'openrouter', label: 'Kimi K3' },
  { id: 'gpt-5', providerId: 'openai', label: 'GPT-5' },
];
const BRIEF = 'a'.repeat(50);

let tmpDirs: string[] = [];
const tmp = (p: string) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); tmpDirs.push(d); return d; };
afterEach(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); tmpDirs = []; });

async function designatedWith(entries: Partial<Record<'budget' | 'frontier', ModelBinding>>) {
  const designated = new DelegatedModels(new NativeHome(tmp('task-designated-')));
  if (entries.budget) await designated.set('budget', entries.budget);
  if (entries.frontier) await designated.set('frontier', entries.frontier);
  return designated;
}

interface Rig {
  spawn: ReturnType<typeof vi.fn>; spawnBackground: ReturnType<typeof vi.fn>; release: ReturnType<typeof vi.fn>;
  reserve: ReturnType<typeof vi.fn>; budgetSpent: ReturnType<typeof vi.fn>;
  steer: ReturnType<typeof vi.fn>; interrupt: ReturnType<typeof vi.fn>; resume: ReturnType<typeof vi.fn>;
  token: { parentId: string; writer: boolean };
  tool: ReturnType<typeof createTaskTool>;
  run(args: Record<string, unknown>): Promise<{ text: string; isError?: boolean }>;
}
interface RigOpts {
  slotFree?: boolean; writerBusy?: boolean; budgetOk?: boolean; roster?: SpecialistRoster; sessionCwd?: string;
  spawn?: (...a: any[]) => any; spawnBackground?: (...a: any[]) => any;
  steer?: (...a: any[]) => any; interrupt?: (...a: any[]) => any; resume?: (...a: any[]) => any;
  binding?: ModelBinding | null; models?: { designated: DelegatedModels; catalog: () => Promise<CatalogModel[] | null> } | null;
  listStatus?: string | null; noServices?: boolean;
}
// One setup for every scenario: a fake host that answers in the same shapes the real one does.
async function rig(opts: RigOpts = {}): Promise<Rig> {
  const tool = createTaskTool(opts.roster, opts.sessionCwd);
  const release = vi.fn(); const budgetSpent = vi.fn();
  const spawn = vi.fn(opts.spawn ?? (async () => ({ childId: 'child-1', report: 'the report' })));
  const spawnBackground = vi.fn(opts.spawnBackground ?? (async () => ({ childId: 'child-9', title: 'Rusty the Explorer' })));
  const steer = vi.fn(opts.steer ?? (() => ({ status: 'not-yours' })));
  const interrupt = vi.fn(opts.interrupt ?? (() => ({ status: 'not-yours' })));
  const resume = vi.fn(opts.resume ?? (async () => ({ status: 'not-yours' })));
  const token = { parentId: 'parent-1', writer: false };
  const reserve = vi.fn((parentId: string, o: { writer: boolean }) => {
    if (o.writer && opts.writerBusy) return { ok: false, reason: 'writer-busy' } as const;
    if (opts.slotFree === false) return { ok: false, reason: 'at-capacity', max: HOSTED_MAX_CONCURRENT_SPECIALISTS } as const;
    return { ok: true, token: { parentId, writer: o.writer } } as const;
  });
  const designated = await designatedWith({});
  const ctx: ToolContext = {
    sessionId: 'parent-1', cwd: '/work', signal: new AbortController().signal, readRegistry: new Map(), todos: [], toolCallId: 'tc-1',
    ...(opts.binding === null ? {} : { binding: opts.binding ?? PARENT }),
    services: opts.noServices ? undefined : {
      specialists: asSpecialists({
        reserve, release, spawn, spawnBackground, steerSpecialist: steer, interruptSpecialist: interrupt, resumeSpecialist: resume,
        trySpendSpawnBudget: () => { budgetSpent(); return opts.budgetOk !== false; },
        listStatus: () => opts.listStatus ?? null,
      }),
      ...(opts.models === null ? {} : { models: opts.models ?? { designated, catalog: async () => AUTO_CATALOG } }),
    },
  };
  return {
    spawn, spawnBackground, release, reserve, budgetSpent, steer, interrupt, resume, token, tool,
    run: (args) => tool.execute({ description: 'find the bug', prompt: BRIEF, work_dir: '.', agent: 'explorer', ...args } as any, ctx),
  };
}

const defOf = (over: Partial<SpecialistDefinition> = {}): SpecialistDefinition => ({
  id: 'docs-writer', displayName: 'Docs Writer', description: 'Writes and edits project docs.',
  systemPrompt: 'Write docs.', allowedTools: ['Read', 'Write'], charter: 'read-write', reportBudgetTokens: 500,
  source: 'claude-code', grantScope: 'project', fingerprint: 'aaaaaaaaaaaa', ...over,
});
const rosterOf = (...ds: SpecialistDefinition[]): SpecialistRoster =>
  ({ list: () => ds, resolve: (id) => ds.find((d) => d.id === id) });
const grantFor = (subject: string): PermissionRule => ({ tool: 'Task', pattern: subject, action: 'allow', match: 'exact' });

describe('starting a helper', () => {
  it('reserves a slot, spends a launch, spawns with the work folder, brief and model record, hands back the report and releases once', async () => {
    const r = await rig();
    const out = await r.run({ agent: 'worker', work_dir: 'src' });
    expect(out).toEqual({ text: 'the report' });
    expect(r.reserve).toHaveBeenCalledWith('parent-1', { writer: true });   // worker edits files
    expect(r.budgetSpent).toHaveBeenCalledTimes(1);
    expect(r.spawn).toHaveBeenCalledWith('parent-1', expect.objectContaining({
      workDir: 'src', prompt: BRIEF, description: 'find the bug', parentToolCallId: 'tc-1',
      specialist: expect.objectContaining({ id: 'worker' }), token: expect.objectContaining({ parentId: 'parent-1', writer: true }),
      binding: AUTO_BUDGET,
      // WHY: the ledger needs what actually ran; omitting model means the safe automatic budget tier.
      model: { label: AUTO_BUDGET.modelId, via: 'budget', fallback: false },
    }));
    expect(r.release).toHaveBeenCalledTimes(1);
  });

  it('a read-only helper still starts while a writer is busy; a second writer is turned away with advice to wait', async () => {
    const r = await rig({ writerBusy: true });
    expect((await r.run({ agent: 'explorer' })).isError).toBeFalsy();
    const refused = await r.run({ agent: 'worker' });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/another specialist with write access is running/i);
    expect(r.spawn).toHaveBeenCalledTimes(1);
  });

  it('a full house names the real ceiling, and does not use up the conversation\'s launch budget', async () => {
    const r = await rig({ slotFree: false });
    const out = await r.run({});
    expect(out.isError).toBe(true);
    expect(out.text).toContain(`max ${HOSTED_MAX_CONCURRENT_SPECIALISTS}`);
    expect(out.text).toMatch(/wait/i);
    expect(r.budgetSpent).not.toHaveBeenCalled();   // a refusal that launched nothing must not burn a launch
    expect(r.spawn).not.toHaveBeenCalled();
  });

  it('an exhausted launch budget refuses, names the budget and gives the slot back', async () => {
    const r = await rig({ budgetOk: false });
    const out = await r.run({});
    expect(out.isError).toBe(true);
    expect(out.text).toContain(String(SPECIALIST_SPAWN_BUDGET_PER_SESSION));
    expect(out.text).toMatch(/fresh conversation/i);
    expect(r.release).toHaveBeenCalledTimes(1);
    expect(r.spawn).not.toHaveBeenCalled();
  });

  it.each([
    ['a spawn that throws', { spawn: async () => { throw new Error('child-9 exploded'); } }],
  ])('%s becomes an error naming the real cause, and the slot is still released', async (_n, o) => {
    const r = await rig(o);
    const out = await r.run({});
    expect(out.isError).toBe(true);
    expect(out.text).toMatch(/child-9 exploded/);
    expect(r.release).toHaveBeenCalledWith(expect.objectContaining({ parentId: 'parent-1' }));
  });

  it('list: true answers with the host status (or a plain "nothing running") and never spawns', async () => {
    const r1 = await rig({ listStatus: 'Nadia (explorer): running' });
    const noArgs = { description: undefined, prompt: undefined, work_dir: undefined, agent: undefined, list: true };
    expect((await r1.run(noArgs)).text).toBe('Nadia (explorer): running');
    const r2 = await rig({ listStatus: null });
    const none = await r2.run(noArgs);
    expect(none.isError).toBeFalsy();
    expect(none.text).toMatch(/no specialists/i);
    expect(r1.spawn).not.toHaveBeenCalled();
  });
});

describe('background helpers', () => {
  it('launches through spawnBackground with the same resolved model, returns the task id and leaves the slot to the detached run', async () => {
    const r = await rig();
    const out = await r.run({ background: true });
    expect(r.spawn).not.toHaveBeenCalled();
    expect(r.spawnBackground).toHaveBeenCalledWith('parent-1', expect.objectContaining({
      description: 'find the bug', workDir: '.', binding: AUTO_BUDGET, specialist: expect.objectContaining({ id: 'explorer' }),
      token: expect.objectContaining({ parentId: 'parent-1' }),
      model: expect.objectContaining({ via: 'budget' }),
    }));
    expect(out.isError).toBeFalsy();
    expect(out.text).toMatch(/task_id: child-9/);
    expect(out.text).toContain('Rusty the Explorer');   // names who started
    expect(out.text).toMatch(/working in the background/);
    expect(out.text).toMatch(/do not wait, poll|end your turn/);   // the ack tells the model not to poll
    expect(r.release).not.toHaveBeenCalled();
  });

  it('a launch that throws releases the slot (ownership never moved) and relays the real reason', async () => {
    const r = await rig({ spawnBackground: async () => { throw new Error('createChild blew up'); } });
    const out = await r.run({ background: true });
    expect(out.isError).toBe(true);
    expect(out.text).toMatch(/createChild blew up/);
    expect(r.release).toHaveBeenCalledTimes(1);
  });
});

describe('what the Task tool refuses before spawning anything', () => {
  const spawnedNothing = (r: Rig) => { expect(r.spawn).not.toHaveBeenCalled(); expect(r.spawnBackground).not.toHaveBeenCalled(); expect(r.reserve).not.toHaveBeenCalled(); };

  it.each<[string, Record<string, unknown>, RegExp]>([
    ['an unknown specialist, naming the available ones', { agent: 'wizard' }, /unknown specialist.*explorer/is],
    ['a missing field when starting new', { description: undefined }, /needs "agent", "work_dir", "description", and "prompt"/],
    ['a missing prompt when starting new', { prompt: undefined }, /needs/],
    ['a missing work folder when starting new', { work_dir: undefined }, /needs/],
    ['a one-line prompt', { prompt: 'do the thing' }, /self-contained brief/i],
    ['a prompt padded with spaces to look long', { prompt: `   short   ${' '.repeat(60)}` }, /self-contained brief/i],
    ['a template marker clearing the length floor', { prompt: '{{TASK_DESCRIPTION_GOES_HERE_PLEASE_FILL}}' }, /placeholder/i],
    ['an angle-bracket marker', { prompt: '<placeholder text goes right here please>' }, /placeholder/i],
    ['a run of x', { prompt: 'x'.repeat(45) }, /placeholder/i],
    ['"task 111..."', { prompt: `task ${'1'.repeat(40)}` }, /placeholder/i],
    ['a placeholder surrounded by whitespace', { prompt: `  ${'x'.repeat(45)}  ` }, /placeholder/i],
    ['a malformed model id', { model: 'budget}},{' }, /model/],
  ])('refuses %s', async (_name, args, text) => {
    const r = await rig();
    let out: { text: string; isError?: boolean };
    try { out = await r.run(args); } catch (e) { out = { text: String(e), isError: true }; }
    expect(out.isError).toBe(true);
    expect(out.text).toMatch(text);
    spawnedNothing(r);
  });

  it('a real ~45-character sentence is not mistaken for a placeholder', async () => {
    const r = await rig();
    // WHY the second: a marker word INSIDE a real sentence must not trip the whole-prompt placeholder check.
    for (const prompt of ['Find every call site of parseConfig() in src/.', 'Check the xxx handler in src/ and report which tests cover it.']) {
      expect((await r.run({ prompt })).isError).toBeFalsy();
    }
    expect(r.spawn).toHaveBeenCalledTimes(2);
  });

  it('a foreign-looking schema field is rejected (strict) and the model field enforces its shape', () => {
    const tool = createTaskTool();
    const schema = tool.inputSchema as any;
    expect(schema.safeParse({ agent: 'explorer', bogus: 1 }).success).toBe(false);
    expect(schema.safeParse({ model: 'budget}},{' }).success).toBe(false);
    expect(schema.safeParse({ model: 'openai/gpt-5:free' }).success).toBe(true);
  });

  it.each<[string, RigOpts, RegExp]>([
    ['no host services', { noServices: true }, /no specialist services/i],
    ['no model binding', { binding: null }, /no model binding/i],
    ['no model catalog', { models: null }, /no model catalog/i],
  ])('names a wiring gap plainly: %s', async (_n, o, re) => {
    const r = await rig(o);
    const out = await r.run({});
    expect(out.isError).toBe(true);
    expect(out.text).toMatch(re);
    spawnedNothing(r);
  });

  it('with no services wired even a task_id call says so, before touching anything', async () => {
    const r = await rig({ noServices: true });
    expect((await r.run({ task_id: 'c', interrupt: true })).text).toMatch(/no specialist services/i);
  });
});

describe('choosing the helper\'s model', () => {
  const run = async (args: Record<string, unknown>, o: RigOpts = {}) => {
    const r = await rig(o);
    return { r, out: await r.run(args) };
  };

  it('"budget" with a saved choice uses it without fetching the catalog', async () => {
    const budget: ModelBinding = { providerId: 'openrouter', modelId: 'cheap-model' };
    const catalog = vi.fn(async () => null);
    const { r, out } = await run({ model: 'budget' }, { models: { designated: await designatedWith({ budget }), catalog } });
    expect(out.isError).toBeFalsy();
    expect(catalog).not.toHaveBeenCalled();   // a saved override is authoritative: no network wait
    expect(r.spawn).toHaveBeenCalledWith('parent-1', expect.objectContaining({
      binding: budget, model: { label: 'cheap-model', via: 'budget', fallback: false },
    }));
  });

  it.each([
    ['unsaved "frontier" resolves to the curated model in the live catalog', { model: 'frontier' }, 'moonshotai/kimi-k3', 'frontier'],
    ['a specific id present in the catalog is used as named', { model: 'gpt-5' }, 'gpt-5', 'named'],
    ['"parent" deliberately uses the conversation\'s own model', { model: 'parent' }, 'parent-model', 'parent'],
  ])('%s', async (_n, args, modelId, via) => {
    const { r, out } = await run(args);
    expect(out.isError).toBeFalsy();
    expect(r.spawn).toHaveBeenCalledWith('parent-1', expect.objectContaining({ model: { label: modelId, via, fallback: false } }));
    if (via === 'parent') expect(r.spawn.mock.calls[0][1].binding).toBeUndefined();   // inherits, nothing resolved
    if (via === 'named') expect(r.spawn.mock.calls[0][1].binding).toEqual({ providerId: 'openai', modelId: 'gpt-5' });
  });

  it('a curated default that only exists under another provider is not used', async () => {
    const { r, out } = await run({}, { models: { designated: await designatedWith({}), catalog: async () => [{ id: AUTO_BUDGET.modelId, providerId: 'someone-else', label: 'x' }] } });
    expect(out.isError).toBe(true);
    expect(r.spawn).not.toHaveBeenCalled();
  });

  it('refuses rather than substitutes when the model cannot be confirmed', async () => {
    for (const [args, re] of [
      [{ model: 'frontier' }, /unavailable/i],
      [{ model: 'totally-made-up-model' }, /not an available model/],
    ] as const) {
      const { r, out } = await run(args, { models: { designated: await designatedWith({}), catalog: async () => [] } });
      expect(out.isError).toBe(true);
      expect(out.text).toMatch(re);
      // WHY: an escaped throw is caught by the tool wrapper and reads "Task failed: ..."; a real refusal is the model-facing message itself.
      expect(out.text).not.toMatch(/^Task failed/);
      expect(r.spawn).not.toHaveBeenCalled();
      expect(r.reserve).not.toHaveBeenCalled();   // refused before a slot is taken
    }
  });
});

describe('what the person is asked to approve (consent key)', () => {
  const subject = (tool: ReturnType<typeof createTaskTool>, agent: string, work_dir?: string) =>
    tool.permissionSubject!({ agent, work_dir, description: 'd', prompt: 'p' } as any);

  it('built-ins are keyed by charter and folder; an unknown name or a missing folder falls back safely', () => {
    const tool = createTaskTool();
    expect(subject(tool, 'explorer', '/proj')).toBe(`read-only:${dirKey('/proj')}`);
    expect(subject(tool, 'worker', '/proj')).toBe(`read-write:${dirKey('/proj')}`);   // a read-only grant never covers a writer
    expect(subject(tool, 'wizard', '/proj')).toBe(dirKey('/proj'));
    expect(subject(tool, 'explorer', undefined)).toBeUndefined();   // task_id calls carry no folder: tool-name matching only
  });

  it('"." and the absolute spelling of one folder are one key, resolved against the SESSION folder, not the app\'s', () => {
    const tool = createTaskTool();
    expect(subject(tool, 'explorer', '.')).toBe(subject(tool, 'explorer', process.cwd()));
    const sess = createTaskTool(undefined, '/sess/root');
    expect(subject(sess, 'explorer', 'sub')).toBe(`read-only:${dirKey('sub', '/sess/root')}`);
    expect(subject(sess, 'explorer', '/elsewhere')).toBe(`read-only:${dirKey('/elsewhere')}`);
    // Two projects both hiring with "." must not share a grant.
    const inA = subject(createTaskTool(undefined, '/work/projA'), 'explorer', '.')!;
    const inB = subject(createTaskTool(undefined, '/work/projB'), 'explorer', '.')!;
    expect(inA).not.toBe(inB);
    expect(ruleMatches(grantFor(inA), inA)).toBe(true);
    expect(ruleMatches(grantFor(inA), inB)).toBe(false);
  });

  it('keeps the real casing of the folder even on Windows (the key is shown back to the person)', () => {
    const real = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      const s = subject(createTaskTool(), 'wizard', '/Proj/MixedCase')!;
      expect(s).toContain('MixedCase');
    } finally { Object.defineProperty(process, 'platform', { value: real, configurable: true }); }
  });

  it('how far an "Always allow" reaches follows where the helper\'s file lives, and editing the file revokes it', () => {
    const user = (fp = 'aaaa11112222') => createTaskTool(rosterOf(defOf({ id: 'code-reviewer', grantScope: 'user', fingerprint: fp })));
    const proj = (fp = 'dddd33334444') => createTaskTool(rosterOf(defOf({ id: 'code-reviewer', grantScope: 'project', fingerprint: fp })));
    const inX = subject(user(), 'code-reviewer', '/repoX')!;
    // user-folder helper: no folder in the key, one grant covers every project
    expect(inX).toBe(subject(user(), 'code-reviewer', '/repoY'));
    expect(ruleMatches(grantFor(inX), subject(user(), 'code-reviewer', '/repoY')!)).toBe(true);
    // project helper: pinned to the repo it was approved in
    const pX = subject(proj(), 'code-reviewer', '/repoX')!; const pY = subject(proj(), 'code-reviewer', '/repoY')!;
    expect(ruleMatches(grantFor(pX), pY)).toBe(false);
    // changed file contents change the key, so the old grant stops matching
    expect(ruleMatches(grantFor(inX), subject(user('bbbb33334444'), 'code-reviewer', '/repoX')!)).toBe(false);
    // user and project helpers of one id never cover each other
    expect(ruleMatches(grantFor(inX), pX)).toBe(false);
    expect(ruleMatches(grantFor(pX), inX)).toBe(false);
    // a definition with no fingerprint is separated from any real one
    const bare = createTaskTool(rosterOf(defOf({ grantScope: 'user', fingerprint: undefined })));
    expect(subject(bare, 'docs-writer', '/p')).toBe('read-write:file:docs-writer@unverified');
  });

  it('a remembered grant for the built-in Worker does not cover a repo-shipped helper at the same path', () => {
    const builtin = resolveRealSpecialist('worker')!;
    const filed = defOf({ id: 'repo-worker', allowedTools: ['Read', 'Write', 'Bash'], fingerprint: 'bbbbbbbbbbbb' });
    const tool = createTaskTool(rosterOf(builtin, filed));
    const b = subject(tool, 'worker', '/proj')!; const f = subject(tool, 'repo-worker', '/proj')!;
    expect(b).toBe(`read-write:${dirKey('/proj')}`);
    expect(f).toBe(`read-write:${dirKey('/proj')}:file:repo-worker@bbbbbbbbbbbb`);
    expect(ruleMatches(grantFor(b), b)).toBe(true);
    expect(ruleMatches(grantFor(b), f)).toBe(false);
  });

  it('looks each helper up once per turn: the approved definition is the very one that is spawned', async () => {
    const handedOut: SpecialistDefinition[] = [];
    const resolve = vi.fn((id: string) => { if (id !== 'docs-writer') return undefined; const c = defOf(); handedOut.push(c); return c; });
    const roster: SpecialistRoster = { list: () => [defOf()], resolve };
    const spawned = vi.fn(async () => ({ childId: 'c', report: 'ok' }));
    const r = await rig({ roster, spawn: spawned });
    const args = { agent: 'docs-writer', work_dir: '/proj', description: 'd', prompt: BRIEF, model: 'parent' };
    expect(r.tool.permissionSubject!(args as any)).toContain('docs-writer@aaaaaaaaaaaa');   // what the person approves
    await r.run({ agent: 'docs-writer', model: 'parent' });
    expect(resolve).toHaveBeenCalledTimes(1);   // approval and spawn share one lookup
    expect((spawned.mock.calls as any[][])[0][1].specialist).toBe(handedOut[0]);
    // within ONE tool instance: subject then execute share a single lookup, new ids get their own
    resolve.mockClear();
    const same = createTaskTool(roster);
    same.permissionSubject!(args as any);
    same.permissionSubject!({ ...args, agent: 'nobody' } as any);
    same.permissionSubject!({ ...args, agent: 'nobody' } as any);
    expect(resolve.mock.calls.map((c) => c[0])).toEqual(['docs-writer', 'nobody']);
    // a NEW tool (next turn) looks up again, so an edited file takes effect then
    createTaskTool(roster).permissionSubject!(args as any);
    expect(resolve).toHaveBeenCalledTimes(3);
  });
});

describe('what the model reads about the tool', () => {
  it('names each built-in helper\'s tools and who has a shell, and says when NOT to delegate', () => {
    const tool = createTaskTool();
    const d = tool.description;
    expect(d).toMatch(/explorer \(read-only; tools: Read, Glob, Grep, WebFetch, WebSearch.*no shell\)/);
    expect(d).toMatch(/reviewer \(read-only; tools: Read, Glob, Grep.*no shell\)/);
    expect(d).toMatch(/worker \(can edit files and run commands; tools: .*Bash/);
    expect(d).toMatch(/Only the worker can run shell commands/);
    expect(tool.shortDescription).toMatch(/worker \(can edit files and run commands\)/);
    expect(tool.shortDescription).toMatch(/explorer \(read-only, no shell\)/);
    // the doctrine and the limits (these shape the model's behaviour)
    expect(d).toMatch(/faster done yourself/i);
    expect(d).toContain(String(SPECIALIST_SPAWN_BUDGET_PER_SESSION));
    expect(d).toContain(String(HOSTED_MAX_CONCURRENT_SPECIALISTS));
    expect(d).toMatch(/task_id/);
    expect(d).not.toContain('<specialists-status>');
    expect((tool.inputSchema as any).shape.list.description).toMatch(/never in a loop/);
  });

  it('describes the roster it was given, not the built-ins, in description, schema and short description', () => {
    const tool = createTaskTool(rosterOf(defOf({ grantScope: 'user' })));
    expect(tool.description).toContain('Writes and edits project docs.');
    expect(tool.description).not.toContain('explorer');
    const agentField = (tool.inputSchema as any).shape.agent.description as string;
    expect(agentField).toContain('docs-writer');
    expect(agentField).not.toContain('explorer');
    expect(tool.shortDescription).toContain('docs-writer');
    expect(tool.shortDescription).not.toContain('explorer');
    expect(tool.description).toMatch(/Only the docs-writer can run shell|None of your specialists can run shell/);
  });

  it('says which helpers can run commands when several or none can', () => {
    const sh = (id: string) => defOf({ id, allowedTools: ['Read', 'Bash'] });
    expect(createTaskTool(rosterOf(sh('a'), sh('b'))).description).toMatch(/Only a, b can run shell commands/);
    expect(createTaskTool(rosterOf(defOf())).description).toMatch(/None of your specialists can run shell/);
  });

  it('an unknown agent is refused naming the injected roster\'s ids only', async () => {
    const r = await rig({ roster: rosterOf(defOf()) });
    const out = await r.run({ agent: 'wizard' });
    expect(out.text).toContain('docs-writer');
    expect(out.text).not.toContain('explorer');
  });
});

describe('the tool bytes sent ahead of every request stay stable', () => {
  let homeRoot: string; let claudeUserDir: string; let cwd: string;
  const personal = (id: string) => `---\ndescription: Specialist ${id}.\nid: ${id}\n---\nDo ${id} things.\n`;
  const wire = (c: SpecialistCatalog) => {
    const t = createTaskTool(c.roster(cwd), cwd);
    return JSON.stringify({ d: t.description, s: t.shortDescription, schema: asSchema(t.inputSchema).jsonSchema });
  };
  beforeEach(() => {
    homeRoot = tmp('yc-taskpin-home-'); claudeUserDir = tmp('yc-taskpin-ccuser-'); cwd = tmp('yc-taskpin-cwd-');
    const dir = path.join(homeRoot, '.youcoded', 'specialists');
    fs.mkdirSync(dir, { recursive: true });
    // Written out of alphabetical order on purpose: the roster must not depend on directory order.
    fs.writeFileSync(path.join(dir, 'zeta-helper.md'), personal('zeta-helper'));
    fs.writeFileSync(path.join(dir, 'alpha-helper.md'), personal('alpha-helper'));
  });

  it('a catalog reload with no change is byte-identical, and a real change is not (so the first claim is not vacuous)', async () => {
    const catalog = new SpecialistCatalog({ home: new NativeHome(homeRoot), claudeUserDir });
    await catalog.ensureFresh(cwd);
    const before = wire(catalog);
    expect(before.indexOf('alpha-helper')).toBeLessThan(before.indexOf('zeta-helper'));
    await catalog.reload(cwd); await catalog.reload(cwd);
    expect(wire(catalog)).toBe(before);   // a changed byte here would re-bill the whole conversation once
    fs.writeFileSync(path.join(homeRoot, '.youcoded', 'specialists', 'new-hire.md'), personal('new-hire'));
    await catalog.reload(cwd);
    expect(wire(catalog)).toContain('new-hire');
    expect(wire(catalog)).not.toBe(before);
  });
});

describe('managing a helper already started (task_id)', () => {
  it('steers a running helper and names who got it', async () => {
    const r = await rig({ steer: () => ({ status: 'ok', title: 'Rusty the Explorer' }) });
    const out = await r.run({ task_id: 'child-1', prompt: '  focus on auth.ts instead \n', agent: undefined, work_dir: undefined, description: undefined });
    expect(r.steer).toHaveBeenCalledWith('parent-1', 'child-1', 'focus on auth.ts instead');   // sent trimmed
    expect(out.isError).toBeFalsy();
    expect(out.text).toMatch(/Steer delivered to Rusty the Explorer/);
    expect(r.reserve).not.toHaveBeenCalled();
  });

  it('needs a prompt to steer or resume; interrupt does not', async () => {
    const r = await rig({ interrupt: () => ({ status: 'ok', title: 'Rusty', description: 'Find the auth bug' }) });
    const noPrompt = await r.run({ task_id: 'child-1', prompt: '   ' });
    expect(noPrompt.isError).toBe(true);
    expect(noPrompt.text).toMatch(/needs "prompt"/);
    expect(r.steer).not.toHaveBeenCalled();
    const done = await r.run({ task_id: 'child-1', interrupt: true, prompt: undefined });
    expect(done.isError).toBeFalsy();
    expect(done.text).toMatch(/Interrupted Rusty.*Find the auth bug/);
    expect(r.interrupt).toHaveBeenCalledWith('parent-1', 'child-1');
  });

  it('interrupting a finished helper explains there is nothing to interrupt and how to resume', async () => {
    const r = await rig({ interrupt: () => ({ status: 'not-running', agentType: 'explorer' }) });
    const out = await r.run({ task_id: 'child-1', interrupt: true });
    expect(out.isError).toBe(true);
    expect(out.text).toMatch(/not currently running/);
    expect(out.text).toMatch(/resume/);
  });

  it('resumes a finished read-only helper in the foreground: the new report is the result and the slot is released', async () => {
    const r = await rig({ steer: () => ({ status: 'not-running', agentType: 'explorer' }), resume: async () => ({ status: 'ok', childId: 'child-1', report: 'the resumed report' }) });
    const out = await r.run({ task_id: 'child-1', prompt: 'continue from where you left off' });
    expect(r.reserve).toHaveBeenCalledWith('parent-1', { writer: false });
    expect(r.resume).toHaveBeenCalledWith('parent-1', expect.objectContaining({
      childId: 'child-1', prompt: 'continue from where you left off', background: false, parentToolCallId: 'tc-1', reservation: expect.anything(),
    }));
    expect(out).toEqual({ text: 'the resumed report' });
    expect(r.release).toHaveBeenCalledTimes(1);
  });

  it('resumes a finished writer in the background: re-takes the writer lock and does not release it here', async () => {
    const r = await rig({ steer: () => ({ status: 'not-running', agentType: 'worker' }), resume: async () => ({ status: 'ok-background', childId: 'child-1', title: 'Wren the Worker' }) });
    const out = await r.run({ task_id: 'child-1', prompt: 'pick up the refactor', background: true });
    expect(r.reserve).toHaveBeenCalledWith('parent-1', { writer: true });
    expect(r.resume).toHaveBeenCalledWith('parent-1', expect.objectContaining({ background: true }));
    expect(out.text).toMatch(/Wren the Worker \(worker\) is now working in the background/);
    expect(out.text).toMatch(/task_id: child-1/);
    expect(r.release).not.toHaveBeenCalled();
  });

  it('a resume that cannot reserve is refused like a new launch; a role no longer in the roster is refused', async () => {
    const busy = await rig({ steer: () => ({ status: 'not-running', agentType: 'worker' }), writerBusy: true });
    const a = await busy.run({ task_id: 'c', prompt: 'continue please' });
    expect(a.isError).toBe(true);
    expect(a.text).toMatch(/write access/i);
    expect(busy.resume).not.toHaveBeenCalled();
    const gone = await rig({ steer: () => ({ status: 'not-running', agentType: 'retired-role' }) });
    const b = await gone.run({ task_id: 'c', prompt: 'continue please' });
    expect(b.isError).toBe(true);
    expect(b.text).toMatch(/no longer available/);
    expect(gone.reserve).not.toHaveBeenCalled();
  });

  // Each row: what the host answers to the resume, in each mode. Foreground releases in finally; background releases per refusal.
  it.each([
    ['still-running', { status: 'still-running' }, /started running again/],
    ['not-yours', { status: 'not-yours' }, /does not belong to a specialist of this session/],
    ['definition-changed', { status: 'definition-changed', agentType: 'docs-writer' }, /"docs-writer".*changed since this specialist was hired.*never approved.*no task_id/s],
  ])('a %s answer to a resume is an error and gives the slot back, in both modes', async (_n, answer, re) => {
    for (const background of [false, true]) {
      const r = await rig({ roster: rosterOf(defOf()), steer: () => ({ status: 'not-running', agentType: 'docs-writer' }), resume: async () => answer });
      const out = await r.run({ task_id: 'child-1', prompt: 'continue please', background });
      expect(out.isError).toBe(true);
      expect(out.text).toMatch(re);
      expect(out.text).not.toMatch(/working in the background/);   // a refusal must not read as "it started"
      expect(r.reserve).toHaveBeenCalledWith('parent-1', { writer: true });   // docs-writer is read-write
      expect(r.release).toHaveBeenCalledWith(expect.objectContaining({ writer: true }));
    }
  });

  it('a resume that throws relays the real reason and releases the slot (foreground and background)', async () => {
    for (const background of [false, true]) {
      const r = await rig({ steer: () => ({ status: 'not-running', agentType: 'explorer' }), resume: async () => { throw new Error('transcript missing'); } });
      const out = await r.run({ task_id: 'child-1', prompt: 'continue please', background });
      expect(out.isError).toBe(true);
      expect(out.text).toMatch(/transcript missing/);
      expect(r.release).toHaveBeenCalledTimes(1);
    }
  });

  it('a task_id that never existed gets the same refusal as one owned by another conversation (own helpers only)', async () => {
    const r = await rig();
    const ghost = await r.run({ task_id: 'ghost', prompt: 'hello there' });
    const interrupt = await r.run({ task_id: 'ghost', interrupt: true });
    for (const o of [ghost, interrupt]) { expect(o.isError).toBe(true); expect(o.text).toMatch(/does not belong to a specialist of this session/); }

    // Real host: a sibling conversation cannot manage this one's helper, and cannot tell it from a made-up id.
    const root = tmp('task-tool-manage-');
    const home = new NativeHome(root);
    const host = new NativeSessionHost(
      new SessionStore(home), async () => { throw new Error('no turn should run'); }, async () => ({ contextLength: null, totalSlots: null }),
      async () => null, async () => null, undefined, undefined, undefined, undefined, undefined, undefined, home,
    );
    try {
      for (const id of ['parent-1', 'parent-2']) await host.create({ sessionId: id, cwd: root, binding: { providerId: 'openrouter', modelId: 'm' } });
      const { childId } = await host.createChild('parent-1', { specialist: resolveRealSpecialist('explorer')!, prompt: 'find the bug', workDir: root, parentToolCallId: 'tc-1' });
      const tool = createTaskTool();
      const ctxFor = (pid: string): ToolContext => ({
        sessionId: pid, cwd: root, signal: new AbortController().signal, readRegistry: new Map(), todos: [],
        services: { specialists: asSpecialists({
          reserve: (p: string, o: { writer: boolean }) => host.reserveSpecialist(p, o), release: (t: any) => host.releaseReservation(t),
          trySpendSpawnBudget: (p: string) => host.trySpendSpecialistSpawnBudget(p),
          spawn: (p: string, o: any) => host.spawnSpecialist(p, o), spawnBackground: (p: string, o: any) => host.spawnSpecialistBackground(p, o),
          steerSpecialist: (p: string, c: string, t: string) => host.steerSpecialist(p, c, t),
          interruptSpecialist: (p: string, c: string) => host.interruptSpecialist(p, c),
          resumeSpecialist: (p: string, o: any) => host.resumeSpecialist(p, o),
        }) },
      });
      const foreign = await tool.execute({ task_id: childId, prompt: 'do something' } as any, ctxFor('parent-2'));
      const missing = await tool.execute({ task_id: 'totally-made-up-id', prompt: 'do something' } as any, ctxFor('parent-2'));
      expect(foreign.isError).toBe(true);
      expect(missing.text).toBe(foreign.text);   // indistinguishable, so ids cannot be probed
      const owned = await tool.execute({ task_id: childId, interrupt: true } as any, ctxFor('parent-1'));
      expect(owned.isError).toBeFalsy();
      expect(owned.text).toMatch(/^Interrupted/);
    } finally {
      await host.destroyAll();
    }
  });
});
