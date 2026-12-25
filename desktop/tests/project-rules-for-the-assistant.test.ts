// Project rules reach the assistant as MESSAGES, never by editing the system prompt (that is byte-stable, because editing it discards the
// KV-cache prefix every local model reuses), and once per trigger per SESSION (re-sending after every matching Read would blow the window).
// Everything runs through a real HarnessSession driven by a scripted model.
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { HarnessSession } from '../src/main/harness/harness-session';
import type { TranscriptEvent } from '../src/shared/types';
import type { PermissionDecision } from '../src/shared/permission-types';
import type { TriggerIndex, PathTrigger } from '../src/main/harness/injection/path-triggers';
import { buildTriggerIndex } from '../src/main/harness/injection/path-triggers';
import { fitRuleGroup, fitRuleGroupDelivery } from '../src/main/harness/injection/fit-rule-group';
import { markAppGenerated } from '../src/main/harness/compaction';
import { rebuildHistoryWithOrigins } from '../src/main/harness/history-rebuild';
import { CLOUD_DEFAULT } from '../src/main/harness/capability-profile';
import { textChunks, toolCallChunk, finishChunk, stream, scriptedModel } from './helpers/scripted-model';
import { FAKE_SUMMARY, makeOpts, fakeTool } from './helpers/harness-fakes';

const ALLOW: PermissionDecision = { action: 'allow', denyListed: false };
/** A fake index firing for every path: the point is what the DRIVER does with a hit (path-triggers.test.ts covers matching). */
const always = (...triggers: PathTrigger[]): TriggerIndex => ({ match: () => triggers });
const never: TriggerIndex = { match: () => [] };
const rule = (body: string, over: Partial<PathTrigger> = {}): PathTrigger => ({ id: 'r', source: 'rules/r.md', body, ...over });
const bigRules = (n = 12) => Array.from({ length: n }, (_, i) => ({ id: `r${i}`, source: `rules/long-source-${i}.md`, body: `RULE_BODY_${i} ` + 'x'.repeat(1000) }));
const TINY = { ...CLOUD_DEFAULT, injectionBudgetTokens: 20 };

// Scripted model steps.
const call = (name: string, file: string, id = name) => toolCallChunk(id, name, { file_path: file });
const step = (...chunks: any[]) => stream(...chunks, finishChunk('tool-calls'));
const reply = (text = 'done') => stream(...textChunks('end', text), finishChunk('stop'));
const readStep = (file = 'a.ts', id = 'c1') => step(call('Read', file, id));
const TWO_STEP = [readStep('src/api/a.ts'), reply()];
const cwdFile = (f: string) => path.join(process.cwd(), f);
const projectRule = (r: PathTrigger) => `<project-rule source="${r.source}">\n${r.body}\n</project-rule>`;
const count = (haystack: unknown, needle: string) => JSON.stringify(haystack).split(needle).length - 1;
const ruleMessages = (history: any[]) => history.filter((m) => m.role === 'user' && typeof m.content === 'string' && m.content.startsWith('<project-rule source='));

/** One session over a script: tools default to a Read and a Write; `seen` is each prompt the model got. */
function go(scripts: any[][], o: { triggers?: TriggerIndex; tools?: string[]; profile?: object; decide?: any; cwd?: string; ready?: () => any; contextLength?: number } = {}) {
  const seen: any[] = [];
  const tools = (o.tools ?? ['Read']).map((n) => fakeTool(n, { permissionSubject: (a: any) => a.file_path }));
  const model = scriptedModel(scripts, seen);
  // WHY filter: an explicit `cwd: undefined` would override makeOpts' default folder.
  const opts = Object.fromEntries(Object.entries({ tools, decide: o.decide ?? (async () => ALLOW), triggers: o.triggers, cwd: o.cwd,
    profile: o.profile ? { ...CLOUD_DEFAULT, ...o.profile } : undefined, takeReadyBusyMessage: o.ready, contextLength: o.contextLength }).filter(([, v]) => v !== undefined));
  const session = new HarnessSession(makeOpts(opts as any), async () => model as any);
  const events: TranscriptEvent[] = [];
  session.on('transcript-event', (e: TranscriptEvent) => events.push(e));
  const calls = (n: string) => ((tools.find((t) => t.name === n) as any).calls as any[]);
  const results = () => events.filter((e) => e.type === 'tool-result');
  const history = () => (session as any).history as any[];
  return { session, seen, events, calls, results, history, model };
}
const NOT_RUN = /Not run: newly applicable project instructions/;

describe('rules stop a write once so the assistant can reconsider', () => {
  it.each(['Write', 'Edit'])('does not run an already-issued %s before the model replans, and the system prompt stays byte-identical', async (name) => {
    const file = cwdFile('src/api/a.ts');
    const h = go([step(call(name, file, 'old')), step(...textChunks('new', 'reconsidered'), call(name, file, 'new')), reply()],
      { cwd: process.cwd(), tools: [name], triggers: always(rule('CHANGE_WRITING_BEHAVIOR', { id: 'rule:write' })) });
    const original = (h.session as any).systemText;
    await h.session.send('write');
    expect(h.calls(name)).toHaveLength(1); // only the re-issued call ran
    expect(JSON.stringify(h.seen[1])).toContain('CHANGE_WRITING_BEHAVIOR');
    expect((h.session as any).systemText).toBe(original);
    expect(h.results()).toHaveLength(2);
    expect(JSON.stringify(h.results()[0])).toMatch(/Not run/);
    expect(h.history().filter((m) => m.role === 'tool')).toHaveLength(2);
  });

  it('follows the normal fast path when there are no new rules, and for rules already loaded (even bounded ones) on resume', async () => {
    const none = go([step(call('Write', cwdFile('a.ts'))), reply()], { cwd: process.cwd(), tools: ['Write'], triggers: never });
    await none.session.send('go');
    expect(none.calls('Write')).toHaveLength(1);
    expect(JSON.stringify(none.seen)).not.toContain('Not run');

    const long = rule('LONG-RULE '.repeat(400));
    const resumed = go([step(call('Write', cwdFile('a.ts'))), reply('ok')], { cwd: process.cwd(), tools: ['Write'], triggers: always(long), profile: { injectionBudgetTokens: 200 } });
    resumed.session.seedHistory([markAppGenerated({ role: 'user', content: fitRuleGroup([long], 200)[0] } as any)] as any);
    await resumed.session.send('go');
    expect(resumed.calls('Write')).toHaveLength(1);
    expect(resumed.seen).toHaveLength(2); // no extra replan
  });

  it('keeps a refusal a refusal and a bad call a bad call: guidance is not approval and invalid arguments do not replan', async () => {
    let decisions = 0;
    const refused = go([step(call('Write', cwdFile('a.ts'), 'old')), step(call('Write', cwdFile('a.ts'), 'new')), reply('ok')], { cwd: process.cwd(), tools: ['Write'], triggers: always(rule('STOP_AND_CHECK')),
      decide: async () => { decisions++; return { action: 'deny', denyListed: false }; } });
    await refused.session.send('go');
    expect(JSON.stringify(refused.seen[1])).toContain('STOP_AND_CHECK');
    expect(refused.calls('Write')).toHaveLength(0);
    expect(decisions).toBe(1); // asked once: the replan did not re-ask or approve

    const bad = go([step(toolCallChunk('bad', 'Write', { wrong_path: 'a.ts' })), reply('ok')], { tools: ['Write'], triggers: always(rule('SHOULD_NOT_REPLAN')) });
    await bad.session.send('go');
    expect(JSON.stringify(bad.seen)).not.toContain('SHOULD_NOT_REPLAN');
    expect(JSON.stringify(bad.results())).toContain('file_path');
    expect(bad.calls('Write')).toHaveLength(0);
  });

  it.each(['Write', 'Edit'])('shows rules that cannot fit once, shortened, then lets the reissued %s run', async (name) => {
    // A small model in a rule-heavy project must still be able to edit: it is told which rules apply (and where to read them) once, then decides again.
    const file = cwdFile('a.ts');
    const h = go([step(call(name, file, 'first')), step(call(name, file, 'retry')), reply()], { cwd: process.cwd(), tools: [name], triggers: always(...bigRules()), profile: TINY });
    await h.session.send('first');
    expect(h.calls(name)).toHaveLength(1);
    expect(h.seen).toHaveLength(3);
    expect(h.results()[0].data.toolResult).toMatch(NOT_RUN);
    expect(JSON.stringify(h.seen[1])).toMatch(/omitted|shortened|truncated/i);
    expect(h.events.find((e) => e.type === 'turn-complete')!.data.stopReason).toBe('end_turn');
  });

  it('never counts a notice-only body as delivered guidance', () => {
    const r = rule('ACTUAL_RULE '.repeat(400));
    const shapes = Array.from({ length: 90 }, (_, i) => fitRuleGroupDelivery([r], i + 1));
    const noticeOnly = shapes.filter((s) => /<project-rule source="[^"]*">\n\s*\[(?:\.\.\.truncated|Read rules\/r.md: rule shortened or omitted)/.test(s.contents[0] ?? ''));
    expect(noticeOnly.length).toBeGreaterThan(0);
    expect(noticeOnly.every((s) => s.omitted.includes(r.id))).toBe(true);
  });

  it('fits several new rules as one source-labelled group and does not replan a partial twice', async () => {
    const h = go([step(call('Write', 'a.ts', 'old')), step(call('Write', 'a.ts', 'new')), reply('ok')], { tools: ['Write'], profile: { injectionBudgetTokens: 200 },
      triggers: always({ id: 'r1', source: 'first.md', body: 'A'.repeat(2000) }, { id: 'r2', source: 'second.md', body: 'B'.repeat(2000) }) });
    await h.session.send('go');
    const messages = h.history().filter((m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('project-rule'));
    expect(messages.reduce((n, m) => n + m.content.length, 0)).toBeLessThanOrEqual(800);
    expect(JSON.stringify(messages)).toContain('first.md');
    expect(JSON.stringify(messages)).toContain('second.md');
    expect(JSON.stringify(messages)).toMatch(/truncated|shortened|omitted/);
    expect(h.seen).toHaveLength(3);
  });

  it('a Read\'s body-less notice does not unlock a following Write', async () => {
    const h = go([readStep('a.ts', 'r'), step(call('Write', 'a.ts', 'w')), reply()], { tools: ['Read', 'Write'], triggers: always(rule('IMPORTANT_BODY '.repeat(200))), profile: { injectionBudgetTokens: 10 } });
    await h.session.send('go');
    expect(JSON.stringify(h.seen[1])).toContain('truncated');
    expect(h.calls('Write')).toHaveLength(0); // paused once for a replan; the scripted model then ends the turn
    expect(JSON.stringify(h.results())).toMatch(NOT_RUN);
    expect(h.seen).toHaveLength(3);
  });
});

describe('a rule stop inside a batch of calls', () => {
  it('keeps the earlier Write and pauses the rest for one replan', async () => {
    const [first, blocked, later] = ['first.ts', 'blocked.ts', 'later.ts'].map(cwdFile);
    const h = go([step(call('Write', first, 'first'), call('Write', blocked, 'blocked'), call('Write', later, 'later')), reply('replanned')],
      { cwd: process.cwd(), tools: ['Write'], profile: TINY, triggers: { match: (p) => (p === blocked ? bigRules().map((r) => ({ ...r, body: 'x'.repeat(1000) })) : []) } });
    await h.session.send('go');
    expect(h.calls('Write').map((c) => c.file_path)).toEqual([first]);
    const r = h.results();
    expect(r).toHaveLength(3);
    expect(r[0].data.toolResult).toContain('Write ran');
    expect(r[1].data.toolResult).toMatch(NOT_RUN);
    expect(r[2].data.toolResult).toMatch(/Not run/);
    expect(h.history().filter((m) => m.role === 'tool')).toHaveLength(1);
    expect(h.seen).toHaveLength(2);
  });

  it('keeps an earlier Read result, pairs the unstarted Write siblings, and the rebuilt history matches the live one', async () => {
    const h = go([step(call('Read', 'other.ts', 'r'), call('Write', 'a.ts', 'w'), call('Write', 'b.ts', 's')), reply('no write')],
      { tools: ['Read', 'Write'], triggers: { match: (p) => (p === 'a.ts' ? [rule('BEFORE_WRITE')] : []) } });
    await h.session.send('go');
    expect(h.calls('Read')).toHaveLength(1);
    expect(h.calls('Write')).toHaveLength(0);
    expect(JSON.stringify(h.seen[1])).toContain('BEFORE_WRITE');
    const r = h.results();
    expect(r).toHaveLength(3);
    expect(JSON.stringify(r[0])).toContain('Read ran');
    expect(JSON.stringify(r.slice(1))).toContain('Not run');
    expect(h.history().filter((m) => m.role === 'tool')).toHaveLength(1);
    const live = h.history();
    expect(rebuildHistoryWithOrigins(h.events).messages).toEqual(live.filter((m) => !(m.role === 'user' && typeof m.content === 'string' && m.content.startsWith('<project-rule'))));
    const accepted = h.session.acceptedHistory();
    expect(accepted.messages).toEqual(live);
    expect(accepted.eventUuids.filter((u) => h.events.some((e) => e.uuid === u && e.type === 'tool-result'))).toHaveLength(3);
  });

  it('puts a ready human correction beside the guidance in the next request, not the old write', async () => {
    let ready = false; let delivered = false;
    const h = go([step(call('Write', 'a.ts', 'old')), reply('no write')], { tools: ['Write'], triggers: always(rule('HUMAN_AND_RULE')),
      ready: () => { if (!ready || delivered) return undefined; delivered = true; return { id: 'u', text: 'Change the target', attachments: [] }; } });
    h.session.on('transcript-event', (e: TranscriptEvent) => { if (e.type === 'tool-result' && JSON.stringify(e).includes('Not run')) ready = true; });
    await h.session.send('go');
    expect(h.calls('Write')).toHaveLength(0);
    expect(JSON.stringify(h.seen[1])).toContain('HUMAN_AND_RULE');
    expect(JSON.stringify(h.seen[1])).toContain('Change the target');
  });

  it('leaves the first write unexecuted and every call paired when the user interrupts during the stop', async () => {
    const h = go([step(call('Write', 'a.ts', 'old'), call('Write', 'b.ts', 'sibling')), reply('should not execute')], { tools: ['Write'], triggers: always(rule('RECONSIDER')) });
    h.session.on('transcript-event', (e: TranscriptEvent) => { if (e.type === 'tool-result' && JSON.stringify(e).includes('Not run')) h.session.interrupt(); });
    await h.session.send('go');
    expect(h.calls('Write')).toHaveLength(0);
    expect(h.results()).toHaveLength(2);
    expect(h.events.some((e) => e.type === 'user-interrupt')).toBe(true);
    expect(h.seen).toHaveLength(1);
  });
});

describe('a folder\'s own instructions, and Stop while they are being read', () => {
  const at = (cwd: string, f: string) => ({ file_path: path.join(cwd, f) });
  const file = () => fakeTool('Read', { permissionSubject: (a: any) => a.file_path });
  const writer = (name: string) => fakeTool(name, { permissionSubject: (a: any) => a.file_path });

  it.each([['Read', false], ['Write', true]] as const)('nested instructions on disk reach the model through a %s', async (name, beforeRunning) => {
    const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'nested-turn-')));
    try {
      await fs.mkdir(path.join(cwd, 'pkg'));
      await fs.writeFile(path.join(cwd, 'pkg', 'CLAUDE.md'), 'NESTED_FROM_DISK');
      const seen: any[] = [];
      const tool = writer(name);
      const model = scriptedModel([stream(toolCallChunk('c', name, at(cwd, 'pkg/a.ts')), finishChunk('tool-calls')),
        stream(...textChunks('end', 'ok'), finishChunk('stop'))], seen);
      const session = new HarnessSession(makeOpts({ cwd, tools: [tool], decide: async () => ALLOW,
        triggers: await buildTriggerIndex(cwd) }), async () => model as any);
      await session.send('go');
      expect(JSON.stringify(seen[1])).toContain('NESTED_FROM_DISK');
      expect((tool as any).calls).toHaveLength(beforeRunning ? 0 : 1);
    } finally { await fs.rm(cwd, { recursive: true, force: true, maxRetries: 10 }); }
  });

  it('a Read and a Write in one batch each bring their own folder\'s instructions before the Write runs', async () => {
    const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'nested-batch-')));
    try {
      for (const dir of ['one', 'two']) {
        await fs.mkdir(path.join(cwd, dir));
        await fs.writeFile(path.join(cwd, dir, 'CLAUDE.md'), `NOTES_${dir}`);
      }
      const seen: any[] = [];
      const write = writer('Write');
      const model = scriptedModel([stream(toolCallChunk('r', 'Read', at(cwd, 'one/a.ts')), toolCallChunk('w', 'Write', at(cwd, 'two/b.ts')), finishChunk('tool-calls')),
        stream(...textChunks('end', 'ok'), finishChunk('stop'))], seen);
      const session = new HarnessSession(makeOpts({ cwd, tools: [file(), write], decide: async () => ALLOW,
        triggers: await buildTriggerIndex(cwd) }), async () => model as any);
      await session.send('go');
      expect(JSON.stringify(seen[1])).toContain('NOTES_one');
      expect(JSON.stringify(seen[1])).toContain('NOTES_two');
      expect((write as any).calls).toHaveLength(0);
    } finally { await fs.rm(cwd, { recursive: true, force: true, maxRetries: 10 }); }
  });

  /** An index whose folder read never answers; `asked` settles when the turn starts waiting on it. */
  const stuck = () => {
    let waiting!: () => void;
    const asked = new Promise<void>((resolve) => { waiting = resolve; });
    const index: TriggerIndex = { match: () => [], prepare: () => { waiting(); return new Promise(() => {}); } };
    return { asked, index };
  };

  it('Stop ends a turn that is waiting on a folder that never answers', async () => {
    const { asked, index } = stuck();
    const model = scriptedModel([stream(toolCallChunk('c', 'Read', at(process.cwd(), 'a.ts')), finishChunk('tool-calls'))]);
    const events: TranscriptEvent[] = [];
    const session = new HarnessSession(makeOpts({ cwd: process.cwd(), tools: [file()], decide: async () => ALLOW, triggers: index }), async () => model as any);
    session.on('transcript-event', (e: TranscriptEvent) => events.push(e));
    const turn = session.send('go');
    await asked;
    session.interrupt();
    await turn;
    expect(events.at(-1)?.type).toBe('user-interrupt');
  });

  it.each(['Write', 'Edit'])('Stop during that wait means the %s never runs, and every call is answered', async (name) => {
    const { asked, index } = stuck();
    const tool = writer(name);
    const model = scriptedModel([stream(toolCallChunk('c1', name, at(process.cwd(), 'a.ts')), toolCallChunk('c2', name, at(process.cwd(), 'b.ts')), finishChunk('tool-calls'))]);
    const events: TranscriptEvent[] = [];
    const session = new HarnessSession(makeOpts({ cwd: process.cwd(), tools: [tool], decide: async () => ALLOW, triggers: index }), async () => model as any);
    session.on('transcript-event', (e: TranscriptEvent) => events.push(e));
    const turn = session.send('go');
    await asked;
    session.interrupt();
    await turn;
    expect((tool as any).calls).toHaveLength(0);
    expect(events.filter((e) => e.type === 'tool-result')).toHaveLength(2);
    expect(events.at(-1)?.type).toBe('user-interrupt');
  });

  // A queued edit must not ask for approval, or run, after Stop.
  it.each(['Write', 'Edit', 'Bash'])('Stop while an earlier call runs means a queued %s neither asks nor runs', async (name) => {
    let started!: () => void; let finish!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    const first = fakeTool('Read', { permissionSubject: (a: any) => a.file_path, onExecute: async () => { started(); await finished; return { text: 'read' }; } });
    const queued = writer(name);
    const asked: string[] = []; const events: TranscriptEvent[] = [];
    const model = scriptedModel([
      stream(toolCallChunk('c1', 'Read', at(process.cwd(), 'a.ts')), toolCallChunk('c2', name, at(process.cwd(), 'b.ts')), finishChunk('tool-calls')),
      stream(...textChunks('next', 'hello again'), finishChunk('stop'))]);
    const session = new HarnessSession(makeOpts({ cwd: process.cwd(), tools: [first, queued], triggers: never,
      decide: async (tool: string) => ({ action: tool === name ? 'ask' : 'allow', denyListed: false }),
      askUser: async (q: any) => { asked.push(q.toolName); return { behavior: 'allow' } as any; } }), async () => model as any);
    session.on('transcript-event', (e: TranscriptEvent) => events.push(e));
    const turn = session.send('go');
    await running;
    session.interrupt();
    finish();
    await turn;
    expect(asked).toEqual([]);
    expect((queued as any).calls).toHaveLength(0);
    expect(events.filter((e) => e.type === 'tool-result').map((e) => (e.data as any).toolUseId)).toEqual(['c1', 'c2']);
    expect(events.filter((e) => e.type === 'user-interrupt')).toHaveLength(1);
    await session.send('still there?');
    expect(events.at(-1)?.type).toBe('turn-complete');
  });
});

describe('rules triggered by reading a file', () => {
  it('shows a source-labelled MESSAGE and leaves the system prompt alone; an owner\'s rules follow an inherited parent\'s in a narrowed folder', async () => {
    const h = go(TWO_STEP, { triggers: always({ id: 'r1', source: '.claude/rules/api.md', body: 'Always validate input.' }) });
    const before = (h.session as any).systemText;
    await h.session.send('go');
    expect(JSON.stringify(h.seen)).toContain('Always validate input');
    expect(JSON.stringify(h.seen)).toContain('.claude/rules/api.md');
    expect((h.session as any).systemText).toBe(before);

    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yc-rules-owner-'));
    try {
      await fs.mkdir(path.join(root, '.git'));
      const owner = path.join(root, 'pkg'); const cwd = path.join(owner, 'child');
      for (const d of [path.join(root, '.claude', 'rules'), path.join(owner, '.claude', 'rules'), path.join(cwd, 'src')]) await fs.mkdir(d, { recursive: true });
      await fs.writeFile(path.join(root, '.claude', 'rules', 'root.md'), '---\npaths:\n  - "**/src/**"\n---\nROOT_RULE');
      await fs.writeFile(path.join(owner, '.claude', 'rules', 'child.md'), '---\npaths:\n  - "child/src/**"\n---\nOWNER_RULE');
      const o = go([readStep(path.join(cwd, 'src', 'a.ts')), reply()], { cwd, triggers: await buildTriggerIndex(cwd) });
      await o.session.send('read');
      const prompt = JSON.stringify(o.seen[1]);
      expect(prompt.indexOf('ROOT_RULE')).toBeGreaterThanOrEqual(0);
      expect(prompt.indexOf('OWNER_RULE')).toBeGreaterThan(prompt.indexOf('ROOT_RULE'));
    } finally { await fs.rm(root, { recursive: true, force: true, maxRetries: 10 }); }
  });

  it('injects the same rule once per session: across steps, across turns, and again only after a clear', async () => {
    const m = 'RULE-TEXT-MARKER';
    const steps = go([readStep('a.ts', 'c1'), readStep('b.ts', 'c2'), reply()], { triggers: always(rule(m)) });
    await steps.session.send('go');
    expect(count(steps.seen.at(-1), m)).toBe(1); // counted in the FINAL prompt only: it legitimately appears in every later step's prompt

    const turns = go([readStep(), reply(), readStep(), reply(), readStep(), reply()], { triggers: always(rule('RULE-AFTER-CLEAR')) });
    await turns.session.send('first'); await turns.session.send('second');
    expect(count(turns.seen[3], 'RULE-AFTER-CLEAR')).toBe(1);
    expect(turns.session.clearHistory()).toEqual({ ok: true });
    await turns.session.send('third');
    expect(count(turns.seen[4], 'RULE-AFTER-CLEAR')).toBe(0);
    expect(count(turns.seen[5], 'RULE-AFTER-CLEAR')).toBe(1);
  });

  it.each([true, false])('a seeded source-labelled rule message (retained marker: %s) decides whether the rule is sent again', async (retained) => {
    const r = rule('RESTORED-RULE', { id: 'rule:/project/a.md', source: '.claude/rules/a.md' });
    const h = go(TWO_STEP, { triggers: always(r) });
    h.session.seedHistory([{ role: 'user', content: 'earlier' }, retained ? markAppGenerated({ role: 'user', content: projectRule(r) } as any) : { role: 'user', content: projectRule(r) }] as any);
    await h.session.send('touch file');
    expect(count(h.seen.at(-1), r.body)).toBe(retained ? 1 : 2);
  });

  it('does not mistake a stale body from the same source for the loaded guidance', async () => {
    const h = go(TWO_STEP, { triggers: always(rule('CURRENT-RULE', { source: 'rules/a.md' })) });
    h.session.seedHistory([markAppGenerated({ role: 'user', content: '<project-rule source="rules/a.md">\nOLD-RULE\n</project-rule>' } as any)]);
    await h.session.send('touch file');
    expect(JSON.stringify(h.seen.at(-1))).toContain('CURRENT-RULE');
  });

  it('keeps "loaded" truthful after a manual summary retires, retains or fails to summarise the rule message', async () => {
    for (const outcome of ['retired', 'retained', 'failed'] as const) {
      const r = rule('MANUAL-RULE-MARKER');
      const msg = () => markAppGenerated({ role: 'user', content: projectRule(r) } as any);
      const h = go([stream(...textChunks('summary', outcome === 'failed' ? ' ' : `## Objective\nSummary mentions ${r.body}`), finishChunk('stop')), readStep(), reply()], { triggers: always(r) });
      h.session.seedHistory([{ role: 'user', content: 'old turn' }, msg(), { role: 'assistant', content: 'ack' }, { role: 'user', content: 'recent turn' }, { role: 'assistant', content: 'ack' },
        ...(outcome === 'retained' ? [msg()] : []), { role: 'user', content: 'latest turn' }] as any);
      expect((await h.session.compactNow()).ok).toBe(outcome !== 'failed');
      await h.session.send('touch a.ts');
      expect(ruleMessages(h.history()), outcome).toHaveLength(1);
      expect(JSON.stringify(h.seen.at(-1))).toContain(r.body);
    }
  });

  it('re-arms a retired rule after a successful automatic summary, without treating the summary\'s mention as the rule', async () => {
    const r = rule('AUTO-RULE-MARKER');
    const h = go([stream(...textChunks('sum', `${FAKE_SUMMARY}\nSummary mentions ${r.body}`), finishChunk('stop')), readStep(), reply()], { contextLength: 8192, triggers: always(r) });
    h.session.seedHistory([{ role: 'user', content: 'old task ' + 'x'.repeat(9000) }, markAppGenerated({ role: 'user', content: projectRule(r) } as any),
      { role: 'assistant', content: 'done' }, { role: 'user', content: 'newer task' }, { role: 'assistant', content: 'done' }, { role: 'user', content: 'latest task' }] as any);
    (h.session as any).abort = new AbortController();
    try { expect(await (h.session as any).maybeCompact(h.model, {}, true)).toBe(true); } finally { (h.session as any).abort = null; }
    expect((h.session as any).retainedTriggerMessages.size).toBe(0);
    expect(h.history()[0].content).toContain(r.body);
    await h.session.send('touch a.ts');
    expect(ruleMessages(h.history())).toHaveLength(1);
  });
});

describe('when rules must not appear', () => {
  it('adds nothing for an ordinary turn, with no index at all, and cuts long content to the profile budget while saying so', async () => {
    const none = go(TWO_STEP, { triggers: never });
    await none.session.send('go');
    expect(JSON.stringify(none.seen)).not.toContain('project-rule');
    const noIndex = go(TWO_STEP); // every existing caller passes none; this must not become required
    await expect(noIndex.session.send('go')).resolves.toBeUndefined();

    const long = go(TWO_STEP, { triggers: always(rule('x'.repeat(40_000))), profile: { injectionBudgetTokens: 200 } });
    await long.session.send('go');
    expect(JSON.stringify(long.seen)).toMatch(/truncated/i);
    expect(JSON.stringify(long.seen)).not.toContain('x'.repeat(20_000));
  });

  it.each([['Skill', 'skill', { skill: 'theme-builder' }], ['Bash', 'command', { command: 'ls src/api' }]])(
    'a %s call is not a file path, so it triggers no path-scoped rules', async (name, key, input) => {
      // WHY: Skill's subject is a skill id; when added it silently inherited file-tool treatment (canonicalised against cwd, denylist, rule globs).
      const seen: any[] = [];
      const tool = fakeTool(name, { schema: z.object({ [key]: z.string() }), permissionSubject: (a: any) => a[key] });
      const model = scriptedModel([step(toolCallChunk('c1', name, input)), reply()], seen);
      const session = new HarnessSession(makeOpts({ tools: [tool], decide: async () => ALLOW, triggers: always(rule('RULE-MARKER')), profile: CLOUD_DEFAULT }), async () => model as any);
      await session.send('go');
      expect(JSON.stringify(seen)).not.toContain('RULE-MARKER');
    });
});
