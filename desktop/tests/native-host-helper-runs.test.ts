// A chat hires a helper ("specialist") and waits for it, or lets it run in the background: what the chat shows while it
// works, what it hands back, how it fails, what it never leaves behind, how long reports are cut and where the rest is
// kept, when a quiet helper is flagged, and what the run feed says about each run. Everything runs through the real
// NativeSessionHost with a real ledger on disk; helper spend/cost is in native-host-helper-usage.test.ts.
import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'fs'; import * as path from 'path';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import type { NativeSessionHost } from '../src/main/harness/native-session-host';
import { createTaskTool } from '../src/main/harness/tools/task';
import type { SpecialistDefinition, SpecialistRoster } from '../src/main/harness/specialists/registry';
import { SPECIALIST_IDLE_STALE_MS, SPECIALIST_IN_TOOL_STALE_MS } from '../src/main/harness/specialists/limits';
import { OWNER, RAW_REPORT_CAP_CHARS, toRunView } from '../src/main/harness/specialists/delegation-ledger';
import type { DelegationRecord } from '../src/main/harness/specialists/delegation-ledger';
import { computeReportBudget } from '../src/main/harness/specialists/report-budget';
import { APPROX_CHARS_PER_TOKEN } from '../src/main/harness/message-size';
import { scriptedModel, stream, textChunks, multiDeltaTextChunks, reasoningChunks, toolCallChunk, finishChunk } from './helpers/scripted-model';
import { withRig, open, talk, record, injected, seedRecord, rowOf, ledgerOf, gate, entryOf, delayedStream, CHUNKS } from './helpers/native-host';
import { EXPLORER, TWO_TOOLS_THEN_REPORT, reportScript, liveChild, hookedModel, spawn, spawnBackground } from './helpers/helper-run-rig';

const scripted = (scripts: any[][]) => { const m = scriptedModel(scripts); return async () => m as any; };
const DISPLAY = ['tool-use', 'tool-result', 'assistant-text', 'assistant-thinking'];

describe('a helper the chat waits for', () => {
  const t = withRig();
  const boot = async (model: any, o: Parameters<typeof t.make>[0] = {}) => { const h = t.make({ model, ...o }); await open(h, t.root, 'root-1'); return h; };
  const childRow = async (h: NativeSessionHost) => (await (h as any).store.listAsync({ includeChildren: true })).find((r: any) => r.parentSessionId === 'root-1');
  /** WHY three places: a leaked helper would stay in the live map, in the chat's children set, or hold the writer slot. */
  const expectGone = (h: NativeSessionHost, id: string) => {
    expect((h as any).live.has(id)).toBe(false);
    expect((h as any).childrenOf.get('root-1')?.has(id)).toBeFalsy();
    expect((h as any).activeWriterChild.has('root-1')).toBe(false);
  };

  it('the chat sees the helper\'s steps as display copies, the helper keeps its own saved record, and nothing is left running afterwards', async () => {
    const script = [
      stream(...textChunks('r', 'sure, one moment'), finishChunk('stop')),   // the chat's own turn
      stream(...reasoningChunks('r1', 'weighing which file to check first'), toolCallChunk('c1', 'Glob', { pattern: '*.ts' }), finishChunk('tool-calls')),
      stream(toolCallChunk('c2', 'Glob', { pattern: '*.md' }), finishChunk('tool-calls')),
      stream(...multiDeltaTextChunks('t', 'REPORT: found it ', 'at src/x.ts'), finishChunk('stop')),
    ];
    let h!: NativeSessionHost;
    // WHY synthetic events on the helper's own session: a status heartbeat, a stall countdown and a "preparing tool"
    // notice are the three text-less thinking shapes; shown under the chat they would read as the CHAT's status.
    h = await boot(hookedModel(() => h, script, (n, child) => {
      if (n !== 1 || !child) return;
      for (const data of [{}, { stallWarning: { retryInMs: 5000, willRetry: true } }, { toolPreparing: { toolCallId: 'x', toolName: 'Glob', chars: 3 } }])
        child.entry.session.emit('transcript-event', { type: 'assistant-thinking', sessionId: child.id, uuid: `syn-${Math.random()}`, timestamp: Date.now(), data });
    }), { home: true });
    const released: string[] = []; h.setModelReleasedHandler((id) => released.push(id));
    const events = record(h);
    await talk(h, 'root-1', 'go');
    const fresh = vi.spyOn((h as any).specialistCatalog, 'ensureFresh');
    const mark = events.length;
    const sub = path.join(t.root, 'child-sub'); fs.mkdirSync(sub);

    const { childId, report } = await spawn(h, { workDir: sub });
    const during = events.slice(mark);
    const stamped = during.filter((e) => e.data?.agentId === childId && e.type !== 'subagent-usage');
    expect(stamped.every((e) => e.sessionId === 'root-1' && e.data.parentAgentToolUseId === 'tc-1' && DISPLAY.includes(e.type))).toBe(true);
    expect(stamped.filter((e) => e.type === 'tool-use')).toHaveLength(2);
    expect(stamped.filter((e) => e.type === 'tool-result')).toHaveLength(2);
    // reasoning only when it has words; the same part id on every piece of one text so the screen can join them
    const thinking = stamped.filter((e) => e.type === 'assistant-thinking');
    expect(thinking.map((e) => e.data.text)).toEqual(['weighing which file to check first']);
    const textParts = stamped.filter((e) => e.type === 'assistant-text');
    expect(textParts.length).toBeGreaterThanOrEqual(2); expect(new Set(textParts.map((e) => e.data.partId)).size).toBe(1);
    // WHY: a copied turn-complete would end the CHAT's turn and feed the title/model bookkeeping under the chat's id
    expect(during.filter((e) => ['turn-complete', 'session-error', 'user-message'].includes(e.type) || e.sessionId === childId)).toEqual([]);

    const store = (h as any).store;
    const own = store.readEvents(childId, sub);
    expect(own.map((e: any) => e.type)).toContain('turn-complete');
    expect(own.filter((e: any) => e.type === 'user-message')).toHaveLength(1);   // a real report means no reminder was sent
    await h.drain('root-1');
    expect(store.readEvents('root-1', t.root).filter((e: any) => e.data?.agentId && e.type !== 'subagent-usage')).toEqual([]);
    expect(report).toContain('REPORT: found it at src/x.ts');
    expect(report).toMatch(/## Report from \w+ the \w+ Explorer/); expect(report).toContain(`[specialist session ${childId}]`);

    // WHY: the roster is re-read for the chat's own turns only; a helper's turn in its own folder must not add cache entries
    expect(fresh.mock.calls.filter(([cwd]) => cwd === sub)).toEqual([]);
    expectGone(h, childId);
    expect(h.sessionsForModel('m')).toEqual(['root-1']);
    expect((await h.listAsync()).map((r) => r.sessionId)).toEqual(['root-1']);
    expect((await store.listAsync({ includeChildren: true })).some((r: any) => r.sessionId === childId)).toBe(true);
    await h.destroy('root-1'); expect(released).toEqual(['m']);
  });

  it.each([
    ['a provider error mid-run', [stream(toolCallChunk('c1', 'Glob', { pattern: '*.ts' }), finishChunk('tool-calls')), stream({ type: 'error', error: new Error('llama-server dropped the connection') })], /llama-server dropped the connection/],
    ['still silent after its one reminder', [stream(finishChunk('stop'))], /no final message|without producing a report/i],
  ])('%s: the real reason comes back, no error is shown under the chat, and the helper is cleaned up', async (_n, script, reason) => {
    const released: string[] = [];
    const h = await boot(scripted(script as any[][])); h.setModelReleasedHandler((id) => released.push(id));
    const events = record(h, 'session-error');
    await expect(spawn(h)).rejects.toThrow(reason as RegExp);
    expect(events).toEqual([]);
    const child = await childRow(h); expect(child).toBeDefined(); expectGone(h, child.sessionId);
    await h.destroy('root-1'); expect(released).toEqual(['m']);
  });

  it('an empty answer gets exactly one reminder, and the second answer is taken as the report', async () => {
    // two empty streams = the harness's own silent retry also came back empty, so the turn really ended without a report
    const h = await boot(scripted([stream(finishChunk('stop')), stream(finishChunk('stop')), reportScript('REPORT: after the nudge')]));
    const { childId, report } = await spawn(h);
    expect(report).toContain('REPORT: after the nudge');
    const said = (h as any).store.readEvents(childId, t.root).filter((e: any) => e.type === 'user-message');
    expect(said).toHaveLength(2); expect(said[1].data.text).toMatch(/final message is your report/i);
  });

  it('bookkeeping that cannot be saved never costs the run: a lost "finished" mark keeps the report, a lost "started" mark still cleans up', async () => {
    const h = await boot(scripted(TWO_TOOLS_THEN_REPORT), { home: true });
    const ledger = ledgerOf(h); const real = ledger.update.bind(ledger);
    let sawCompletion = false;
    ledger.update = async (...a: any[]) => { if (a[3]?.status === 'completed') { sawCompletion = true; throw new Error('simulated lock exhaustion'); } return real(...a); };
    const { childId, report } = await spawn(h);
    expect(sawCompletion).toBe(true); expect(report).toContain('REPORT: found it at src/x.ts');
    expect(rowOf(h, t.root, 'root-1', childId)?.status).not.toBe('failed');   // not relabelled a failure

    ledger.recordStart = async () => { throw new Error('simulated lock exhaustion'); };
    await expect(spawn(h, { parentToolCallId: 'tc-2' })).rejects.toThrow(/simulated lock exhaustion/);
    const failed = (await (h as any).store.listAsync({ includeChildren: true })).filter((r: any) => r.parentSessionId === 'root-1' && r.sessionId !== childId);
    expect(failed).toHaveLength(1); expectGone(h, failed[0].sessionId);
  });

  it('pressing Stop while a helper works ends the Task with a "stopped" error and records the helper as interrupted, not failed', async () => {
    // WHY slow: the Stop has to land while the helper is still mid-reply
    const h = await boot(async () => new MockLanguageModelV4({ doStream: async () => ({ stream: delayedStream(CHUNKS, 80) }) }) as any, { home: true });
    const events = record(h);
    const settled = spawn(h).then(() => 'ok', (e) => e);
    await vi.waitFor(() => expect(events.some((e) => e.data?.agentId)).toBe(true));
    h.interrupt('root-1');
    expect(String(await settled)).toMatch(/stopped/);
    await vi.waitFor(() => expect(ledgerOf(h).listFor(t.root, 'root-1')[0].status).toBe('interrupted'));
    expect(ledgerOf(h).listFor(t.root, 'root-1')[0].failureText).toBeUndefined();
  });

  it('a running helper keeps the tools it was hired with when the helper file is widened mid-run; only the next Task description shows the change', async () => {
    const v1: SpecialistDefinition = { id: 'custom-helper', displayName: 'Custom Helper', description: 'A file-defined helper.', systemPrompt: 'Help.', allowedTools: ['Read'],
      charter: 'read-only', reportBudgetTokens: 500, source: 'personal', grantScope: 'user' };
    let tools: string[] = []; let h!: NativeSessionHost;
    h = await boot(hookedModel(() => h, [reportScript('REPORT: done')], (_n, child) => { if (child) tools = [...child.entry.session.toolByName.keys()]; }), { home: true });
    await spawn(h, { specialist: v1 });
    expect(tools).toEqual(['Read']);
    const v2 = { ...v1, allowedTools: ['Read', 'Bash'], charter: 'read-write' } as SpecialistDefinition;
    const roster: SpecialistRoster = { list: () => [v2], resolve: (id) => (id === 'custom-helper' ? v2 : undefined) };
    expect(createTaskTool(roster).description).toMatch(/custom-helper[^\n]*Bash/);
    expect(tools).toEqual(['Read']);
  });

  /** A report is cut to the helper's budget; the whole text is kept in a file when there is somewhere to keep it, and
   *  the note to the model never points at a file that is not there. */
  it.each([
    { name: 'over budget, saved to a file', body: 'y'.repeat(20_000), home: true, breakWrite: false, truncated: true, saved: true },
    { name: 'fits the budget: no file', body: 'short', home: true, breakWrite: false, truncated: false, saved: false },
    { name: 'over budget but the file cannot be written', body: 'y'.repeat(20_000), home: true, breakWrite: true, truncated: true, saved: false },
    { name: 'far over budget with no storage', body: 'x'.repeat(60_000), home: false, breakWrite: false, truncated: true, saved: false },
  ])('a report that is $name', async ({ body, home, breakWrite, truncated, saved }) => {
    const full = `REPORT: found it\n${body}`;
    const h = await boot(scripted([reportScript(full)]), { home });
    if (breakWrite) vi.spyOn((h as any).nativeHome, 'writeSessionArtifact').mockImplementation(() => { throw new Error('simulated disk full'); });
    const { childId, report } = await spawn(h);
    expect(report).toContain('REPORT: found it');
    expect(/truncated/i.test(report)).toBe(truncated);
    if (!truncated) expect(report).toContain(`[specialist session ${childId}]`);
    if (truncated) expect(report.length).toBeLessThan(full.length / 2);
    const m = report.match(/saved to: (.+?) [—-] Read it/);
    expect(!!m).toBe(saved);
    if (saved) {
      expect(fs.readFileSync(m![1], 'utf8')).toBe(full);
      expect(rowOf(h, t.root, 'root-1', childId).reportPath).toBe(m![1]);   // the saved row names the same file
    } else if (home) expect(rowOf(h, t.root, 'root-1', childId).reportPath).toBeUndefined();
  });

  /** After the helper's own second automatic summary, the chat nudges it once to wrap up; manual summaries never count. */
  it.each([
    ['the second automatic summary', [1, 1, 0], true, 1],
    ['a third automatic summary later on', [1, 1, 1], true, 1],
    ['only one automatic summary', [1, 0, 0], true, 0],
    ['two manual summaries', [1, 1, 0], false, 0],
  ])('%s steers the helper to finish %#', async (_n, perStep, auto, steers) => {
    let h!: NativeSessionHost; let spy: ReturnType<typeof vi.spyOn> | undefined;
    h = await boot(hookedModel(() => h, TWO_TOOLS_THEN_REPORT, (n, child) => {
      if (!child) return;
      spy ??= vi.spyOn(child.entry.session, 'postSteer');
      for (let i = 0; i < (perStep[n] ?? 0); i++)
        child.entry.session.emit('transcript-event', { type: 'compact-summary', sessionId: child.id, uuid: `c-${n}-${i}`, timestamp: Date.now(), data: { summary: 's', ...(auto ? { autoCompaction: true } : {}) } });
    }));
    await spawn(h);
    expect(spy!).toHaveBeenCalledTimes(steers);
    if (steers) expect(spy!.mock.calls[0][0]).toMatch(/stop new exploration|finish with your report/i);
  });
});

describe('a quiet helper is flagged, never stopped', () => {
  const t = withRig();
  afterEach(() => { vi.useRealTimers(); });
  // WHY a scoped list: setImmediate must stay real or the helper's first turn never starts
  const fake = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });

  /** Starts a helper whose first step hangs until released: either the model request, or a real Glob call. */
  async function hang(mode: 'request' | 'tool') {
    const started = gate(), release = gate(); let h!: NativeSessionHost; let id = '';
    h = t.make({ home: true, model: hookedModel(() => h, mode === 'tool' ? [stream(toolCallChunk('t1', 'Glob', { pattern: '*.ts' }), finishChunk('tool-calls')), reportScript('REPORT: done')] : [reportScript('REPORT: done')], async (n, child) => {
      if (n !== 0) return;
      id = child!.id;
      if (mode === 'tool') {
        // WHY patch the tool, not the request: a request in flight has its own watchdog heartbeats, which (correctly) count as activity
        const tool = child!.entry.session.toolByName.get('Glob'); const real = tool.execute.bind(tool);
        tool.execute = async (...a: any[]) => { started.resolve(); await release.promise; return real(...a); };
      } else { started.resolve(); await release.promise; }
    }) });
    await open(h, t.root, 'root-1');
    const ledger = ledgerOf(h); const real = ledger.updateIfRunning.bind(ledger); let last: Promise<void> = Promise.resolve();
    ledger.updateIfRunning = async (...a: any[]) => { last = real(...a); return last; };
    const run = spawn(h);
    await started.promise;
    const stale = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await last; return rowOf(h, t.root, 'root-1', id)?.stale; };
    return { h, run, release: release.resolve, stale, id: () => id, emit: (ev: any) => { liveChild(h)!.entry.session.emit('transcript-event', { sessionId: id, timestamp: Date.now(), ...ev }); return last; } };
  }

  it('after two minutes of silence it is flagged, a sign of life (even a text-less heartbeat) resets the clock, and the next real event unflags it', async () => {
    fake();
    const x = await hang('request');
    expect(await x.stale(90_000)).not.toBe(true);
    await x.emit({ type: 'assistant-thinking', uuid: 'hb', data: {} });                    // a slow prefill is not a stuck helper
    expect(await x.stale(90_000)).not.toBe(true);                                          // 180s in, but only 90s since the heartbeat
    expect(await x.stale(40_000)).toBe(true);                                              // the clock does eventually trip
    await x.emit({ type: 'assistant-text', uuid: 'wake', data: { text: 'still working', partId: 't2' } });
    expect(rowOf(x.h, t.root, 'root-1', x.id()).stale).toBe(false);
    x.release(); expect((await x.run).report).toContain('REPORT: done');
  });

  it('a helper inside a long tool call gets the longer limit, and going stale never aborts or fails it', async () => {
    fake();
    const x = await hang('tool');
    expect(await x.stale(SPECIALIST_IDLE_STALE_MS + 60_000)).not.toBe(true);
    expect(await x.stale(SPECIALIST_IN_TOOL_STALE_MS - SPECIALIST_IDLE_STALE_MS - 60_000 + 10_000)).toBe(true);
    // WHY real clock for the rest: waiting under fake timers drives the staleness clock being observed
    vi.useRealTimers();
    x.release();
    expect((await x.run).report).toContain('REPORT: done');
    await vi.waitFor(() => expect(rowOf(x.h, t.root, 'root-1', x.id()).status).toBe('completed'));
    expect((x.h as any).live.has(x.id())).toBe(false);
  });
});

describe('a helper launched in the background', () => {
  const t = withRig();
  const huge = (c: string) => c.repeat(RAW_REPORT_CAP_CHARS + 5_000);
  /** Both models: the chat's own turn (cache key is the chat id) is gated by the test; everything else is the helper. */
  async function gated(child: any[]) {
    const entered = gate(), release = gate();
    const parent = new MockLanguageModelV4({ doStream: async () => { entered.resolve(); await release.promise; return { stream: simulateReadableStream({ chunks: reportScript('parent turn done') }) }; } });
    const kid = scriptedModel(child);
    const h = t.make({ home: true, model: async (_b: any, o: any) => (o?.cacheKey === 'root-1' ? parent : kid) as any });
    await open(h, t.root, 'root-1');
    return { h, entered: entered.promise, release: release.resolve };
  }
  const boot = async (script: any[], o: Parameters<typeof t.make>[0] = {}) => { const h = t.make({ home: true, model: scripted([script]), ...o }); await open(h, t.root, 'root-1'); return h; };
  const settleDelivery = async (h: NativeSessionHost) => { await vi.waitFor(() => expect(entryOf(h, 'root-1')).toBeDefined()); await entryOf(h, 'root-1')?.running; };

  it('launching returns at once with a name while the helper runs, and its report waits for the chat\'s reply to finish before joining the conversation', async () => {
    const { h, entered, release } = await gated([reportScript('REPORT: child done')]);
    const events = record(h);
    expect(h.send('root-1', 'go').status).toBe('sent'); await entered;
    const { childId, title } = await spawnBackground(h);
    expect(title).toBeTruthy();
    expect(entryOf(h, childId)?.inFlight).toBe(true);   // launched, not finished
    await vi.waitFor(() => expect(rowOf(h, t.root, 'root-1', childId)?.status).toBe('completed'));
    expect(injected(events)).toEqual([]); expect(h.isIdle('root-1')).toBe(false);   // finished, but the chat is mid-reply: nothing spliced in
    release(); await entryOf(h, 'root-1').running;
    await vi.waitFor(() => expect(injected(events)).toHaveLength(1));
    const at = events.indexOf(injected(events)[0]);
    expect(injected(events)[0].type).toBe('user-message'); expect(injected(events)[0].data.text).toContain('## Report from');
    // after the chat's finished text, before its turn closes
    expect(at).toBeGreaterThan(events.findIndex((e) => e.type === 'assistant-text' && e.data.text === 'parent turn done'));
    expect(at).toBeLessThan(events.findIndex((e) => e.type === 'turn-complete' && !e.data?.agentId));
    await settleDelivery(h);
  });

  it('a helper that dies mid-run reports a failure (with the real reason), not silence', async () => {
    const h = await boot(stream({ type: 'error', error: new Error('llama-server dropped the connection') }));
    const events = record(h);
    const { childId } = await spawnBackground(h);
    await vi.waitFor(() => expect(injected(events)).toHaveLength(1));
    expect(injected(events)[0].data.text).toMatch(/failed/i); expect(injected(events)[0].data.text).toContain(childId);
    expect(rowOf(h, t.root, 'root-1', childId)).toMatchObject({ status: 'failed', failureText: expect.stringMatching(/dropped the connection/) });
    await settleDelivery(h);
  });

  it('several finished helpers share the chat\'s remaining room: each report is cut to its share, not the single-helper budget', async () => {
    const h = await boot(stream(finishChunk('stop')), { context: async () => ({ contextLength: 3500, totalSlots: null }) });
    // WHY a known used amount: the estimate of the assembled prompt would make the remaining room unpredictable
    entryOf(h, 'root-1').session._contextUsedTokens = 500;
    for (const childId of ['child-a', 'child-b']) await seedRecord(h, t.root, 'root-1', { childId, rawReport: 'x'.repeat(60_000), steps: 3 } as any);
    const events = record(h);
    (h as any).deliveries.queueDelivery('root-1');
    await vi.waitFor(() => expect(injected(events)).toHaveLength(2));
    const solo = computeReportBudget({ staticCapTokens: EXPLORER.reportBudgetTokens, parentRemainingTokens: 3000, concurrentReporters: 1 });
    const shared = computeReportBudget({ staticCapTokens: EXPLORER.reportBudgetTokens, parentRemainingTokens: 3000, concurrentReporters: 2 });
    expect(shared).toBeLessThan(solo);
    for (const e of injected(events)) {
      expect(e.data.text.length).toBeLessThan(solo * APPROX_CHARS_PER_TOKEN);
      expect(e.data.text.length).toBeGreaterThan(shared * APPROX_CHARS_PER_TOKEN * 0.5);
    }
    await settleDelivery(h);
  });

  it.each([[true], [false]])('a report too big for the saved row is kept whole in a file, written once; the chat is told the real size and where to find it (file readable later=%s)', async (readable) => {
    const body = huge(readable ? 'z' : 'q');
    const h = await boot(reportScript(body));
    const write = vi.spyOn((h as any).nativeHome, 'writeSessionArtifact');
    if (!readable) vi.spyOn((h as any).nativeHome, 'readSessionArtifact').mockReturnValue(null);
    const events = record(h);
    const { childId } = await spawnBackground(h);
    await vi.waitFor(() => expect(injected(events)).toHaveLength(1));
    const row = rowOf(h, t.root, 'root-1', childId);
    expect(row.rawReport.length).toBe(RAW_REPORT_CAP_CHARS);        // the row holds a capped copy
    expect(fs.readFileSync(row.reportPath, 'utf8')).toBe(body);      // the file holds all of it and delivery never rewrote it
    expect(write).toHaveBeenCalledTimes(1);
    const text = injected(events)[0].data.text as string;
    if (readable) { expect(text).toContain(`of ${body.length} chars`); expect(text).toMatch(/saved to:/); }
    else { expect(text).not.toMatch(/saved to:/); expect(text).toMatch(/no longer available/i); }   // never claims a file it could not read
    await settleDelivery(h);
  });

  it('when the finished mark can never be saved the report still arrives once from memory and the row stays honestly "running"; closing the chat drops held reports, even late ones', async () => {
    const h = await boot(reportScript('REPORT: done via background'));
    const ledger = ledgerOf(h); let attempts = 0;
    vi.spyOn(ledger, 'update').mockImplementation(async (...a: any[]) => { if (a[3].status === 'completed' && a[3].rawReport !== undefined) { attempts++; throw new Error('simulated disk failure'); } throw new Error('unexpected update'); });
    const events = record(h);
    const { childId } = await spawnBackground(h);
    await vi.waitFor(() => expect(injected(events)).toHaveLength(1));
    expect(injected(events)[0].data.text).toContain('REPORT: done via background');
    expect(attempts).toBe(1);   // no retry against the same broken store
    expect(rowOf(h, t.root, 'root-1', childId)).toMatchObject({ status: 'running', delivered: false });
    (h as any).deliveries.queueDelivery('root-1'); await entryOf(h, 'root-1').running;
    expect(injected(events)).toHaveLength(1);   // the memory copy was used up, not left for a second pass

    const fallback = (h as any).deliveries.inMemoryFallback; const rec = { childId: 'late', parentToolCallId: 'tc', agentType: 'explorer', title: 'T', workDir: t.root, description: 'd', background: true, status: 'completed', startedAt: 1, endedAt: 2, rawReport: 'R', delivered: false, owner: OWNER, missedSteers: [] } as DelegationRecord;
    fallback.set('held', { parentId: 'root-1', rec });
    await h.destroy('root-1');
    expect([...fallback.values()].some((e: any) => e.parentId === 'root-1')).toBe(false);
    (h as any).deliveries.stashFallbackIfParentAlive('root-1', 'late', rec);   // a completion landing after the chat closed
    expect(fallback.has('late')).toBe(false);
  });

  it.each([[false], [true]])('closing the chat while a report is being handed over leaves it claimable, never marked delivered; the pass ends cleanly even if releasing the claim fails (%s)', async (releaseFails) => {
    const h = await boot(stream(finishChunk('stop')));
    await seedRecord(h, t.root, 'root-1', { childId: 'child-x', rawReport: 'REPORT: done' });
    if (releaseFails) vi.spyOn(ledgerOf(h), 'releaseClaim').mockRejectedValue(new Error('simulated ledger write failure'));
    const entry = entryOf(h, 'root-1'); const g = gate(); const entered = gate();
    // WHY both stubs: a direct dispatch splices pending news before its request, an idle pass runs it as its own turn
    const hold = vi.fn(async () => { entered.resolve(); await g.promise; });
    entry.session.runNotice = hold; entry.session.spliceNotice = hold;
    (h as any).deliveries.pendingDeliveryParents.add('root-1');
    const pass = (h as any).runTurns('root-1', entry, async () => {}) as Promise<void>;
    await entered.promise;
    await h.destroy('root-1'); g.resolve();
    await expect(pass).resolves.toBeUndefined();   // WHY awaiting the pass itself: queueDelivery's wrapper would swallow a rejection
    if (!releaseFails) await vi.waitFor(() => expect(rowOf(h, t.root, 'root-1', 'child-x')).toMatchObject({ status: 'completed', delivered: false }));
  });
});

describe('what the run feed says about each run', () => {
  const t = withRig();
  const boot = async (script: any[][] = [reportScript('x')]) => { const h = t.make({ home: true, model: scripted(script) }); await open(h, t.root, 'root-1'); return h; };
  const row = (o: Partial<DelegationRecord> & { childId: string }): DelegationRecord => ({
    parentToolCallId: 'tc-1', agentType: 'explorer', title: 'Nadia', workDir: '/x', description: 'd', background: true, status: 'running', startedAt: Date.now(),
    delivered: false, owner: OWNER, missedSteers: [], ...o });

  it('a restarted app numbers runs above any earlier process, runs stay in order, and the feed returns every saved run (more than 30 too)', async () => {
    expect(toRunView(row({ childId: 'a' })).seq!).toBeGreaterThan(Date.now() * 1000 - 86_400 * 1000);
    const a = toRunView(row({ childId: 'a' })).seq!; expect(toRunView(row({ childId: 'a' })).seq!).toBeGreaterThan(a);
    const h = await boot();
    for (let i = 0; i < 45; i++) await seedRecord(h, t.root, 'root-1', { childId: `c-${i}`, parentToolCallId: `tc-${i}`, status: 'running', endedAt: undefined });
    const runs = h.specialistRunsFor('root-1');
    expect(runs).toHaveLength(45); expect(runs.some((r) => r.childId === 'c-44')).toBe(true);   // the newest is the one most likely still running
  });

  it('a card knows when a finished report has not reached the assistant, whether it is held after Stop, and which card shows a resumed run', () => {
    const done = row({ childId: 'a', status: 'completed', endedAt: 1 });
    expect(toRunView(done).reportPending).toBe('waiting-for-turn');
    expect(toRunView(done, { held: true }).reportPending).toBe('held-after-stop');
    for (const none of [{ ...done, delivered: true }, row({ childId: 'b' }), { ...done, background: false }, { ...done, status: 'interrupted' as const }])
      expect(toRunView(none as DelegationRecord).reportPending).toBeUndefined();
    expect(toRunView(row({ childId: 'a', status: 'failed', background: false }))).toMatchObject({ runNumber: 1, activeToolCallId: 'tc-1', reportStale: false });
    expect(toRunView(row({ childId: 'a', background: false, runNumber: 2, activeToolCallId: 'tc-9', resumedAt: 5 })))
      .toMatchObject({ parentToolCallId: 'tc-1', runNumber: 2, activeToolCallId: 'tc-9', resumedAt: 5, reportStale: true });
    // a background resume's report lands on the ORIGINAL card once delivered, so it stops being stale then
    expect(toRunView(row({ childId: 'a', status: 'completed', delivered: true, runNumber: 2, activeToolCallId: 'tc-9' })).reportStale).toBe(false);
  });

  it('Stop marks finished-but-unread reports "held"; writing again lifts the hold, and a report still unread then says it is waiting', async () => {
    const h = await boot([reportScript('x'), reportScript('y')]);
    await seedRecord(h, t.root, 'root-1', { childId: 'done-1' });
    const events: any[] = []; h.on('specialists-event', (e) => events.push(e));
    h.interrupt('root-1');
    expect(events.find((e) => e.run.childId === 'done-1')?.run.reportPending).toBe('held-after-stop');
    (h as any).deliveries.drainDeliveries = async () => {};   // the hand-over itself is out of scope: keep the report unread
    events.length = 0; h.send('root-1', 'carry on');
    await vi.waitFor(() => expect(events.some((e) => e.run.childId === 'done-1')).toBe(true));
    expect(events.filter((e) => e.run.childId === 'done-1').at(-1).run.reportPending).toBe('waiting-for-turn');
  });

  it('resuming a helper stamps its row with the new run number, the card showing it and the time, and clears the old failure', async () => {
    const h = await boot([reportScript('second report')]);
    const { childId, title } = await h.createChild('root-1', { specialist: EXPLORER, prompt: 'p', workDir: t.root, parentToolCallId: 'tc-1' } as any);
    await seedRecord(h, t.root, 'root-1', { childId, title, status: 'failed', background: false, failureText: 'boom' });
    await h.destroy(childId);
    const slot = h.reserveSpecialist('root-1', { writer: false }); if (!slot.ok) throw new Error('no capacity');
    const t0 = Date.now();
    expect((await h.resumeSpecialist('root-1', { childId, prompt: 'again', background: false, parentToolCallId: 'tc-2', reservation: slot.token })).status).toBe('ok');
    const r = rowOf(h, t.root, 'root-1', childId);
    expect(r).toMatchObject({ runNumber: 2, activeToolCallId: 'tc-2' });
    expect(r.resumedAt).toBeGreaterThanOrEqual(t0); expect(r.failureText).toBeUndefined();
  });

  it.each([[2, 3], [99, 4]])('a finished mark that fails to save %i times is retried a few times; the card says "completed" straight away either way', async (failTimes, attemptsExpected) => {
    const h = await boot([reportScript('REPORT: ok')]);
    (h as any).delegations.outcomeRetryDelaysMs = [5, 5, 5];
    const l = ledgerOf(h); const real = l.update.bind(l); let failed = 0; let attempts = 0;
    l.update = async (...a: any[]) => { if (a[3]?.status === 'completed') { attempts++; if (failed < failTimes) { failed++; throw new Error('lock busy'); } } return real(...a); };
    const events: any[] = []; h.on('specialists-event', (e) => events.push(e));
    const { childId } = await spawn(h);
    expect(events.filter((e) => e.run.childId === childId).some((e) => e.run.status === 'completed')).toBe(true);
    await vi.waitFor(() => expect(attempts).toBe(attemptsExpected));
    if (failTimes < 99) await vi.waitFor(() => expect(rowOf(h, t.root, 'root-1', childId).status).toBe('completed'));
    // settle: a NEGATIVE check, no further try follows the bounded set (first try + 3 retries)
    await new Promise((r) => setTimeout(r, 50));
    expect(attempts).toBe(attemptsExpected);
    expect(events.filter((e) => e.run.childId === childId).pop()!.run.status).toBe('completed');
  });
});
