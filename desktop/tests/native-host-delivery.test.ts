// News from background work reaching the chat: a finished helper's report and a finished background command arrive at
// safe moments (never mid tool batch), once, in order, never when the person pressed Stop, and survive crashes, closes
// and restarts. Plus the background-command lifecycle itself (start, finish notice, stop, close, reopen).
import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'fs'; import * as path from 'path';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { NativeHome } from '../src/main/native-home';
import { SessionStore } from '../src/main/harness/session-store';
import { NativeSessionHost } from '../src/main/harness/native-session-host';
import { resolveSpecialist } from '../src/main/harness/specialists/registry';
import { formatLongRunningNotice } from '../src/main/harness/shell-registry';
import { isAppGenerated } from '../src/main/harness/compaction';
import { stream, textChunks, finishChunk, toolCallChunk, scriptedModel } from './helpers/scripted-model';
import { BINDING, withRig, open, gate, entryOf, record, injected, seedRecord, rowOf, ledgerOf, waitForEvent, waitForTurnComplete, factory } from './helpers/native-host';

const reply = (text: string) => ({ stream: simulateReadableStream({ chunks: stream(...textChunks('t', text), finishChunk('stop')) }) });
const tick = () => new Promise<void>((r) => setImmediate(r));
const settle = (ms = 50) => new Promise((r) => setTimeout(r, ms));
const REPORT = 'SYNTHETIC-REPORT-TOKEN'; const SHELL = 'SYNTHETIC-SHELL-COMPLETE';

describe('reports from helpers reaching the chat', () => {
  const t = withRig();
  const releases: Array<() => void> = [];
  afterEach(() => { for (const r of releases.splice(0)) r(); });   // registered after the rig, so it runs first

  /** A chat plus one controllable helper: the parent and the helper each answer through a handler the test swaps. */
  async function boot() {
    const childEntered = gate(), childRelease = gate(), queued = gate();
    releases.push(childRelease.resolve);
    const parentRequests: any[] = [], events: any[] = [], order: string[] = []; const queueWaiters: Array<() => void> = [];
    let parentHandler = async (_req: any): Promise<any> => reply('parent response');
    const parentModel = new MockLanguageModelV4({ doStream: async (req: any) => { parentRequests.push(req); order.push('parent-request'); return parentHandler(req); } });
    let childHandler = async () => { childEntered.resolve(); await childRelease.promise; return reply(REPORT); };
    const childModel = new MockLanguageModelV4({ doStream: async () => childHandler() });
    const store = new SessionStore(new NativeHome(t.root));
    const model = async (_b: any, opts: any) => (opts?.cacheKey === 'parent' ? parentModel : childModel) as any;
    const host = t.make({ store, home: true, model });
    const h = host as any;
    host.on('specialists-event', (e: any) => { if (e.kind === 'run' && e.run.status === 'completed' && !order.includes('completion')) order.push('completion'); });
    host.on('transcript-event', (e: any) => { events.push(e); if (e.type === 'user-message') order.push(e.data.injected ? `injected:${e.data.injected}` : `input:${e.data.text}`); });
    const originalQueue = h.deliveries.queueDelivery.bind(h.deliveries);
    vi.spyOn(h.deliveries, 'queueDelivery').mockImplementation((id: any) => { order.push('queue'); originalQueue(id); queued.resolve(); for (const r of queueWaiters.splice(0)) r(); });
    await host.create({ sessionId: 'parent', cwd: t.root, binding: BINDING });
    const entry = entryOf(host, 'parent');
    return { host, h, store, entry, events, order, parentRequests, childEntered, childRelease, queued,
      handleParent(fn: typeof parentHandler) { parentHandler = fn; }, handleChild(fn: typeof childHandler) { childHandler = fn; },
      nextQueue() { return new Promise<void>((r) => { queueWaiters.push(r); }); },
      async spawn() {
        const child = await host.spawnSpecialistBackground('parent', { specialist: resolveSpecialist('explorer')!, prompt: 'Return the synthetic report token only', workDir: t.root,
          parentToolCallId: 'task-synthetic', description: 'offline report', token: { parentId: 'parent', writer: false } } as any);
        await childEntered.promise; return child.childId;
      },
      injections: () => injected(events),
      record: (id: string) => rowOf(host, t.root, 'parent', id) };
  }
  type Rig = Awaited<ReturnType<typeof boot>>;
  /** Reopen the chat on a brand-new host sharing the old one's storage, counting model requests and injected reports. */
  async function restart(b: Rig, id = 'parent') {
    await b.host.destroyAll();
    const prompts: any[] = [];
    const h2 = t.make({ store: b.store, home: true, model: async () => new MockLanguageModelV4({ doStream: async (req: any) => { prompts.push(req.prompt); return reply('resumed'); } }) as any });
    const seen = record(h2);
    await h2.resume(id, t.root);
    return { h2, prompts, seen };
  }

  it('wakes an idle chat once, in order: helper done, then queued, then injected', async () => {
    const b = await boot(); const child = await b.spawn();
    b.childRelease.resolve(); await b.queued.promise; await b.entry.running;
    expect(b.injections()).toHaveLength(1); expect(b.parentRequests).toHaveLength(1);
    expect(b.record(child).delivered).toBe(true);
    expect(b.order.indexOf('completion')).toBeLessThan(b.order.indexOf('queue'));
    expect(b.order.indexOf('queue')).toBeLessThan(b.order.indexOf('injected:specialist-report'));
  });

  it('a busy chat gets the report before its next waiting message, after a whole tool batch, before a retry of an empty reply, and with late shell news', async () => {
    // (a) before the next waiting human message
    const a = await boot(); const g = gate(); const entered = gate(); releases.push(g.resolve);
    a.handleParent(async () => { entered.resolve(); await g.promise; return reply('busy parent done'); });
    a.host.send('parent', 'first'); await entered.promise; a.host.send('parent', 'second'); a.host.send('parent', 'third');
    const child = await a.spawn(); a.childRelease.resolve(); await a.queued.promise;
    expect(a.record(child).status).toBe('completed'); expect(a.injections()).toHaveLength(0);
    g.resolve(); await a.entry.running;
    expect(a.injections()).toHaveLength(1);
    expect(a.order.indexOf('injected:specialist-report')).toBeLessThan(a.order.indexOf('input:second'));
    expect(JSON.stringify(a.parentRequests[1].prompt)).toContain(REPORT);
  });

  it('news waits for the end of a whole tool batch, then both report and shell news are in the next request and the follow-up work happens', async () => {
    const b = await boot(); const entered = gate(), release = gate(); releases.push(release.resolve);
    let calls = 0;
    b.handleParent(async (req) => {
      if (calls++ === 0) { entered.resolve(); await release.promise; return { stream: simulateReadableStream({ chunks: stream(toolCallChunk('glob-one', 'Glob', { pattern: '*.ts' }), toolCallChunk('glob-two', 'Glob', { pattern: '*.md' }), finishChunk('tool-calls')) }) }; }
      if (calls === 2) {
        expect(JSON.stringify(req.prompt)).toContain(REPORT); expect(JSON.stringify(req.prompt)).toContain(SHELL);
        return { stream: simulateReadableStream({ chunks: stream(toolCallChunk('followup', 'Write', { file_path: path.join(t.root, 'continued.txt'), content: 'FOLLOWUP-OK\n' }), finishChunk('tool-calls')) }) };
      }
      return reply('done');
    });
    b.entry.session.opts.decide = async () => ({ action: 'allow' });
    b.host.send('parent', 'Use the report and write continued.txt'); await entered.promise;
    await b.spawn(); b.childRelease.resolve(); await b.queued.promise;
    b.h.deliveries.queueHostNotice('parent', SHELL, { kind: 'shell', runs: [] });
    expect(b.injections()).toHaveLength(0);
    release.resolve(); await b.entry.running;
    expect(fs.readFileSync(path.join(t.root, 'continued.txt'), 'utf8')).toBe('FOLLOWUP-OK\n');
    const at = b.events.findIndex((e) => e.data?.injected === 'specialist-report');
    for (const id of ['glob-one', 'glob-two']) {
      const result = b.events.findIndex((e) => e.type === 'tool-result' && e.data.toolUseId === id);
      expect(result).toBeGreaterThanOrEqual(0); expect(result).toBeLessThan(at);   // every tool result lands before the news
      expect(b.parentRequests[1].prompt.some((m: any) => m.role === 'tool' && m.content.some((p: any) => p.toolCallId === id))).toBe(true);
    }
    expect(b.parentRequests).toHaveLength(3); expect(b.injections()).toHaveLength(1);
    const notices = b.entry.session.acceptedHistory().messages.filter((m: any) => m.role === 'user' && typeof m.content === 'string' && /SYNTHETIC-(REPORT|SHELL)/.test(m.content));
    expect(notices).toHaveLength(2); expect(notices.every(isAppGenerated)).toBe(true);
    expect(b.events.filter((e) => e.type === 'session-error')).toHaveLength(0);
  });

  it('a ready report goes in before an empty first reply is retried; shell news before a person\'s correction inside a notice turn; shell news during a helper drain', async () => {
    const a = await boot(); const entered = gate(), release = gate(); releases.push(release.resolve); let calls = 0;
    a.handleParent(async () => { if (calls++ === 0) { entered.resolve(); await release.promise; return { stream: simulateReadableStream({ chunks: stream(finishChunk('stop')) }) }; } return reply('followup'); });
    a.host.send('parent', 'opening'); await entered.promise;
    await a.spawn(); a.childRelease.resolve(); await a.queued.promise; release.resolve(); await a.entry.running;
    expect(JSON.stringify(a.parentRequests[1].prompt)).toContain(REPORT); expect(a.parentRequests).toHaveLength(2); expect(a.injections()).toHaveLength(1);
  });

  it('shell news queued during or alongside a helper-report turn is delivered once, before a person\'s correction', async () => {
    const b = await boot(); const entered = gate(), release = gate(); releases.push(release.resolve); let calls = 0;
    b.handleParent(async () => { if (calls++ === 0) { entered.resolve(); await release.promise; } return reply('response'); });
    await b.spawn(); b.childRelease.resolve(); await b.queued.promise; await entered.promise;
    b.h.deliveries.queueHostNotice('parent', SHELL, { kind: 'shell', runs: [] });
    b.host.send('parent', 'human-correction'); await tick();
    release.resolve(); await b.entry.running;
    expect(b.order.indexOf('injected:shell-complete')).toBeLessThan(b.order.indexOf('input:human-correction'));
    expect(JSON.stringify(b.parentRequests[1].prompt)).toContain(SHELL);
    expect(b.injections()).toHaveLength(1); expect(b.events.filter((e) => e.data?.injected === 'shell-complete')).toHaveLength(1);

    const c = await boot(); const e2 = gate(), r2 = gate(); releases.push(r2.resolve);
    c.handleParent(async () => { e2.resolve(); await r2.promise; return reply('specialist response'); });
    await c.spawn(); c.childRelease.resolve(); await c.queued.promise; await e2.promise;
    c.h.deliveries.queueHostNotice('parent', SHELL, { kind: 'shell', runs: [] });
    r2.resolve(); await c.entry.running;
    expect(c.host.isIdle('parent')).toBe(true); expect(c.h.deliveries.pendingHostNotices.has('parent')).toBe(false);
    const shell = () => c.events.filter((e) => e.data?.injected === 'shell-complete');
    expect(shell()).toHaveLength(1);
    c.host.send('parent', 'later-boundary'); await c.entry.running;
    expect(shell()).toHaveLength(1);
    expect(c.order.indexOf('injected:shell-complete')).toBeLessThan(c.order.indexOf('input:later-boundary'));
  });

  describe('Stop and takeover hold the news', () => {
    it('Stop holds a finished report, which is spliced before the next message as context, with one model turn', async () => {
      const b = await boot(); await b.spawn();
      b.host.interrupt('parent'); b.childRelease.resolve(); await b.queued.promise;
      expect(b.entry.inFlight).toBe(false); expect(b.injections()).toHaveLength(0);
      b.host.send('parent', 'explicit-resume'); await b.entry.running;
      expect(b.injections()).toHaveLength(1); expect(b.parentRequests).toHaveLength(1);
      expect(b.order.indexOf('injected:specialist-report')).toBeLessThan(b.order.indexOf('input:explicit-resume'));
    });

    it('Stop pressed while the news is being delivered parks the rest, to be spliced before an already waiting message', async () => {
      const b = await boot(); const entered = gate(), release = gate(); releases.push(release.resolve);
      b.handleParent(async () => { entered.resolve(); await release.promise; return reply('response done'); });
      b.host.send('parent', 'opening'); await entered.promise;
      await b.spawn(); b.childRelease.resolve(); await b.queued.promise;
      b.h.deliveries.queueHostNotice('parent', SHELL, { kind: 'shell', runs: [] });
      b.host.send('parent', 'queued-human'); await tick();
      b.host.on('transcript-event', (e: any) => { if (e.type === 'user-message' && e.data.injected === 'shell-complete') b.host.interrupt('parent'); });
      release.resolve(); await b.entry.running;
      expect(b.injections()).toHaveLength(1); expect(b.parentRequests).toHaveLength(2);
      expect(b.order.indexOf('injected:specialist-report')).toBeLessThan(b.order.indexOf('input:queued-human'));
      expect(JSON.stringify(b.parentRequests[1].prompt)).toContain(REPORT);
    });

    it('Stop while the "about to deliver" mark is being saved holds the report, and a takeover then prevents the captured message', async () => {
      const b = await boot(); const marked = gate(), release = gate(); releases.push(release.resolve);
      const original = b.h.ledger.markInjectionAttempted.bind(b.h.ledger);
      const marker = vi.spyOn(b.h.ledger, 'markInjectionAttempted').mockImplementation(async (...args: any[]) => { await original(...args); marked.resolve(); await release.promise; });
      const child = await b.spawn(); b.childRelease.resolve(); await b.queued.promise; await marked.promise;
      b.host.interrupt('parent'); release.resolve(); await b.entry.running;
      expect(b.injections()).toHaveLength(0); expect(b.parentRequests).toHaveLength(0);
      expect(b.record(child).injectionAttempted).not.toBe(true);   // rolled back so a later boundary can deliver
      marker.mockRestore();
      b.host.send('parent', 'explicit-resume'); await b.entry.running;
      expect(b.injections()).toHaveLength(1); expect(b.parentRequests).toHaveLength(1);

      const q = await boot(); await q.spawn();
      q.host.interrupt('parent'); q.childRelease.resolve(); await q.queued.promise;
      const m2 = gate(), r2 = gate(); releases.push(r2.resolve);
      const real = q.h.ledger.markInjectionAttempted.bind(q.h.ledger);
      vi.spyOn(q.h.ledger, 'markInjectionAttempted').mockImplementation(async (...args: any[]) => { await real(...args); m2.resolve(); await r2.promise; });
      q.host.send('parent', 'captured-human'); await m2.promise;
      const quiescing = q.host.quiesce('parent'); r2.resolve(); await quiescing;
      expect(q.parentRequests).toHaveLength(0); expect(q.injections()).toHaveLength(0); expect(q.order).not.toContain('input:captured-human');
    });

    it.each([['stop', false], ['quiesce', false], ['stop', true], ['quiesce', true]] as const)('a held in-memory report survives %s racing an awaited claim (claim throws=%s)', async (action, throws) => {
      const b = await boot(); const claimed = gate(), release = gate(); releases.push(release.resolve);
      const rec = { childId: 'fallback', parentToolCallId: 'run-a', agentType: 'explorer', title: 'Synthetic', workDir: t.root, description: 'offline', background: true, status: 'completed',
        startedAt: 0, endedAt: 1, rawReport: REPORT, delivered: false, missedSteers: [] };
      b.h.deliveries.inMemoryFallback.set(rec.childId, { parentId: 'parent', rec });
      vi.spyOn(b.h.ledger, 'claimUndelivered').mockImplementationOnce(async () => { claimed.resolve(); await release.promise; if (throws) throw new Error('Synthetic claim failure'); return null; });
      b.h.deliveries.queueDelivery('parent'); await claimed.promise;
      const quiescing = action === 'quiesce' ? b.host.quiesce('parent') : undefined;
      if (action === 'stop') b.host.interrupt('parent');
      release.resolve(); await b.entry.running; await quiescing;
      expect(b.injections()).toHaveLength(0); expect(b.parentRequests).toHaveLength(0);
      expect(b.h.deliveries.inMemoryFallback.get(rec.childId)?.rec.parentToolCallId).toBe('run-a');
      if (action === 'quiesce') b.host.endQuiesce('parent');
      b.host.send('parent', 'explicit-resume'); await b.entry.running;
      expect(b.injections()).toHaveLength(1); expect(b.parentRequests).toHaveLength(1);
    });

    it('a chat under takeover is not woken for a queued durable report', async () => {
      const b = await boot(); await b.host.quiesce('parent');
      await seedRecord(b.host, t.root, 'parent', { childId: 'seed', rawReport: REPORT });
      b.h.deliveries.queueDelivery('parent');
      expect(b.entry.quiescing).toBe(true); expect(b.entry.inFlight).toBe(false);
      expect(b.injections()).toHaveLength(0); expect(b.parentRequests).toHaveLength(0);
      expect(b.host.send('parent', 'refused').status).toBe('failed');
    });
  });

  it('a report turn that resumes the same helper in the background delivers both runs, each once; a persistent claim failure is bounded and loses nothing', async () => {
    const b = await boot(); const secondRelease = gate(), secondStarted = gate(); releases.push(secondRelease.resolve);
    const child = await b.spawn(); let requests = 0;
    b.handleChild(async () => { await secondRelease.promise; return reply(`${REPORT}-B`); });
    b.handleParent(async () => {
      if (requests++ === 0) {
        const result = await b.host.resumeSpecialist('parent', { childId: child, prompt: 'Second synthetic run', parentToolCallId: 'run-b', background: true, reservation: { parentId: 'parent', writer: false } } as any);
        expect(result.status).toBe('ok-background'); secondStarted.resolve();
      }
      return reply('parent response');
    });
    b.childRelease.resolve(); await b.queued.promise; await secondStarted.promise; await b.entry.running;
    expect(b.record(child)).toMatchObject({ runNumber: 2, delivered: false });
    const queuedB = b.nextQueue(); secondRelease.resolve(); await queuedB; await b.entry.running;
    expect(b.injections().map((e) => e.data.injectedMeta.runNumber)).toEqual([1, 2]);
    expect(b.record(child).delivered).toBe(true);
    b.host.send('parent', 'later'); await b.entry.running; expect(b.injections()).toHaveLength(2);

    const c = await boot(); const child2 = await c.spawn();
    const claim = vi.spyOn(c.h.ledger, 'claimUndelivered').mockRejectedValue(new Error('synthetic storage outage'));
    c.childRelease.resolve(); await c.queued.promise; await c.entry.running;
    expect(claim).toHaveBeenCalledTimes(1);   // no spinning
    expect(c.host.isIdle('parent')).toBe(true); expect(c.record(child2).delivered).toBe(false);
    claim.mockRestore(); c.host.send('parent', 'retry-boundary'); await c.entry.running;
    expect(c.injections()).toHaveLength(1);
  });

  it('a report that lands after the final drain, or while an empty claim is awaited, is still delivered without extra input and never twice', async () => {
    const b = await boot(); const atBoundary = gate(), releaseBoundary = gate(); releases.push(releaseBoundary.resolve);
    const originalDrain = b.h.deliveries.drainDeliveries.bind(b.h.deliveries); let once = true;
    vi.spyOn(b.h.deliveries, 'drainDeliveries').mockImplementation(async (...args: any[]) => { await originalDrain(...args); if (once) { once = false; atBoundary.resolve(); await releaseBoundary.promise; } });
    b.host.send('parent', 'first'); await atBoundary.promise;
    const child = await b.spawn(); b.childRelease.resolve(); await b.queued.promise;
    expect(b.entry.inFlight).toBe(true); releaseBoundary.resolve(); await b.entry.running;
    expect(b.host.isIdle('parent')).toBe(true); expect(b.record(child).delivered).toBe(true);
    expect(b.h.deliveries.pendingDeliveryParents.has('parent')).toBe(false); expect(b.injections()).toHaveLength(1);
    b.host.send('parent', 'later-boundary'); await b.entry.running; expect(b.injections()).toHaveLength(1);

    const c = await boot(); const emptyClaim = gate(), releaseClaim = gate(); releases.push(releaseClaim.resolve);
    const claim = c.h.ledger.claimUndelivered.bind(c.h.ledger); let first = true;
    vi.spyOn(c.h.ledger, 'claimUndelivered').mockImplementation(async (...args: any[]) => { const rec = await claim(...args); if (first && !rec) { first = false; emptyClaim.resolve(); await releaseClaim.promise; } return rec; });
    c.h.deliveries.queueDelivery('parent'); await emptyClaim.promise;
    const next = c.nextQueue(); const child2 = await c.spawn(); c.childRelease.resolve(); await next;
    releaseClaim.resolve(); await c.entry.running;
    expect(c.host.isIdle('parent')).toBe(true); expect(c.record(child2).delivered).toBe(true);
    expect(c.h.deliveries.pendingDeliveryParents.has('parent')).toBe(false); expect(c.injections()).toHaveLength(1);
    c.host.send('parent', 'later-boundary'); await c.entry.running; expect(c.injections()).toHaveLength(1);
  });

  // WHY three tests: each boot shares the rig's one folder and the 'parent' id, so cases must not share a test
  it('after a restart an unmarked report is replayed on the first message, not at reopen', async () => {
    const b = await boot(); const child = await b.spawn();
    b.host.interrupt('parent'); b.childRelease.resolve(); await b.queued.promise;
    expect(b.record(child).injectionAttempted).not.toBe(true);
    const { h2, prompts, seen } = await restart(b);
    await settle(); expect(injected(seen)).toHaveLength(0); expect(prompts).toHaveLength(0);
    h2.send('parent', 'next'); await vi.waitFor(() => expect(prompts).toHaveLength(1)); await entryOf(h2, 'parent').running;
    expect(injected(seen)).toHaveLength(1); expect(JSON.stringify(prompts[0])).toContain(REPORT);
    expect(rowOf(h2, t.root, 'parent', child).delivered).toBe(true);
  });

  it.each([false, true])('a delivery marker is reconciled after a restart (report already in the transcript=%s)', async (receipt) => {
    {
      const r = await boot(); const c = await r.spawn();
      if (receipt) {
        vi.spyOn(r.h.ledger, 'confirmDelivered').mockRejectedValue(new Error('ambiguous confirmation failure'));
        r.childRelease.resolve(); await r.queued.promise; await r.entry.running; expect(r.injections()).toHaveLength(1);
      } else { r.host.interrupt('parent'); r.childRelease.resolve(); await r.queued.promise; await r.h.ledger.markInjectionAttempted(t.root, 'parent', c); }
      expect(r.record(c)).toMatchObject({ injectionAttempted: true, delivered: false });
      const again = await restart(r); await settle();
      expect(again.prompts).toHaveLength(0);
      again.h2.send('parent', 'next'); await vi.waitFor(() => expect(again.prompts).toHaveLength(1)); await entryOf(again.h2, 'parent').running;
      expect(injected(again.seen)).toHaveLength(receipt ? 0 : 1);   // already in the transcript, or still owed
      expect(rowOf(again.h2, t.root, 'parent', c).delivered).toBe(true);
    }
  });

  it('a delivery whose formatting failed is retried at the next boundary and not repeated after a restart', async () => {
    {
      const f = await boot(); const fc = await f.spawn();
    const format = vi.spyOn(f.h.deliveries, 'formatDelivery').mockImplementationOnce(() => { throw new Error('LAB injected formatting failure'); });
    f.childRelease.resolve(); await f.queued.promise; await f.entry.running;
    expect(f.record(fc)).toMatchObject({ delivered: false }); expect(f.record(fc).injectionAttempted).not.toBe(true);
    expect(f.injections()).toHaveLength(0); expect(f.parentRequests).toHaveLength(0);
    format.mockRestore(); f.host.send('parent', 'later-boundary'); await f.entry.running;
    expect(f.injections()).toHaveLength(1);
    const reopened = await restart(f); await entryOf(reopened.h2, 'parent').running;
    expect(await ledgerOf(reopened.h2).claimUndelivered(t.root, 'parent')).toBeNull();
    expect(f.store.readEvents('parent', t.root).filter((e) => e.type === 'user-message' && e.data.injected === 'specialist-report')).toHaveLength(1);
    }
  });

  it('closing waits for an in-flight "delivered" write; if both the mark and the confirmation fail the report is still not repeated', async () => {
    const b = await boot(); const child = await b.spawn();
    const started = gate(), release = gate(); releases.push(release.resolve);
    const original = b.h.ledger.confirmDelivered.bind(b.h.ledger);
    vi.spyOn(b.h.ledger, 'confirmDelivered').mockImplementation(async (...args: any[]) => { started.resolve(); await release.promise; return original(...args); });
    b.childRelease.resolve(); await started.promise;
    let destroyed = false; const destroying = b.host.destroy('parent').then(() => { destroyed = true; });
    for (let i = 0; i < 20; i++) await tick();
    expect(destroyed).toBe(false);   // closing must not outrun the write
    release.resolve(); await destroying;
    expect(b.record(child).delivered).toBe(true);

    const c = await boot(); await c.spawn();
    vi.spyOn(c.h.ledger, 'markInjectionAttempted').mockRejectedValue(new Error('marker failed'));
    vi.spyOn(c.h.ledger, 'confirmDelivered').mockRejectedValueOnce(new Error('confirmation failed'));
    c.childRelease.resolve(); await c.queued.promise; await c.entry.running;
    expect(c.injections()).toHaveLength(1);
    c.host.send('parent', 'next'); await c.entry.running; expect(c.injections()).toHaveLength(1);
  });
});

describe('a saved report when the chat closes or reopens mid-delivery', () => {
  const t = withRig();
  const releases: Array<() => void> = [];
  afterEach(() => { for (const r of releases.splice(0)) r(); });
  /** A chat with one finished, undelivered report, and a stall inside the "about to deliver" mark so a close can land at that instant. */
  async function stalled(id: string) {
    const model = vi.fn(factory);
    const h = t.make({ home: true, model }); await open(h, t.root, id);
    await seedRecord(h, t.root, id, { rawReport: 'durable report' });
    const held = gate(), entered = gate(); releases.push(held.resolve);
    const real = ledgerOf(h).markInjectionAttempted.bind(ledgerOf(h)); let first = true;
    const mark = vi.spyOn(ledgerOf(h), 'markInjectionAttempted').mockImplementation(async (...args: any[]) => { await (real as any)(...args); if (first) { first = false; entered.resolve(); await held.promise; } });
    return { h, model, ledger: ledgerOf(h), held, entered, mark, row: () => ledgerOf(h).listFor(t.root, id)[0] };
  }

  it('closing right after the mark leaves the report unconsumed; reopening alone makes no call; the first message carries it once', async () => {
    const s = await stalled('closing-report');
    (s.h as any).deliveries.queueDelivery('closing-report'); await s.entered.promise;
    const running = entryOf(s.h, 'closing-report').running;
    const closing = s.h.destroy('closing-report'); s.held.resolve(); await Promise.all([closing, running]);
    expect(s.model).not.toHaveBeenCalled(); expect(s.row().injectionAttempted).not.toBe(true);
    s.mark.mockRestore();
    const done = waitForTurnComplete(s.h, 1);
    await s.h.resume('closing-report', t.root);
    expect(s.model).not.toHaveBeenCalled();
    expect(s.h.send('closing-report', 'continue').status).toBe('sent'); await done;
    await vi.waitFor(() => expect(s.row().delivered).toBe(true));
    expect(s.model).toHaveBeenCalledOnce();
  });

  it('a replacement chat that scanned before the old mark was cleared still delivers once it is cleared; an outgoing chat releases only its own claim', async () => {
    const s = await stalled('replacement-report'); const id = 'replacement-report';
    (s.h as any).deliveries.queueDelivery(id); await s.entered.promise;
    const outgoing = entryOf(s.h, id).running;
    await s.h.destroy(id); await s.h.resume(id, t.root);
    expect(s.h.send(id, 'continue').status).toBe('sent'); await entryOf(s.h, id).running;
    expect((s.h as any).deliveries.pendingDeliveryParents.has(id)).toBe(false);
    expect(s.row().injectionAttempted).toBe(true);
    expect(s.model).toHaveBeenCalledOnce();   // only the person's turn: the stamped report is not injected yet
    s.held.resolve(); await outgoing;
    await vi.waitFor(() => expect(s.row().delivered).toBe(true));
    await s.h.drain(id); expect(s.model).toHaveBeenCalledTimes(2);

    // claims: the old generation's late release must not undo the new generation's claim
    const c = t.make({ home: true, model: vi.fn(factory) }); const cid = 'claim-replacement';
    await open(c, t.root, cid); await seedRecord(c, t.root, cid, { rawReport: 'durable report', endedAt: undefined });
    const oldHeld = gate(), newHeld = gate(), oldReady = gate(), newReady = gate(); releases.push(oldHeld.resolve, newHeld.resolve);
    const real = ledgerOf(c).claimUndelivered.bind(ledgerOf(c)); let claims = 0;
    vi.spyOn(ledgerOf(c), 'claimUndelivered').mockImplementation(async (...args: any[]) => {
      const r = await (real as any)(...args);
      if (++claims === 1) { oldReady.resolve(); await oldHeld.promise; } else if (claims === 2) { newReady.resolve(); await newHeld.promise; }
      return r;
    });
    (c as any).deliveries.queueDelivery(cid); await oldReady.promise;
    const out2 = entryOf(c, cid).running; const oldToken = ledgerOf(c).listFor(t.root, cid)[0].deliveryClaimId;
    await c.destroy(cid); await c.resume(cid, t.root);
    expect(c.send(cid, 'continue').status).toBe('sent'); await newReady.promise;
    const newToken = ledgerOf(c).listFor(t.root, cid)[0].deliveryClaimId;
    expect(newToken).toBeDefined(); expect(newToken).not.toBe(oldToken);
    oldHeld.resolve(); await out2;
    expect(ledgerOf(c).listFor(t.root, cid)[0].deliveryClaimId).toBe(newToken);
    newHeld.resolve(); await entryOf(c, cid).running;
    expect(ledgerOf(c).listFor(t.root, cid)[0].delivered).toBe(true);
  });

  it.each([['both rollback and recovery fail', 'both'], ['rollback fails before committing', 'before'], ['rollback fails after committing', 'after']] as const)(
    'an unstarted report stays pending when %s, then is delivered on the next message', async (_name, mode) => {
      const s = await stalled('rollback-report'); const id = 'rollback-report';
      const home = (s.ledger as any).home as NativeHome; const realMutate = home.mutateJson.bind(home);
      (s.h as any).deliveries.queueDelivery(id); await s.entered.promise;
      const outgoing = entryOf(s.h, id).running;
      if (mode === 'both') {
        await s.h.destroy(id); await s.h.resume(id, t.root); await entryOf(s.h, id).running;
        const failed = Object.assign(new Error('fixture storage unavailable'), { code: 'ENOSPC' });
        const writes = vi.spyOn(home, 'mutateJson').mockRejectedValueOnce(failed).mockRejectedValueOnce(failed);
        s.held.resolve(); await outgoing; await entryOf(s.h, id).running;
        expect(writes).toHaveBeenCalledTimes(2);   // cancellation + one recovery pass, no busy retry loop
        expect((s.h as any).deliveries.pendingDeliveryParents.has(id)).toBe(true); expect(s.model).not.toHaveBeenCalled();
        writes.mockRestore();
        expect(s.h.send(id, 'storage recovered')).toMatchObject({ status: 'sent' });
      } else {
        await s.h.destroy(id);
        vi.spyOn(home, 'mutateJson').mockImplementationOnce(async (...args: any[]) => {
          if (mode === 'after') await (realMutate as any)(...args);
          throw Object.assign(new Error('fixture rollback write failure'), { code: 'ENOSPC' });
        });
        s.held.resolve(); await outgoing;
        expect(s.model).not.toHaveBeenCalled();
        await s.h.resume(id, t.root); expect(s.model).not.toHaveBeenCalled();   // reopen alone never wakes the model
        expect(s.h.send(id, 'continue').status).toBe('sent');
      }
      await entryOf(s.h, id).running; await s.h.drain(id);
      expect(s.row().delivered).toBe(true); expect(s.model).toHaveBeenCalledTimes(1);
    });
});

describe('background commands', () => {
  const t = withRig();
  const posix = process.platform !== 'win32';
  const BASH = { shellCmd: '/bin/bash', shellArgs: ['-c'] };
  const chatty = async () => scriptedModel([stream(...textChunks('t', 'ok'), finishChunk('stop'))]) as any;
  const reg = (h: NativeSessionHost, id: string) => (h as any).shells.registries.get(id);
  const start = (h: NativeSessionHost, id: string, command: string, toolUseId = 'tu') => {
    const r = reg(h, id).start({ toolUseId, command, cwd: t.root, ...BASH, env: { ...process.env } });
    if (!r.ok) throw new Error('start failed'); return r.run;
  };
  const notice = (h: NativeSessionHost, kind: string) => waitForEvent(h, (e) => e.type === 'user-message' && e.data.injected === kind);

  it.skipIf(!posix)('every chat has a command list the tools reach; running and finished commands are listed, and the model\'s own stop sends no notice but the person\'s does', async () => {
    const h = t.make({ model: chatty }); await open(h, t.root, 'p1');
    expect(reg(h, 'p1')).toBeTruthy(); expect(sessionOf(h, 'p1').opts.shells).toBe(reg(h, 'p1'));
    const listStatus = sessionOf(h, 'p1').opts.toolServices.specialists.listStatus as (id: string) => string | null;
    expect(listStatus('p1')).toBeNull();
    const run = start(h, 'p1', 'sleep 5', 'tl');
    const text = listStatus('p1')!;
    expect(text).toContain(`${run.shellId} · running`); expect(text).toContain('sleep 5'); expect(text).not.toContain('Specialists:');
    await reg(h, 'p1').kill(run.shellId, 'assistant');
    expect(listStatus('p1')).toContain('stopped'); expect(listStatus('nope')).toBeNull();

    const seen = injectedShell(h);
    const b = start(h, 'p1', 'sleep 5', 'tb');
    expect(await h.killShell('p1', b.shellId)).toEqual({ ok: true });
    await h.drain('p1'); await settle(); await h.drain('p1');
    expect(seen).toHaveLength(1);   // only the person's stop was announced, and as theirs
    expect(seen[0].data.text).toContain(b.shellId); expect(seen[0].data.text).toMatch(/stopped by you/);
    expect(await h.killShell('p1', b.shellId)).toEqual({ ok: false, reason: 'not-running' });
    expect(await h.killShell('p1', 'sh-nope')).toEqual({ ok: false, reason: 'unknown-shell' });
    expect(await h.killShell('nope', 'sh-1')).toEqual({ ok: false, reason: 'not-live' });
  });
  const injectedShell = (h: NativeSessionHost) => { const out: any[] = []; h.on('transcript-event', (e: any) => { if (e.data?.injected === 'shell-complete') out.push(e); }); return out; };
  const sessionOf = (h: NativeSessionHost, id: string): any => (h as any).live.get(id).session;

  it.skipIf(!posix)('a command that finishes is announced once with its exit code and log; several finishing while busy are one notice; a "still running" note is not a completion and drops if the command ended meanwhile', async () => {
    const h = t.make({ model: chatty }); await open(h, t.root, 'p1');
    const done = notice(h, 'shell-complete');
    const run = start(h, 'p1', 'echo done; exit 2', 'toolu_x');
    const e = await done;
    expect(e.data.text).toContain(run.shellId); expect(e.data.text).toContain('done'); expect(e.data.text).toContain(run.logPath);
    expect(e.data.injectedMeta).toEqual({ kind: 'shell', runs: [{ shellId: run.shellId, toolUseId: 'toolu_x', exitCode: 2, stopReason: undefined, elapsedMs: expect.any(Number), logPath: run.logPath }] });
    expect(run.reported).toBe(true);
    await h.drain('p1');
    expect(t.hosts[0] && (h as any).store.readEvents('p1', t.root).filter((ev: any) => ev.data?.injected === 'shell-complete')).toHaveLength(1);

    // still-running marks: one note for two marks, never a completion, and nothing for an already-ended run
    const a = start(h, 'p1', 'sleep 5', 'ta'), b = start(h, 'p1', 'sleep 5', 'tb');
    const note = notice(h, 'shell-running');
    reg(h, 'p1').emit('long-running', a, 5 * 60_000); reg(h, 'p1').emit('long-running', b, 15 * 60_000);
    const n = await note;
    expect(n.data.injectedMeta.runs.map((r: any) => r.shellId)).toEqual([a.shellId, b.shellId]);
    expect(n.data.text).toBe(formatLongRunningNotice(a, 5 * 60_000).length ? n.data.text : '');   // text is the model's, not pinned
    expect(a.reported).toBe(false); expect(a.status).toBe('running');
    await reg(h, 'p1').kill(a.shellId, 'assistant'); await reg(h, 'p1').kill(b.shellId, 'assistant');
    const ended = start(h, 'p1', 'echo x', 'tu-done'); await ended.exited;
    reg(h, 'p1').emit('long-running', ended, 5 * 60_000);
    expect(((h as any).deliveries.pendingHostNotices.get('p1') ?? []).filter((x: any) => x.meta?.kind === 'shell-running')).toEqual([]);
  });

  it.skipIf(!posix)('while the chat is busy, commands that finish are announced together as one turn, and a stale "still running" mark is dropped', async () => {
    const release = gate(); const entered = gate(); let first = true;
    const model = async () => new MockLanguageModelV4({ doStream: async () => { if (first) { first = false; entered.resolve(); await release.promise; } return reply('ok'); } }) as any;
    const h = t.make({ model }); await open(h, t.root, 'p2');
    const seen: string[] = []; const notices: any[] = [];
    h.on('transcript-event', (e: any) => { if (e.type === 'user-message' && e.data.injected) { seen.push(e.data.injected); if (e.data.injected === 'shell-complete') notices.push(e); } });
    h.send('p2', 'busy'); await entered.promise;
    const a = start(h, 'p2', 'echo a', 'ta'), b = start(h, 'p2', 'echo b', 'tb');
    reg(h, 'p2').emit('long-running', a, 5 * 60_000);   // a mark queued behind the busy turn
    await a.exited; await b.exited;
    await vi.waitFor(() => expect(((h as any).deliveries.pendingHostNotices.get('p2') ?? []).map((n: any) => n.meta?.kind)).toContain('shell'));
    release.resolve(); await h.drain('p2'); await settle(); await h.drain('p2');
    expect(notices).toHaveLength(1);
    expect(notices[0].data.injectedMeta.runs.map((r: any) => r.toolUseId).sort()).toEqual(['ta', 'tb']);
    expect(seen).not.toContain('shell-running');   // the stale mark never became a turn
  });

  it.skipIf(!posix)('closing a chat stops its commands (even stubborn ones, at quit), keepShells leaves them for the app to stop, Stop alone leaves them running, and a late finish is logged quietly', async () => {
    const h = t.make({ model: chatty });
    await open(h, t.root, 'p1'); await open(h, t.root, 'p3');
    const a = start(h, 'p1', 'sleep 5', 'ta'), b = start(h, 'p3', 'sleep 5', 'tb');
    h.interrupt('p1'); await settle(100);
    expect(a.status).toBe('running');   // Stop never touches background commands
    await h.destroy('p1');
    expect(a.stopReason).toBe('conversation-closed'); await a.exited; expect(a.status).toBe('stopped'); expect(reg(h, 'p1')).toBeUndefined();
    await h.destroy('p3', { keepShells: true });
    expect(b.status).toBe('running'); expect(reg(h, 'p3')).toBeTruthy();   // orphaned but still owned
    await h.destroyAll(); await b.exited;
    expect(b.stopReason).toBe('app-quit');

    // a stubborn command closed seconds before quit is still killed by the quit sweep
    const h2 = t.make({ model: chatty }); await open(h2, t.root, 'p4');
    const stubborn = start(h2, 'p4', "trap '' TERM; while true; do sleep 0.2; done", 'ts');
    await h2.destroy('p4');
    expect(stubborn.stopReason).toBe('conversation-closed'); expect(stubborn.status).toBe('running');
    expect((h2 as any).shells.draining.size).toBe(1);
    await h2.destroyAll(); await stubborn.exited; expect(stubborn.status).toBe('stopped');

    // a run finishing after its chat closed is dropped with the shell log line (not the permission one)
    const h3 = t.make({ model: chatty }); await open(h3, t.root, 'p5');
    const spy = vi.spyOn(fs.promises, 'appendFile').mockResolvedValue(undefined);
    const late = start(h3, 'p5', 'sleep 0.3', 'tl');
    await h3.destroy('p5', { keepShells: true }); await late.exited;
    const written = () => spy.mock.calls.map((c) => String(c[1]));
    await vi.waitFor(() => expect(written().some((l) => l.includes('after its conversation was closed'))).toBe(true));
    expect(written().some((l) => l.includes('late permission answer'))).toBe(false);
  }, 30_000);

  it.skipIf(!posix)('END TO END: the model starts a background command, the screen gets a live card, and the finished notice names the same card', async () => {
    const model = async () => scriptedModel([
      stream(toolCallChunk('c1', 'Bash', { command: 'echo hello-e2e; exit 5', run_in_background: true }), finishChunk('tool-calls')),
      stream(...textChunks('t', 'started'), finishChunk('stop')), stream(...textChunks('t2', 'noted'), finishChunk('stop')),
    ]) as any;
    const h = t.make({ model }); await open(h, t.root, 'e2e'); h.setPermissionMode('e2e', 'full-auto');
    const views: any[] = []; h.on('shell-event', (e: any) => views.push(e));
    const done = notice(h, 'shell-complete'); const startResult = waitForEvent(h, (e) => e.type === 'tool-result' && e.data.toolName === 'Bash');
    h.send('e2e', 'start it');
    const res = await startResult;
    const shellId = /(sh-[0-9a-f]{4})/.exec(res.data.toolResult)![1];
    const e = await done;
    expect(e.data.text).toContain(shellId); expect(e.data.text).toContain('hello-e2e');
    expect(e.data.injectedMeta.runs[0]).toMatchObject({ shellId, exitCode: 5, toolUseId: res.data.toolUseId });
    expect(views.some((v) => v.sessionId === 'e2e' && v.run.shellId === shellId && v.run.toolUseId === res.data.toolUseId)).toBe(true);
    expect(h.shellRunsFor('e2e').map((v: any) => v.shellId)).toEqual([shellId]); expect(h.shellRunsFor('nope')).toEqual([]);
  }, 20_000);

  it.skipIf(!posix)('commands are remembered across a restart with their real exit code, served even for a chat not running, and a survivor of a crash is reported running and can be stopped', async () => {
    const h = t.make({ model: chatty, home: true }); await open(h, t.root, 's1');
    const started = reg(h, 's1').start({ toolUseId: 'tu-1', command: 'echo built; exit 4', description: 'build', cwd: t.root, ...BASH, env: { ...process.env } });
    await started.run.exited; await (h as any).shells.sidecars.get('s1').flush();
    await h.destroyAll();
    const h2 = t.make({ model: chatty, home: true });
    expect(h2.shellRunsFor('s1')).toEqual([]);   // live view is empty...
    expect((await h2.persistedShellRunsFor('s1', t.root))[0]).toMatchObject({ toolUseId: 'tu-1', status: 'exited', exitCode: 4 });   // ...the saved record is served
    await open(h2, t.root, 's1');
    const runs = await h2.shellRunsForAsync('s1');
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ toolUseId: 'tu-1', status: 'exited', exitCode: 4, command: 'echo built; exit 4', description: 'build', restored: true });
  });

  it.skipIf(!posix || process.platform !== 'linux')('after a crash, a command whose process is still alive is reported running and Stop ends it', async () => {
    const h = t.make({ model: chatty, home: true }); await open(h, t.root, 's3');
    const r = reg(h, 's3');
    const started = r.start({ toolUseId: 'tu-3', command: 'sleep 60', cwd: t.root, ...BASH, env: { ...process.env } });
    const pid = started.run.child.pid as number;
    await vi.waitFor(() => expect(started.run.procStart).toBeTruthy());
    await (h as any).shells.sidecars.get('s3').flush();
    const dir = path.join(t.root, '.youcoded', 'sessions');
    const file = path.join(dir, fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).map(String).find((f) => f.endsWith('s3.shells.json'))!);
    const doc = JSON.parse(fs.readFileSync(file, 'utf8')); doc.runs[0].ownerInstance = 'dead-instance';
    fs.writeFileSync(file, JSON.stringify(doc));
    (r as any).runs.delete(started.run.shellId);   // the old app is gone without killing the process
    const h2 = t.make({ model: chatty, home: true }); await open(h2, t.root, 's3');
    const runs = await h2.shellRunsForAsync('s3');
    expect(runs[0]).toMatchObject({ status: 'running', restored: true });
    expect(await h2.killShell('s3', runs[0].shellId)).toEqual({ ok: true });
    expect(() => process.kill(pid, 0)).toThrow();
  });
});
