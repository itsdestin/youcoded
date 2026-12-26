// What a helper's work costs, and who is told. The spend of a helper belongs to the chat that hired it: the host reports
// it once on the chat's own stream (priced at the HELPER's model, free when it ran locally), saves it in the chat's
// record so a reopened chat remembers, and the chat window folds it into its totals exactly once.
import { describe, it, expect, vi, onTestFinished } from 'vitest';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import { rebuildHistory } from '../src/main/harness/history-rebuild';
import { SUBAGENT_DISPLAY_TYPES } from '../src/main/harness/native-session-host';
import type { NativeSessionHost } from '../src/main/harness/native-session-host';
import * as logger from '../src/main/logger';
import { scriptedModel, stream, toolCallChunk, finishChunk } from './helpers/scripted-model';
import { withRig, open, record } from './helpers/native-host';
import { hookedModel, spawn, reportScript } from './helpers/helper-run-rig';

// Lets one test act the instant a helper's run resolves, before its spend is priced.
const afterRun = vi.hoisted(() => ({ hook: null as null | ((childId: string) => void) }));
vi.mock('../src/main/harness/specialists/child-run', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/main/harness/specialists/child-run')>();
  return {
    ...real,
    runSpecialistTurns: async (...args: Parameters<typeof real.runSpecialistTurns>) => {
      const result = await real.runSpecialistTurns(...args);
      afterRun.hook?.(args[1]);
      return result;
    },
  };
});

describe('the chat window folds a helper\'s spend into its totals', () => {
  const SID = 'p1';
  const use = (uuid: string, usage: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
    type: 'TRANSCRIPT_SUBAGENT_USAGE', sessionId: SID, uuid, timestamp: 1, parentAgentToolUseId: 'task-1', agentId: 'child-1',
    usage: { inputTokens: 10, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: null, free: false, ...usage }, ...over }) as any;
  const start = () => chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: SID });

  it.each([
    ['a priced helper', { inputTokens: 5000, outputTokens: 400, cacheReadTokens: 100, costUsd: 0.05 }, { costUsd: 0.05, anyPriced: true, anyUnpriced: false, anyFree: false }],
    ['a helper with no published price', { costUsd: null }, { costUsd: 0, anyUnpriced: true, anyPriced: false }],
    ['a helper on a local engine', { inputTokens: 900, outputTokens: 90, free: true }, { costUsd: 0, anyFree: true, anyPriced: false, anyUnpriced: false }],   // free is never a $0.00 bill nor "unpriced"
  ])('%s is counted once in the session totals, even when the same report arrives twice', (_n, usage, expected) => {
    const ev = use('u1', usage);
    let s = chatReducer(start(), ev); s = chatReducer(s, ev);   // a reopened chat replays what the live stream already delivered
    const t = s.get(SID)!.totals;
    expect(t).toMatchObject({ ...expected, specialistRuns: 1, inputTokens: (usage as any).inputTokens ?? 10 });
    if ('costUsd' in expected && expected.costUsd) { expect(t.costUsd).toBeCloseTo(expected.costUsd, 10); expect(t.specialistCostUsd).toBeCloseTo(expected.costUsd, 10); }
  });

  it('a report for a chat this window does not hold changes nothing and is warned about; a duplicate is silent; it is bookkeeping that never touches the conversation or the open turn', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const s = start();
    const orphan = chatReducer(s, use('o', { costUsd: 9.99 }, { sessionId: 'never-had-it' }));
    expect(orphan).toBe(s); expect(orphan.has('never-had-it')).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('never-had-it'));   // money nothing counted must leave a trace
    warn.mockClear();
    let r = chatReducer(s, { type: 'TRANSCRIPT_ASSISTANT_TEXT', sessionId: SID, uuid: 'a1', timestamp: 1, text: 'working on it' } as any);
    const before = r.get(SID)!;
    r = chatReducer(r, use('u2', { costUsd: 0.01 })); r = chatReducer(r, use('u2', { costUsd: 0.01 }));
    const after = r.get(SID)!;
    expect(warn).not.toHaveBeenCalled();   // a duplicate is normal, so silent
    expect(after.timeline).toEqual(before.timeline); expect(after.currentTurnId).toBe(before.currentTurnId); expect(after.assistantTurns).toBe(before.assistantTurns);
    warn.mockRestore();
  });

  it('the model never reads it as conversation, and a helper\'s own turn-complete is never forwarded in its place', () => {
    expect(SUBAGENT_DISPLAY_TYPES.has('turn-complete')).toBe(false);
    const ev = { type: 'subagent-usage', sessionId: SID, uuid: 'x', timestamp: 1, data: { usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0 } } } as any;
    expect(rebuildHistory([ev])).toEqual(rebuildHistory([]));
  });
});

describe('the host reports a helper\'s spend to the chat that hired it', () => {
  const t = withRig();
  // The chat runs on 'm' (no published price); the helper is delegated to models that do have one. If the run were priced
  // at the chat's own model the cost would come back null, so a number can only have come from the helper's own rate.
  const PRICES: Record<string, any> = { m: null, 'child-model': { in: 3, out: 15 }, 'free-model': { in: 0, out: 0 } };
  const RUN = [
    stream(toolCallChunk('c1', 'Glob', { pattern: '*.ts' }), finishChunk('tool-calls', 1000, 100)),
    stream(toolCallChunk('c2', 'Glob', { pattern: '*.md' }), finishChunk('tool-calls', 2000, 200)),
    reportScript('REPORT: found it').map((c: any) => (c.type === 'finish' ? finishChunk('stop', 3000, 300) : c)),
  ];
  const childBinding = (modelId: string) => ({ binding: { providerId: 'openrouter', modelId } });
  const usageOf = (events: any[]) => events.filter((e) => e.type === 'subagent-usage');
  async function boot(model: any, providerType: string | null = null) {
    const h = t.make({ model, providerType: async () => providerType, pricing: async (b: any) => PRICES[b.modelId] ?? null });
    await open(h, t.root, 'root-1'); return h;
  }
  const scripted = (s: any[][]) => { const m = scriptedModel(s); return async () => m as any; };

  it('one report per finished helper, on the chat\'s stream, summed over its steps and priced at its own model; saved in the chat\'s record and replayed on reopen', async () => {
    const h = await boot(scripted(RUN)); const events = record(h);
    const { childId } = await spawn(h, childBinding('child-model')); await h.drain('root-1');
    const [ev, ...more] = usageOf(events); expect(more).toEqual([]);
    expect(ev).toMatchObject({ sessionId: 'root-1', data: { agentId: childId, parentAgentToolUseId: 'tc-1', model: 'child-model', usage: { inputTokens: 6000, outputTokens: 600, free: false } } });
    expect(ev.data.usage.costUsd).toBeCloseTo(0.027, 10);   // (6000/1e6)*3 + (600/1e6)*15
    expect(events.filter((e) => e.type === 'turn-complete')).toEqual([]);   // the helper's own turn-complete would double-count
    const saved = usageOf((h as any).store.readEvents('root-1', t.root));
    expect(saved).toHaveLength(1); expect(saved[0].data).toMatchObject({ agentId: childId, usage: { inputTokens: 6000 } });
    expect(usageOf((await h.getHistoryAsync('root-1'))!)).toHaveLength(1);
  });

  it.each([
    ['a model that costs nothing', 'free-model', null],
    // WHY free wins: "free" comes from the provider type and the cost from the rate card; a local run whose model id also had a rate was once billed AND free
    ['a local engine whose model id also has a rate', 'child-model', 'local-engine'],
  ])('%s is reported free, never as a $0.00 or a billed run', async (_n, model, providerType) => {
    const h = await boot(scripted(RUN), providerType); const events = record(h);
    await spawn(h, childBinding(model)); await h.drain('root-1');
    expect(usageOf(events)[0].data.usage).toMatchObject({ free: true, costUsd: null });
  });

  // WHY: a helper that was STOPPED, or hit a provider error, or compacted, spent money the chat's Cost chip must still show
  it.each([
    ['is stopped', 'user-interrupt', { usage: { inputTokens: 300_000, outputTokens: 8_000, cacheReadTokens: 0, cacheCreationTokens: 0 } }, /stopped before it could report/, 300_000, 8_000],
    ['fails with a provider error', 'session-error', { text: 'the provider gave up', usage: { inputTokens: 300_000, outputTokens: 8_000, cacheReadTokens: 0, cacheCreationTokens: 0 } }, /the provider gave up/, 300_000, 8_000],
    ['is stopped having measured nothing', 'user-interrupt', {}, /stopped/, 0, 0],
  ])('a helper that %s still reports what it spent: its finished steps plus the abandoned turn, never a made-up zero', async (_n, type, data, message, minIn, minOut) => {
    let h!: NativeSessionHost; let fired = false;
    // WHY inject on the helper's own session once it names itself: that is how the harness ends a run early
    h = await boot(hookedModel(() => h, RUN, () => {}));
    const events = record(h);
    h.on('transcript-event', (e: any) => {
      if (fired || !e.data?.agentId) return;
      const child = (h as any).live.get(e.data.agentId); if (!child) return;
      fired = true; child.session.emit('transcript-event', { type, sessionId: e.data.agentId, uuid: `child-${type}`, timestamp: 1, data });
    });
    const threw = await spawn(h, childBinding('child-model')).then(() => null, (e) => e); await h.drain('root-1');
    expect(fired).toBe(true); expect(String(threw?.message)).toMatch(message as RegExp);
    const reports = usageOf(events); expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ sessionId: 'root-1', data: { model: 'child-model' } });
    if (minIn) { expect(reports[0].data.usage.inputTokens).toBeGreaterThanOrEqual(minIn); expect(reports[0].data.usage.outputTokens).toBeGreaterThanOrEqual(minOut as number); expect(reports[0].data.usage.costUsd).toBeGreaterThan(0); }
    else expect(reports[0].data.usage.inputTokens).toBeLessThan(300_000);
  });

  it('the helper\'s own summarizing spend is folded into its reported run and priced', async () => {
    let h!: NativeSessionHost; let fired = false;
    h = await boot(hookedModel(() => h, RUN, (_n, child) => {
      if (fired || !child) return; fired = true;
      child.entry.session.emit('transcript-event', { type: 'compact-summary', sessionId: child.id, uuid: 'cs', timestamp: 1,
        data: { summary: 'earlier steps condensed', autoCompaction: true, usage: { inputTokens: 4000, outputTokens: 120, cacheReadTokens: 0, cacheCreationTokens: 0 } } });
    }));
    const events = record(h);
    await spawn(h, childBinding('child-model')); await h.drain('root-1');
    const u = usageOf(events)[0].data.usage;   // three steps (6000/600) plus the summarize call (4000/120)
    expect(u).toMatchObject({ inputTokens: 10_000, outputTokens: 720 });
    expect(u.costUsd).toBeCloseTo((10_000 / 1e6) * 3 + (720 / 1e6) * 15, 10);
  });

  /** WHY: the report needs BOTH sessions open; that check once had no "else", so a close racing the run silently left the chat's totals short. */
  it.each([
    ['the parent session was no longer live', 'parent'],
    ['the specialist session was no longer live', 'child'],
    ['neither session was still live', 'both'],
  ])('a spend that cannot reach its chat is logged, naming what was missing: %s', async (which, drop) => {
    const log = vi.spyOn(logger, 'log');
    onTestFinished(() => { afterRun.hook = null; log.mockRestore(); });
    let h!: NativeSessionHost; let childId = '';
    h = await boot(hookedModel(() => h, RUN, (n, child) => {
      // parent half: the chat vanishes as the final step begins (reaching into `live` is the only deterministic way to stage it)
      if (drop === 'parent' && n === RUN.length - 1) { childId = child!.id; (h as any).live.delete('root-1'); }
    }));
    if (drop !== 'parent') {
      // the entry vanishes the instant the run resolves, before pricing
      afterRun.hook = (cid) => { childId = cid; (h as any).live.delete(cid); if (drop === 'both') (h as any).live.delete('root-1'); };
    }
    const events = record(h);
    await spawn(h, childBinding('child-model')); await h.drain('root-1').catch(() => {});
    expect(usageOf(events)).toEqual([]);
    const call = log.mock.calls.find((c) => String(c[2]).includes('could not report'));
    expect(call?.[0]).toBe('ERROR');   // WHY: a lost spend must be logged as an error, not at a quieter level
    expect(call?.[2]).toContain(`(${which})`);   // collapsing the three explanations into one would fail here
    expect(call?.[3]).toMatchObject({ childId, parentId: 'root-1' });
  });
});
