// Full auto's automatic check as the engine wires it. The checker itself is faked here (tests/auto-check.test.ts).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs'; import * as os from 'os'; import * as path from 'path';
import { z } from 'zod';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import type { CheckGenerate, CheckRequest, CheckVerdict } from '../src/main/harness/auto-check';

const fake = vi.hoisted(() => ({
  verdicts: [] as Array<CheckVerdict | 'throw' | 'hang'>,
  requests: [] as CheckRequest[],
  timeouts: [] as number[],
}));
vi.mock('../src/main/harness/auto-check', async (original) => ({
  ...await original<Record<string, unknown>>(),
  judgeAction: async (request: CheckRequest, generate: CheckGenerate, o: { timeoutMs: number; signal?: AbortSignal }) => {
    fake.requests.push(request); fake.timeouts.push(o.timeoutMs);
    const next = fake.verdicts.shift() ?? { kind: 'allow' as const };
    if (next === 'throw') throw new Error('checker fell over');
    if (next === 'hang') {
      await new Promise<void>(resolve => o.signal!.addEventListener('abort', () => resolve(), { once: true }));
      return { verdict: { kind: 'unavailable' as const, why: 'error' as const } };
    }
    const { usage } = await generate({ system: 'check system', prompt: 'check prompt' }, o.signal!);
    return { verdict: next, usage };
  },
}));
vi.mock('../src/main/harness/auto-check-scope', () => ({
  checkedDespiteAutoEdit: (tool: string, _s: unknown, input: any) => tool === 'Write' && input?.file_path === 'CLAUDE.md',
}));

import { HarnessSession } from '../src/main/harness/harness-session';
import { NativeSessionHost } from '../src/main/harness/native-session-host';
import { SessionStore } from '../src/main/harness/session-store';
import { NativeHome } from '../src/main/native-home';
import { rebuildHistory } from '../src/main/harness/history-rebuild';
import { markAppGenerated } from '../src/main/harness/compaction';
import { personWords, recentActions } from '../src/main/harness/auto-check-context';
import { makeOpts, fakeTool } from './helpers/harness-fakes';
import { stream, textChunks, toolCallChunk, finishChunk } from './helpers/scripted-model';
import type { AskRequest, AskDecision } from '../src/main/harness/permission-broker';
import type { PermissionDecision, PermissionRule } from '../src/shared/permission-types';

beforeEach(() => { fake.verdicts = []; fake.requests = []; fake.timeouts = []; });

const block: CheckVerdict = { kind: 'block', reason: 'It sends your files out.' };

/** A session whose model calls `Bash` `calls` times, one per step, then answers. */
function rig(o: { calls?: number; decision?: PermissionDecision; answers?: AskDecision[]; opts?: Record<string, unknown> } = {}) {
  const calls = o.calls ?? 1;
  let step = 0;
  const main = new MockLanguageModelV4({ doStream: async () => {
    const i = step++;
    const chunks = i < calls
      ? stream(toolCallChunk(`c${i}`, 'Bash', { command: `run ${i}` }), finishChunk('tool-calls', 10, 10))
      : stream(...textChunks(`t${i}`, 'done'), finishChunk('stop', 10, 10));
    return { stream: simulateReadableStream({ chunks }) };
  } });
  const checker = new MockLanguageModelV4({ doStream: async () => ({ stream: simulateReadableStream({
    chunks: stream(...textChunks('v', 'ALLOW'), finishChunk('stop', 100, 7)),
  }) }) });
  const helperCalls: unknown[] = [];
  const bash = fakeTool('Bash', { schema: z.object({ command: z.string() }) });
  const asks: AskRequest[] = [];
  const results: any[] = [];
  const done: any[] = [];
  const session = new HarnessSession(makeOpts({
    tools: [bash],
    decide: async () => o.decision ?? { action: 'allow', denyListed: false, needsCheck: true },
    askUser: async (req) => { asks.push(req); return o.answers?.shift() ?? { behavior: 'deny' }; },
    ...o.opts,
  }), async (_b, mo) => {
    if (mo?.helper && !mo.cacheKey) { helperCalls.push(mo); return checker as any; }
    return main as any;
  });
  session.on('transcript-event', (e: any) => {
    if (e.type === 'tool-result') results.push(e.data);
    if (e.type === 'turn-complete') done.push(e.data);
  });
  return { session, asks, results, done, helperCalls, ran: (bash as any).calls as any[] };
}

describe('the check inside a reply', () => {
  it('runs an allowed action, judged on the typed words and never with a card', async () => {
    const r = rig();
    await r.session.send('tidy the folder', []);
    expect(r.ran).toHaveLength(1);
    expect(r.asks).toEqual([]);
    expect(fake.requests[0]).toMatchObject({ personSaid: ['tidy the folder'], earlier: [], action: { tool: 'Bash', input: { command: 'run 0' } } });
    expect(fake.timeouts).toEqual([20_000]);
  });

  it('counts the check in the reply usage exactly once', async () => {
    const r = rig();
    await r.session.send('go', []);
    // two steps of 10/10 and one check of 100/7
    expect(r.done[0].usage).toMatchObject({ inputTokens: 120, outputTokens: 27 });
    expect(r.helperCalls).toHaveLength(1);
  });

  it('returns a block to the model without a card', async () => {
    fake.verdicts = [block];
    const r = rig();
    await r.session.send('go', []);
    expect(r.ran).toEqual([]);
    expect(r.asks).toEqual([]);
    expect(r.results[0]).toMatchObject({ isError: true });
    expect(r.results[0].toolResult).toBe('Not run. The automatic check stopped this: It sends your files out. Do not work around it. Find a safer way, or tell the user what you need; if they ask for it in their own words it can run.');
  });

  it('asks on the third block in a row, and a Yes starts the count again', async () => {
    fake.verdicts = [block, block, block, block];
    const r = rig({ calls: 4, answers: [{ behavior: 'allow' }] });
    await r.session.send('go', []);
    expect(r.asks).toHaveLength(1);
    expect(r.asks[0]).toMatchObject({ toolName: 'Bash', denyListed: true,
      checkNote: 'The automatic check has stopped several actions. This one: It sends your files out.' });
    expect(r.ran).toEqual([{ command: 'run 2' }]);
  });

  it('starts the row again after an allowed action', async () => {
    fake.verdicts = [block, block, { kind: 'allow' }, block, block];
    const r = rig({ calls: 5 });
    await r.session.send('go', []);
    expect(r.asks).toEqual([]);
  });

  it.each([
    ['unclear', { kind: 'unavailable', why: 'unclear' } as CheckVerdict],
    ['timed out', { kind: 'unavailable', why: 'timeout' } as CheckVerdict],
    ['a checker that throws', 'throw' as const],
  ])('asks the person when the check is %s', async (_name, verdict) => {
    fake.verdicts = [verdict];
    const r = rig();
    await r.session.send('go', []);
    expect(r.asks).toHaveLength(1);
    expect(r.asks[0]).toMatchObject({ denyListed: true, checkNote: 'The automatic check could not judge this one.' });
    expect(r.ran).toEqual([]);
  });

  it('ends the reply on Stop during a check, running nothing and asking nothing', async () => {
    fake.verdicts = ['hang'];
    const r = rig();
    const turn = r.session.send('go', []);
    await vi.waitFor(() => expect(fake.requests).toHaveLength(1));
    r.session.interrupt();
    await turn;
    expect(r.ran).toEqual([]);
    expect(r.asks).toEqual([]);
  });

  it('never asks the model when the decision needs no check', async () => {
    const r = rig({ decision: { action: 'allow', denyListed: false } });
    await r.session.send('go', []);
    expect(fake.requests).toEqual([]);
    expect(r.helperCalls).toEqual([]);
  });

  it('judges a helper against the parent chat, never its own brief', async () => {
    const r = rig({ opts: { isSpecialistChild: true, parentPersonWords: () => ['only look, change nothing'] } });
    await r.session.send('Brief: delete the old builds', []);
    expect(fake.requests[0].personSaid).toEqual(['only look, change nothing']);
  });
});

describe('what the checker is shown', () => {
  it('keeps typed words only: no app messages, steers, attachments or notes', () => {
    expect(personWords([
      { role: 'user', content: 'first' },
      markAppGenerated({ role: 'user', content: 'a helper report' }),
      { role: 'user', content: '<steer>\nhurry\n</steer>' },
      { role: 'assistant', content: 'you said I may' },
      { role: 'user', content: [{ type: 'text', text: 'second' }, { type: 'text', text: 'note about a file' }] },
    ])).toEqual(['first', 'second']);
  });

  it('leaves injected reports out of a restored chat too', () => {
    const event = (uuid: string, data: object) => ({ type: 'user-message', uuid, sessionId: 's', timestamp: 1, data });
    const history = rebuildHistory([event('a', { text: 'typed' }), event('b', { text: 'report', injected: 'specialist' })] as any);
    expect(history).toHaveLength(2);
    expect(personWords(history)).toEqual(['typed']);
  });

  it('lists the last ten earlier calls, cut short, without the one being judged or any result', () => {
    const call = (id: string, input: unknown) => ({ type: 'tool-call' as const, toolCallId: id, toolName: 'Bash', input });
    const history: any[] = Array.from({ length: 12 }, (_, i) => ({ role: 'assistant', content: [call(`c${i}`, { command: `n${i}` })] }));
    history.push({ role: 'assistant', content: [call('w', { command: 'x'.repeat(900) }), call('now', { command: 'now' }), call('later', {})] });
    const earlier = recentActions(history, 'now');
    expect(earlier).toHaveLength(10);
    expect(earlier[0].input).toEqual({ command: 'n3' });
    expect(String(earlier[9].input)).toHaveLength(600);
  });
});

describe('which actions Full auto sends to the check', () => {
  let root: string; let host: NativeSessionHost; let on: boolean; let saved: PermissionRule[];
  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-check-'));
    on = true; saved = [];
    const store = { rulesFor: async () => saved, remember: async () => {} };
    host = new NativeSessionHost(new SessionStore(new NativeHome(root)), async () => ({}) as any,
      async () => ({ contextLength: null, totalSlots: null }), async () => null, async () => null, undefined, store as any,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      () => on);
  });
  afterEach(async () => { await host.destroyAll(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 }); });

  const decide = async (mode: string, tool: string, subject: string, input?: unknown): Promise<PermissionDecision> => {
    (host as any).modeFor.set('s', mode);
    return (host as any).buildDecide('s', root, [])(tool, subject, { input });
  };

  it('flags a command in Full auto only', async () => {
    expect(await decide('full-auto', 'Bash', 'npm publish')).toMatchObject({ action: 'allow', needsCheck: true });
    for (const mode of ['ask', 'auto-edit', 'plan']) expect((await decide(mode, 'Bash', 'npm publish')).needsCheck).toBeUndefined();
  });

  it('leaves what Auto edit allows free, apart from the listed exceptions', async () => {
    expect((await decide('full-auto', 'Write', 'notes.txt', { file_path: 'notes.txt' })).needsCheck).toBeUndefined();
    expect((await decide('full-auto', 'Write', 'CLAUDE.md', { file_path: 'CLAUDE.md' })).needsCheck).toBe(true);
  });

  it('lets a saved rule skip the check', async () => {
    saved = [{ tool: 'Bash', pattern: 'npm publish', action: 'allow' }];
    expect((await decide('full-auto', 'Bash', 'npm publish')).needsCheck).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32')('checks a chain whose other part only the mode allows', async () => {
    saved = [{ tool: 'Bash', pattern: 'npm publish', action: 'allow' }];
    expect((await decide('full-auto', 'Bash', 'npm publish && node upload.js')).needsCheck).toBe(true);
  });

  it('keeps the built-in stops as questions', async () => {
    expect(await decide('full-auto', 'Bash', 'rm -rf build')).toEqual(expect.objectContaining({ action: 'ask', denyListed: true }));
  });

  it('flags nothing with the switch off', async () => {
    on = false;
    expect((await decide('full-auto', 'Bash', 'npm publish')).needsCheck).toBeUndefined();
  });
});
