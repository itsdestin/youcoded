// A specialist's spend belongs to the delegating session. It cannot ride the child's
// turn-complete (a stamped copy would end the parent's turn), so a `subagent-usage` event
// carries it. Pins the reducer half and the producer half.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs'; import * as path from 'path'; import * as os from 'os';
import { SUBAGENT_DISPLAY_TYPES, NativeSessionHost } from '../src/main/harness/native-session-host';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import type { ChatState } from '../src/renderer/state/chat-types';
import { NativeHome } from '../src/main/native-home';
import { SessionStore } from '../src/main/harness/session-store';
import { scriptedModel, stream, textChunks, toolCallChunk, finishChunk } from './helpers/scripted-model';
import { resolveSpecialist } from '../src/main/harness/specialists/registry';
import * as logger from '../src/main/logger';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';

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

const SID = 'p1';
const start = (): ChatState => chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: SID });

const subagentUsage = (uuid: string, usage: any) => ({
  type: 'TRANSCRIPT_SUBAGENT_USAGE' as const,
  sessionId: SID, uuid, timestamp: 1,
  parentAgentToolUseId: 'task-1', agentId: 'child-1',
  usage,
});

describe('subagent-usage — the reducer half', () => {
  it('is not smuggled in as a forwarded child turn-complete', () => {
    expect(SUBAGENT_DISPLAY_TYPES.has('turn-complete')).toBe(false);
  });

  it('folds a finished specialist into the parent session totals', () => {
    let s = start();
    s = chatReducer(s, subagentUsage('su1', {
      inputTokens: 5000, outputTokens: 400, cacheReadTokens: 100, cacheCreationTokens: 0, costUsd: 0.05, free: false,
    }) as any);
    const t = s.get(SID)!.totals;
    expect(t.inputTokens).toBe(5000);
    expect(t.outputTokens).toBe(400);
    expect(t.cacheReadTokens).toBe(100);
    expect(t.costUsd).toBeCloseTo(0.05, 10);
    expect(t.specialistCostUsd).toBeCloseTo(0.05, 10);
    expect(t.specialistRuns).toBe(1);
    expect(t.anyPriced).toBe(true);
  });

  it('marks the session unpriced when the specialist model has no published price', () => {
    let s = start();
    s = chatReducer(s, subagentUsage('su2', {
      inputTokens: 10, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: null, free: false,
    }) as any);
    expect(s.get(SID)!.totals.anyUnpriced).toBe(true);
    expect(s.get(SID)!.totals.costUsd).toBe(0);
  });

  it('marks the session free when the specialist ran on a local engine', () => {
    // `free` is resolved for the specialist's own model, not the parent's.
    let s = start();
    s = chatReducer(s, subagentUsage('su3', {
      inputTokens: 900, outputTokens: 90, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: null, free: true,
    }) as any);
    const t = s.get(SID)!.totals;
    expect(t.anyFree).toBe(true);
    expect(t.anyPriced).toBe(false);     // free is never a $0.00 bill
    expect(t.costUsd).toBe(0);
    expect(t.specialistRuns).toBe(1);
    // Free is not "no published price": a free run emits costUsd null AND free true, like a
    // free parent turn.
    expect(t.anyUnpriced).toBe(false);
  });

  it('counts one specialist exactly once, even on a duplicate delivery (replay overlapping live)', () => {
    let s = start();
    const ev = subagentUsage('su4', {
      inputTokens: 5000, outputTokens: 400, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0.05, free: false,
    });
    s = chatReducer(s, ev as any);
    s = chatReducer(s, ev as any);   // the same event again — resume replays what live already delivered
    const t = s.get(SID)!.totals;
    expect(t.inputTokens).toBe(5000);
    expect(t.costUsd).toBeCloseTo(0.05, 10);
    expect(t.specialistRuns).toBe(1);
  });

  it('an ORPHAN report — for a session this window does not hold — changes nothing and mints nothing', () => {
    const s = start();
    const after = chatReducer(s, {
      ...subagentUsage('su5', { inputTokens: 999999, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 9.99, free: false }),
      sessionId: 'a-session-this-window-never-had',
    } as any);
    expect(after).toBe(s);                              // same object — no snapshot churn
    expect(after.has('a-session-this-window-never-had')).toBe(false);
    expect(after.get(SID)!.totals.inputTokens).toBe(0);
  });

  // Task 23 item 3. The orphan branch drops a real dollar figure on the floor.
  // It should never happen (SESSION_INIT runs before any transcript event), so
  // if it ever does, the only trace anyone will have is this line.
  it('warns when an orphan report is dropped — that is money nothing counted', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    chatReducer(start(), {
      ...subagentUsage('su7', { inputTokens: 10, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0.5, free: false }),
      sessionId: 'a-session-this-window-never-had',
    } as any);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('a-session-this-window-never-had'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('subagent-usage'));
    warn.mockRestore();
  });

  // A duplicate delivery is normal (resume replays it) and must not warn.
  it('stays silent on a duplicate delivery — that one is normal, not a fault', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let s = start();
    const ev = subagentUsage('su8', { inputTokens: 10, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0.5, free: false });
    s = chatReducer(s, ev as any);
    s = chatReducer(s, ev as any);
    expect(warn).not.toHaveBeenCalled();
    expect(s.get(SID)!.totals.specialistRuns).toBe(1);
    warn.mockRestore();
  });

  it('is bookkeeping, not conversation: no timeline entry, and the parent turn stays open', () => {
    let s = start();
    s = chatReducer(s, {
      type: 'TRANSCRIPT_ASSISTANT_TEXT', sessionId: SID, uuid: 'a1', timestamp: 1, text: 'working on it',
    } as any);
    const before = s.get(SID)!;
    expect(before.currentTurnId).not.toBeNull();
    s = chatReducer(s, subagentUsage('su6', {
      inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0.01, free: false,
    }) as any);
    const after = s.get(SID)!;
    expect(after.timeline).toEqual(before.timeline);          // nothing added to the chat
    expect(after.currentTurnId).toBe(before.currentTurnId);   // the turn did NOT end
    expect(after.assistantTurns).toBe(before.assistantTurns);
    expect(after.totals.inputTokens).toBe(100);
  });

  it('is ignored by model-history rebuild — it is bookkeeping, not conversation', async () => {
    const { rebuildHistory } = await import('../src/main/harness/history-rebuild');
    const before = rebuildHistory([]);
    const after = rebuildHistory([{
      type: 'subagent-usage', sessionId: SID, uuid: 'x', timestamp: 1,
      data: { usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0 } },
    } as any]);
    expect(after).toEqual(before);
  });
});

// ---- the PRODUCER half: a real specialist run through the real host ---------
const EXPLORER = resolveSpecialist('explorer')!;

describe('subagent-usage — the producer half', () => {
  let root: string;
  let store: SessionStore;
  let host: NativeSessionHost;

  // Parent 'm' has no published price and the specialist's model does, so a cost can only
  // come from the child's rate.
  const PRICES: Record<string, any> = {
    'm': null,
    'child-model': { in: 3, out: 15 },
    'free-model': { in: 0, out: 0 },
  };

  // providerType is a parameter because "free" comes from the provider type and cost from
  // the rate card.
  function boot(scripts: any[][], providerType: string | null = null) {
    const model = scriptedModel(scripts);
    store = new SessionStore(new NativeHome(root));
    host = new NativeSessionHost(
      store, async () => model as any, async () => ({ contextLength: null, totalSlots: null }),
      async () => providerType as any, async () => null,
      async (binding) => PRICES[binding.modelId] ?? null,
    );
    return model;
  }

  // Two tool steps then a report — one turn, three steps, so run.usage is a
  // real SUM across steps rather than a single step's numbers.
  const RUN = [
    stream(toolCallChunk('c1', 'Glob', { pattern: '*.ts' }), finishChunk('tool-calls', 1000, 100)),
    stream(toolCallChunk('c2', 'Glob', { pattern: '*.md' }), finishChunk('tool-calls', 2000, 200)),
    stream(...textChunks('t', 'REPORT: found it'), finishChunk('stop', 3000, 300)),
  ];

  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-subusage-')); });
  afterEach(async () => { afterRun.hook = null; await host?.destroyAll(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); });

  async function runOne(childModelId: string, providerType: string | null = null) {
    boot(RUN, providerType);
    await host.create({ sessionId: 'root-1', cwd: root, binding: { providerId: 'openrouter', modelId: 'm' } });
    const seen: any[] = [];
    host.on('transcript-event', (e) => seen.push(e));
    const { childId } = await host.spawnSpecialist('root-1', {
      specialist: EXPLORER, prompt: 'find the config loader', workDir: root, parentToolCallId: 'tc-1',
      binding: { providerId: 'openrouter', modelId: childModelId },
      token: { parentId: 'root-1', writer: false }, description: 'find it',
    } as any);
    await host.drain('root-1');
    return { seen, childId };
  }

  // A stopped or failed run must still report what it spent.
  describe('a run that does not finish still reports what it spent', () => {
    /** Run a specialist, injecting one event on the CHILD's own session as soon
     *  as the child names itself — which is how the harness ends a run early. */
    async function runInterruptedBy(data: Record<string, unknown>, type: 'user-interrupt' | 'session-error') {
      boot(RUN);
      await host.create({ sessionId: 'root-1', cwd: root, binding: { providerId: 'openrouter', modelId: 'm' } });
      const seen: any[] = [];
      let injected = false;
      host.on('transcript-event', (e: any) => {
        seen.push(e);
        if (injected || !e.data?.agentId) return;
        const child = (host as any).live.get(e.data.agentId);
        if (!child) return;
        injected = true;
        child.session.emit('transcript-event', {
          type, sessionId: e.data.agentId, uuid: `child-${type}`, timestamp: 1, data,
        });
      });
      let threw: unknown;
      try {
        await host.spawnSpecialist('root-1', {
          specialist: EXPLORER, prompt: 'find the config loader', workDir: root, parentToolCallId: 'tc-1',
          binding: { providerId: 'openrouter', modelId: 'child-model' },
          token: { parentId: 'root-1', writer: false }, description: 'find it',
        } as any);
      } catch (err) { threw = err; }
      await host.drain('root-1');
      expect(injected).toBe(true);
      return { seen, threw };
    }

    const SPENT = { inputTokens: 300_000, outputTokens: 8_000, cacheReadTokens: 0, cacheCreationTokens: 0 };

    it('a STOPPED specialist reports the tokens its completed steps already spent', async () => {
      const { seen, threw } = await runInterruptedBy({ usage: SPENT }, 'user-interrupt');
      // The run still fails — this fix changes the accounting, not the outcome.
      expect(String((threw as Error)?.message)).toMatch(/stopped before it could report/);

      const reports = seen.filter((e) => e.type === 'subagent-usage');
      expect(reports).toHaveLength(1);
      // The abandoned turn's 300k counts, on top of completed turns.
      expect(reports[0].data.usage.inputTokens).toBeGreaterThanOrEqual(300_000);
      expect(reports[0].data.usage.outputTokens).toBeGreaterThanOrEqual(8_000);
      // …and priced at the CHILD's own model, exactly like a finished run.
      expect(reports[0].data.usage.costUsd).toBeGreaterThan(0);
      expect(reports[0].data.model).toBe('child-model');
      expect(reports[0].sessionId).toBe('root-1');
    });

    it('a FAILED specialist reports it too', async () => {
      const { seen, threw } = await runInterruptedBy(
        { text: 'the provider gave up', usage: SPENT }, 'session-error',
      );
      expect(String((threw as Error)?.message)).toMatch(/the provider gave up/);
      const reports = seen.filter((e) => e.type === 'subagent-usage');
      expect(reports).toHaveLength(1);
      expect(reports[0].data.usage.inputTokens).toBeGreaterThanOrEqual(300_000);
    });

    it('a run that measured nothing reports nothing — never a fabricated zero', async () => {
      // No usage on the ending event. The run's own completed steps are still
      // counted (RUN's first step lands before the injection), but nothing is
      // invented for the abandoned one.
      const { seen } = await runInterruptedBy({}, 'user-interrupt');
      const reports = seen.filter((e) => e.type === 'subagent-usage');
      expect(reports).toHaveLength(1);
      expect(reports[0].data.usage.inputTokens).toBeLessThan(300_000);
    });
  });

  // A child's compaction spend must be counted: compact-summary is not a display type, and
  // specialists on small windows compact often.
  it('folds the CHILD\'s own compaction spend into the run it reports', async () => {
    boot(RUN);
    await host.create({ sessionId: 'root-1', cwd: root, binding: { providerId: 'openrouter', modelId: 'm' } });
    const seen: any[] = [];
    let injected = false;
    host.on('transcript-event', (e: any) => {
      seen.push(e);
      // The first stamped child event names the child; emit a compaction on its
      // OWN session, which is exactly what maybeCompact does mid-run.
      if (injected || !e.data?.agentId) return;
      const child = (host as any).live.get(e.data.agentId);
      if (!child) return;
      injected = true;
      child.session.emit('transcript-event', {
        type: 'compact-summary', sessionId: e.data.agentId, uuid: 'child-compact-1', timestamp: 1,
        data: {
          summary: 'earlier steps condensed', autoCompaction: true,
          usage: { inputTokens: 4000, outputTokens: 120, cacheReadTokens: 0, cacheCreationTokens: 0 },
        },
      });
    });
    await host.spawnSpecialist('root-1', {
      specialist: EXPLORER, prompt: 'find the config loader', workDir: root, parentToolCallId: 'tc-1',
      binding: { providerId: 'openrouter', modelId: 'child-model' },
      token: { parentId: 'root-1', writer: false }, description: 'find it',
    } as any);
    await host.drain('root-1');

    expect(injected).toBe(true);
    const ev = seen.filter((e) => e.type === 'subagent-usage')[0];
    // The run's three steps (6000/600) PLUS the summarize call (4000/120).
    expect(ev.data.usage.inputTokens).toBe(10_000);
    expect(ev.data.usage.outputTokens).toBe(720);
    // …and it is priced, so the parent's Cost chip moves with it.
    expect(ev.data.usage.costUsd).toBeCloseTo((10_000 / 1e6) * 3 + (720 / 1e6) * 15, 10);
  });

  it('reports the finished specialist\'s summed spend to the PARENT, exactly once, priced at the CHILD\'s model', async () => {
    const { seen, childId } = await runOne('child-model');
    const reports = seen.filter((e) => e.type === 'subagent-usage');
    expect(reports).toHaveLength(1);
    const ev = reports[0];
    expect(ev.sessionId).toBe('root-1');            // the PARENT's stream
    expect(ev.data.agentId).toBe(childId);
    expect(ev.data.parentAgentToolUseId).toBe('tc-1');
    expect(ev.data.model).toBe('child-model');
    // Summed across the run's three steps (1000+2000+3000 / 100+200+300).
    expect(ev.data.usage.inputTokens).toBe(6000);
    expect(ev.data.usage.outputTokens).toBe(600);
    // (6000/1e6)*3 + (600/1e6)*15 = 0.018 + 0.009
    expect(ev.data.usage.costUsd).toBeCloseTo(0.027, 10);
    expect(ev.data.usage.free).toBe(false);
    // The child's own turn-complete is NEVER re-emitted under the parent's id —
    // that is what would double-count this exact spend.
    expect(seen.filter((e) => e.type === 'turn-complete')).toEqual([]);
  });

  it('says the specialist was FREE when it ran on a model that costs nothing', async () => {
    const { seen } = await runOne('free-model');
    const ev = seen.find((e) => e.type === 'subagent-usage');
    expect(ev.data.usage.free).toBe(true);
    expect(ev.data.usage.costUsd).toBeNull();   // free is never a $0.00 bill
  });

  it('persists the report on the PARENT\'s record, so a resume replays it', async () => {
    const { childId } = await runOne('child-model');
    const parentEvents = store.readEvents('root-1', root).filter((e) => e.type === 'subagent-usage');
    expect(parentEvents).toHaveLength(1);
    expect(parentEvents[0].data.usage?.inputTokens).toBe(6000);
    expect(parentEvents[0].data.usage?.costUsd).toBeCloseTo(0.027, 10);
    expect(parentEvents[0].data.agentId).toBe(childId);
    // And it comes back out of getHistory() — the exact list the replay handler
    // streams to a resuming window.
    expect((await host.getHistoryAsync('root-1'))!.filter((e) => e.type === 'subagent-usage')).toHaveLength(1);
  });

  // Type says free but the model id has a published rate: `free` wins, and a free run is
  // null, never $0.00.
  it('never reports a specialist run as billed AND free', async () => {
    const { seen } = await runOne('child-model', 'local-engine');
    const ev = seen.find((e) => e.type === 'subagent-usage');
    expect(ev.data.usage.free).toBe(true);
    expect(ev.data.usage.costUsd).toBeNull();
  });

  // A teardown race can leave no price card; the parent's total then runs short, so log it.
  it('says so in the log when a finished specialist\'s spend cannot reach its parent', async () => {
    const logSpy = vi.spyOn(logger, 'log');
    store = new SessionStore(new NativeHome(root));
    let call = 0;
    let childId = '';
    // Drops the PARENT's live entry as the child's final step begins. The child half is the
    // likelier one in production (destroy(parent) removes children first) and can go missing
    // after runSpecialist returns; the next test stages it.
    const model = new MockLanguageModelV4({
      doStream: async () => {
        const chunks = RUN[Math.min(call, RUN.length - 1)];
        call++;
        if (call === RUN.length) {
          for (const [id, entry] of (host as any).live as Map<string, any>) {
            if (entry.parentSessionId === 'root-1') childId = id;
          }
          (host as any).live.delete('root-1');
        }
        return { stream: simulateReadableStream({ chunks }) };
      },
    });
    host = new NativeSessionHost(
      store, async () => model as any, async () => ({ contextLength: null, totalSlots: null }),
      async () => null, async () => null,
      async (binding) => PRICES[binding.modelId] ?? null,
    );
    await host.create({ sessionId: 'root-1', cwd: root, binding: { providerId: 'openrouter', modelId: 'm' } });
    const seen: any[] = [];
    host.on('transcript-event', (e) => seen.push(e));
    await host.spawnSpecialist('root-1', {
      specialist: EXPLORER, prompt: 'find the config loader', workDir: root, parentToolCallId: 'tc-1',
      binding: { providerId: 'openrouter', modelId: 'child-model' },
      token: { parentId: 'root-1', writer: false }, description: 'find it',
    } as any);
    await host.drain('root-1');

    expect(childId).not.toBe('');
    // Nothing was reported — that is the condition being logged, not a bug here.
    expect(seen.filter((e) => e.type === 'subagent-usage')).toEqual([]);
    // ...and the log names WHICH half was missing. It states only what was
    // looked up and found absent — never a guessed cause
    // (docs/error-message-standards.md).
    expect(logSpy).toHaveBeenCalledWith(
      'ERROR', 'NativeSessionHost',
      "could not report a specialist's spend to its parent (the parent session was no longer live) — the parent's session totals will be short by this run",
      expect.objectContaining({ childId, parentId: 'root-1' }),
    );
    logSpy.mockRestore();
  });

  // The child half of the race, which also pins a second of the three `missing` phrases.
  it('names the SPECIALIST half when the child is the session that went missing', async () => {
    const logSpy = vi.spyOn(logger, 'log');
    boot(RUN);
    await host.create({ sessionId: 'root-1', cwd: root, binding: { providerId: 'openrouter', modelId: 'm' } });
    // Remove the child's live entry the moment the run resolves: after throwIfEnded's last
    // check, before the spend is priced.
    let childId = '';
    afterRun.hook = (cid) => {
      childId = cid;
      (host as any).live.delete(cid);   // the child goes; the parent stays live
    };
    const seen: any[] = [];
    host.on('transcript-event', (e) => seen.push(e));
    await host.spawnSpecialist('root-1', {
      specialist: EXPLORER, prompt: 'find the config loader', workDir: root, parentToolCallId: 'tc-1',
      binding: { providerId: 'openrouter', modelId: 'child-model' },
      token: { parentId: 'root-1', writer: false }, description: 'find it',
    } as any);
    await host.drain('root-1');

    expect(childId).not.toBe('');
    expect(seen.filter((e) => e.type === 'subagent-usage')).toEqual([]);
    // Names the CHILD, not the parent — the parent is right there and live, so
    // saying the parent had gone would be a false statement of cause.
    expect(logSpy).toHaveBeenCalledWith(
      'ERROR', 'NativeSessionHost',
      "could not report a specialist's spend to its parent (the specialist session was no longer live) — the parent's session totals will be short by this run",
      expect.objectContaining({ childId, parentId: 'root-1' }),
    );
    logSpy.mockRestore();
  });

  // The third `missing` phrase: both sessions gone (destroy or destroyAll before pricing).
  it('says NEITHER was live when both entries are gone by the time the spend is priced', async () => {
    const logSpy = vi.spyOn(logger, 'log');
    boot(RUN);
    await host.create({ sessionId: 'root-1', cwd: root, binding: { providerId: 'openrouter', modelId: 'm' } });
    // The same post-return hook the test above uses, dropping BOTH entries: the
    // window opens after throwIfEnded's last check and before the spend is
    // priced, which is the only place this arm can be observed.
    let childId = '';
    afterRun.hook = (cid) => {
      childId = cid;
      (host as any).live.delete(cid);        // the child goes...
      (host as any).live.delete('root-1');   // ...and so does the parent
    };
    const seen: any[] = [];
    host.on('transcript-event', (e) => seen.push(e));
    await host.spawnSpecialist('root-1', {
      specialist: EXPLORER, prompt: 'find the config loader', workDir: root, parentToolCallId: 'tc-1',
      binding: { providerId: 'openrouter', modelId: 'child-model' },
      token: { parentId: 'root-1', writer: false }, description: 'find it',
    } as any);
    await host.drain('root-1');

    expect(childId).not.toBe('');
    expect(seen.filter((e) => e.type === 'subagent-usage')).toEqual([]);
    // Names BOTH. Picking either half here would be a true sentence that reads
    // as a false one — "the parent session was no longer live" tells the reader
    // the child was still there, and it wasn't.
    expect(logSpy).toHaveBeenCalledWith(
      'ERROR', 'NativeSessionHost',
      "could not report a specialist's spend to its parent (neither session was still live) — the parent's session totals will be short by this run",
      expect.objectContaining({ childId, parentId: 'root-1' }),
    );
    logSpy.mockRestore();
  });
});
