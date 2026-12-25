// Plan first (YouCoded-engine chats): the assistant may look but not change anything until the person approves its
// plan. Enforced by the permission engine, so every test drives the engine or the real host with a scripted model.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs'; import * as path from 'path'; import * as os from 'os';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { NativeHome } from '../src/main/native-home';
import { SessionStore } from '../src/main/harness/session-store';
import { NativeSessionHost } from '../src/main/harness/native-session-host';
import { PermissionStore } from '../src/main/harness/permission-store';
import { PlanReturnMemory, MODE_REST_MS } from '../src/main/harness/permission-mode-store';
import { decidePermission, decideChainParts } from '../src/main/harness/permission-engine';
import { deviceTools } from '../src/main/harness/tools';
import { BROWSER_TOOL_NAMES } from '../src/main/assistant-browser/browser-tool-specs';
import { resolveSpecialist } from '../src/main/harness/specialists/registry';
import { rulesForMode, DESTRUCTIVE_DENY_LIST, type PermissionRule } from '../src/shared/permission-types';
import { stream, textChunks, toolCallChunk, finishChunk } from './helpers/scripted-model';

/** The only tools a planning chat may run. A new tool is refused until someone adds it here on purpose. */
const LOOKS_ONLY = [
  'Read', 'Glob', 'Grep', 'TodoWrite', 'WebFetch', 'WebSearch', 'Skill', 'ModelSearch', 'BashOutput',
  'SendUserFile', 'SendUserLink', 'NotifyUser', 'ReadFileComments',
  'BrowserSnapshot', 'BrowserScreenshot', 'BrowserWait', 'BrowserZoom',
];
const EVERY_TOOL = [
  ...deviceTools().map((t) => t.name).filter((n) => n !== 'AskUserQuestion'), // interactive: never judged
  ...BROWSER_TOOL_NAMES, 'make_picture', 'make_sound', 'make_video', 'NotifyUser', 'Skill', 'Task', 'ModelSearch',
  'mcp__gmail__send', 'mcp__files__read_file', 'SomethingNewNextYear',
];

describe('plan mode in the permission engine', () => {
  // The widest posture there is: Full Auto plus a remembered "Always allow" for every tool.
  const layers = {
    planning: true, presetRules: [], modeRules: rulesForMode('full-auto'), denyList: DESTRUCTIVE_DENY_LIST,
    rememberedRules: [
      ...EVERY_TOOL.map((tool): PermissionRule => ({ tool, action: 'allow' })),
      { tool: 'Bash', pattern: 'ls', action: 'allow', match: 'exact' } as PermissionRule,
    ],
  };

  it('lets only looking tools through, whatever Full auto and remembered rules say', () => {
    const allowed = EVERY_TOOL.filter((t) => decidePermission(t, undefined, layers).action === 'allow');
    expect(allowed.sort()).toEqual([...LOOKS_ONLY, 'Task'].sort()); // Task with no subject: list / steer / resume
    for (const t of EVERY_TOOL.filter((n) => !allowed.includes(n))) {
      expect(decidePermission(t, undefined, layers), t).toMatchObject({ action: 'deny', message: expect.stringContaining('Plan mode is on') });
    }
  });

  it('refuses every shell command, look-only ones and remembered ones included', () => {
    for (const command of ['ls', 'git status', 'rm -rf build', 'echo hi > a.txt']) {
      expect(decidePermission('Bash', command, layers, { readOnlyChecks: { pathsOk: true, gitOk: true } }).action, command).toBe('deny');
    }
    expect(decideChainParts([{ text: 'ls', context: {} }, { text: 'ls', context: {} }], layers)).toBeNull();
    // Out of checking time falls back to asking in other modes; here it must stay a refusal.
    expect(decidePermission('Bash', 'ls', layers, {}, { left: 0 } as any).action).toBe('deny');
  });

  it('hires only read-only helpers', () => {
    expect(decidePermission('Task', 'read-only:/p', layers).action).toBe('allow');
    expect(decidePermission('Task', 'read-write:/p', layers).action).toBe('deny');
    expect(decidePermission('Task', 'read-write:file:x@1', layers).action).toBe('deny');
  });

  it('never allows more than the mode it goes back to', () => {
    const asks = { ...layers, modeRules: rulesForMode('ask'), rememberedRules: [] };
    expect(decidePermission('WebFetch', 'example.com', asks).action).toBe('ask');
    expect(decidePermission('Read', 'a.txt', asks).action).toBe('allow');
  });
});

describe('which mode Approve goes back to', () => {
  afterEach(() => { vi.useRealTimers(); });
  const tap = (m: PlanReturnMemory, from: Parameters<PlanReturnMemory['leaving']>[1], restMs: number) => {
    vi.advanceTimersByTime(restMs);
    m.leaving('s', from);
  };
  const start = () => { vi.useFakeTimers(); const m = new PlanReturnMemory(); m.seed('s', 'ask'); return m; };

  it('ignores a mode tapped past on the way to Plan', () => {
    const m = start(); m.used('s', 'ask');
    tap(m, 'ask', 5000); tap(m, 'auto-edit', 200);   // ask → auto-edit → plan
    expect(m.returnTo('s')).toBe('ask');
  });

  it('goes back to Full auto when that is what was in use, though Ask and Auto edit were tapped past', () => {
    const m = start(); m.used('s', 'full-auto');
    tap(m, 'full-auto', 5000); tap(m, 'ask', 200); tap(m, 'auto-edit', 200);
    expect(m.returnTo('s')).toBe('full-auto');
  });

  it('keeps a careful choice that no message was sent in yet', () => {
    const m = start(); m.used('s', 'full-auto');
    tap(m, 'full-auto', 5000); tap(m, 'ask', MODE_REST_MS + 1); tap(m, 'auto-edit', 200);
    expect(m.returnTo('s')).toBe('ask');
  });

  it('never ends wider than a new chat opened in, though Auto edit was read before tapping on', () => {
    const m = start();
    tap(m, 'ask', 5000); tap(m, 'auto-edit', 5000);  // no message yet
    expect(m.returnTo('s')).toBe('ask');
  });

  it('never ends wider than the last message was sent in, even after resting on a wider mode', () => {
    const m = start(); m.used('s', 'ask');
    tap(m, 'ask', 5000); tap(m, 'auto-edit', 5000);
    expect(m.returnTo('s')).toBe('ask');
  });
});

/** Each request takes the next script; the tools and prompt of every request are kept. */
function model(scripts: any[][], seen: Array<{ tools: string[]; prompt: string }>, before?: (n: number) => void) {
  let call = 0;
  return new MockLanguageModelV4({
    doStream: async (req: any) => {
      before?.(call);
      seen.push({ tools: (req.tools ?? []).map((t: any) => t.name), prompt: JSON.stringify(req.prompt) });
      const chunks = scripts[Math.min(call++, scripts.length - 1)];
      return { stream: simulateReadableStream({ chunks }) };
    },
  });
}
const call = (id: string, name: string, input: unknown) => stream(toolCallChunk(id, name, input), finishChunk('tool-calls'));
const done = stream(...textChunks('t', 'done'), finishChunk('stop'));

describe('plan mode in a real chat', () => {
  let root: string; let outside: string;
  const hosts: NativeSessionHost[] = [];
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-plan-'));
    outside = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-plan-out-'));
  });
  afterEach(async () => {
    vi.useRealTimers();
    for (const h of hosts.splice(0)) await h.destroyAll();
    for (const d of [root, outside]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  });

  function host(scripts: any[][], before?: (n: number, h: NativeSessionHost) => void) {
    const seen: Array<{ tools: string[]; prompt: string }> = [];
    let h!: NativeSessionHost;
    const m = model(scripts, seen, (n) => before?.(n, h));
    h = new NativeSessionHost(
      new SessionStore(new NativeHome(root)), async () => m as any, async () => ({ contextLength: null, totalSlots: null }),
      async () => null, async () => null, undefined, new PermissionStore(new NativeHome(root)), '9.9.9',
      undefined, undefined, undefined, new NativeHome(root),
    );
    hosts.push(h);
    const asks: any[] = []; h.on('hook-event', (e: any) => { if (e.type === 'PermissionRequest') asks.push(e.payload); });
    const results: string[] = [];
    h.on('transcript-event', (e: any) => { if (e.type === 'tool-result') results.push(String(e.data.toolResult ?? e.data.content ?? JSON.stringify(e.data))); });
    return { h, seen, asks, results };
  }
  const create = (h: NativeSessionHost) => h.create({ sessionId: 's', cwd: root, binding: { providerId: 'openrouter', modelId: 'm' } });
  const turn = (h: NativeSessionHost) => new Promise<void>((resolve) => {
    const on = (e: any) => { if (e.type === 'turn-complete' || e.type === 'user-interrupt') { h.off('transcript-event', on); resolve(); } };
    h.on('transcript-event', on);
  });
  const nextAsk = (h: NativeSessionHost) => new Promise<any>((resolve) => {
    const on = (e: any) => { if (e.type === 'PermissionRequest') { h.off('hook-event', on); resolve(e.payload); } };
    h.on('hook-event', on);
  });
  const run = async (h: NativeSessionHost, text: string) => { const t = turn(h); h.send('s', text); await t; await h.drain('s'); };
  const exists = (name: string, dir = root) => fs.existsSync(path.join(dir, name));
  const write = (id: string, file: string) => call(id, 'Write', { file_path: file, content: 'x' });
  const plan = call('p1', 'ExitPlanMode', { plan: '# Plan\nWrite a.txt' });

  it('refuses a write inside and outside the folder without asking, despite Full auto and a saved grant', async () => {
    await new PermissionStore(new NativeHome(root)).remember(root, { tool: 'Write', action: 'allow' });
    const out = path.join(outside, 'b.txt');
    const { h, asks, results, seen } = host([write('c1', 'a.txt'), write('c2', out), done]);
    await create(h);
    h.setPermissionMode('s', 'full-auto');
    h.setPermissionMode('s', 'plan');
    await run(h, 'go');
    expect(exists('a.txt')).toBe(false);
    expect(exists('b.txt', outside)).toBe(false);
    expect(asks).toEqual([]);
    expect(results.join('\n')).toContain('Plan mode is on');
    expect(seen[0].tools).toContain('ExitPlanMode');
  });

  it('Approve goes back to the mode in use and carries the plan out in the same reply', async () => {
    const { h, asks, seen } = host([done, plan, write('c1', 'a.txt'), done]);
    await create(h);
    h.setPermissionMode('s', 'full-auto');
    await run(h, 'hello');                      // Full auto has been in use
    h.setPermissionMode('s', 'ask');            // tapped past on the way round
    h.setPermissionMode('s', 'auto-edit');
    h.setPermissionMode('s', 'plan');
    const ask = nextAsk(h);
    const t = turn(h);
    h.send('s', 'plan it');
    const payload = await ask;
    expect(payload).toMatchObject({ tool_name: 'ExitPlanMode', permissionMode: 'full-auto' });
    expect(payload.tool_input.plan).toContain('Write a.txt');
    h.respondPermission(payload._requestId, { decision: { behavior: 'allow' } });
    await t;
    expect(h.getPermissionMode('s')).toBe('full-auto');
    expect(exists('a.txt')).toBe(true);
    expect(asks).toHaveLength(1);               // only the plan itself
    expect(seen[2].tools).not.toContain('ExitPlanMode');
  });

  it('a reply to the plan goes back to the assistant and Plan stays on', async () => {
    const { h, results, seen } = host([plan, write('c1', 'a.txt'), done]);
    await create(h);
    h.setPermissionMode('s', 'plan');
    const ask = nextAsk(h);
    const t = turn(h);
    h.send('s', 'plan it');
    h.respondPermission((await ask)._requestId, { decision: { behavior: 'deny', updatedInput: { feedback: 'Call it b.txt' } } });
    await t;
    expect(results[0]).toContain('Call it b.txt');
    expect(seen).toHaveLength(3);
    expect(h.getPermissionMode('s')).toBe('plan');
    expect(exists('a.txt')).toBe(false);
  });

  it('Keep discussing ends the reply with Plan still on', async () => {
    const { h, seen } = host([plan, write('c1', 'a.txt'), done]);
    await create(h);
    h.setPermissionMode('s', 'plan');
    const ask = nextAsk(h);
    const t = turn(h);
    h.send('s', 'plan it');
    h.respondPermission((await ask)._requestId, { decision: { behavior: 'deny' } });
    await t;
    expect(seen).toHaveLength(1);
    expect(h.getPermissionMode('s')).toBe('plan');
  });

  it('switching to Plan mid-reply applies to the next action and offers the plan tool', async () => {
    const { h, seen } = host([write('c1', 'a.txt'), write('c2', 'b.txt'), done], (n, hh) => { if (n === 1) hh.setPermissionMode('s', 'plan'); });
    await create(h);
    h.setPermissionMode('s', 'full-auto');
    await run(h, 'go');
    expect(exists('a.txt')).toBe(true);
    expect(exists('b.txt')).toBe(false);
    expect(seen[0].tools).not.toContain('ExitPlanMode');
    expect(seen[2].tools).toContain('ExitPlanMode');
  });

  it('a resumed chat is still planning and Approve still knows the way back', async () => {
    const first = host([done]);
    await create(first.h);
    first.h.setPermissionMode('s', 'auto-edit');
    await run(first.h, 'hello');
    first.h.setPermissionMode('s', 'plan');
    await first.h.destroy('s');
    const saved = path.join(new NativeHome(root).root, 'permission-modes.json');
    await vi.waitFor(() => expect(fs.readFileSync(saved, 'utf8')).toContain('plan:auto-edit'));

    const { h } = host([plan, write('c1', 'a.txt'), done]);
    expect(await h.resume('s', root)).toBe(true);
    expect(h.getPermissionMode('s')).toBe('plan');
    const ask = nextAsk(h);
    const t = turn(h);
    h.send('s', 'plan it');
    const payload = await ask;
    expect(payload.permissionMode).toBe('auto-edit');
    h.respondPermission(payload._requestId, { decision: { behavior: 'allow' } });
    await t;
    expect(h.getPermissionMode('s')).toBe('auto-edit');
    expect(exists('a.txt')).toBe(true);
  });

  it('a helper in a planning chat is held to reading, even one that can normally write', async () => {
    const { h } = host([done]);
    await create(h);
    h.setPermissionMode('s', 'full-auto');
    const { childId } = await h.createChild('s', { specialist: resolveSpecialist('worker')!, prompt: 'p', workDir: root, parentToolCallId: 'tc-1' });
    const child = (h as any).live.get(childId).session;
    expect((await child.opts.decide('Write', 'a.txt')).action).toBe('allow');
    h.setPermissionMode('s', 'plan');
    for (const [tool, subject] of [['Write', 'a.txt'], ['Edit', 'a.txt'], ['Bash', 'ls']]) {
      expect((await child.opts.decide(tool, subject)).action, tool).toBe('deny');
    }
    expect((await child.opts.decide('Read', 'a.txt')).action).toBe('allow');
    expect(Object.keys(child.buildAiTools())).not.toContain('ExitPlanMode');
  });
});
