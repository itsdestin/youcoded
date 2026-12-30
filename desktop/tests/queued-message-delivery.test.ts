import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeQueue } from '../src/main/claude-queue';
import { ClaudeQueueTransport } from '../src/main/claude-queue-transport';
import { wireClaudeQueues } from '../src/main/claude-queue-wiring';
import { ClaudeQueueRuntime } from '../src/main/claude-queue-runtime';
import type { QueueInputBlock } from '../src/main/session-screens';
import { IPC } from '../src/shared/backend-contract';
import { noteMilestone } from '../src/main/analytics-service';
import type { QueueJournal, QueueStorage } from '../src/shared/conversation-queue-types';

vi.mock('../src/main/analytics-service', () => ({ noteMilestone: vi.fn() }));

// Delivering a waiting message into a running Claude Code chat: the handshake with the helper inside Claude Code
// (transport), then the per-chat runtime that the screens talk to, wired up the way the app wires it.
const alias = { provider: 'claude' as const, conversationId: 'conversation' };
const ids = (c: { mock: { calls: unknown[][] } }, type: string) => c.mock.calls.filter(x => (x[1] as { type: string }).type === type);

describe('handing a message to the helper inside Claude Code', () => {
  async function fixture(inputSafe: () => boolean = () => true, extra: Partial<ConstructorParameters<typeof ClaudeQueueTransport>[0]> = {}) {
    const records = new Map<string, QueueJournal>();
    const storage: QueueStorage = { load: async () => [], save: async r => { records.set(r.queueId, structuredClone(r)); }, retire: async id => { records.delete(id); } };
    const queue = new ClaudeQueue({ storage, ready: () => true }); await queue.restore(); const id = await queue.bind(alias, 'incarnation');
    const worker = vi.fn(async (_s: string, op: { type: string }) => ({ status: op.type === 'queue-acquire' ? 'owned' : op.type === 'queue-enter' ? 'entered' : ['queue-release', 'queue-abandon'].includes(op.type) ? 'released' : 'revoked' }));
    const bind = (t: ClaudeQueueTransport, session = 'app', q = id, inc = 'incarnation') => t.bind(session, { queueId: q, incarnation: inc, alias, cwd: '/tmp' });
    const transport = new ClaudeQueueTransport({ queue, worker, inputSafe, prepare: async p => ({ wireText: p.originalText, files: [] }), ...extra }); bind(transport);
    const add = (sendId = 's', text = 'head') => queue.enqueue(id, { sendEpoch: queue.snapshot(id).sendEpoch, sendId, originalText: text, displayContent: text, attachments: [] });
    const offer = (seq = 1, kind: 'batch' | 'idle' = 'batch', more = {}) => ({ boundaryId: 'boundary-' + seq, boundarySeq: seq, conversationId: 'conversation', turnId: kind === 'batch' ? 'turn' : null, kind, expiresAt: Date.now() + 10000, ...more });
    const event = (kind: string, l: { attemptId: string; wireHash: string }, more = {}) => transport.event('app', 'incarnation', { kind, attemptId: l.attemptId, wireHash: l.wireHash, ...more });
    const stage = async () => { const op = await transport.poll('app', 'incarnation'); expect(op.kind).toBe('stage'); await event('staged', op.lease!); return op.lease!; };
    // Deliver the head completely: offer, stage, native accepts, the transcript records it.
    const deliver = async (seq: number, kind: 'batch' | 'idle' = 'batch', uuid?: string) => {
      const p = transport.offer('app', 'incarnation', offer(seq, kind)); const l = await stage(); await event('accepted', l);
      if (uuid) await event('transcript', l, { uuid }); await p; return l;
    };
    const restart = async (more: Partial<ConstructorParameters<typeof ClaudeQueueTransport>[0]> = {}) => {
      storage.load = async () => structuredClone([...records.values()]);
      const q2 = new ClaudeQueue({ storage, ready: () => true }); await q2.restore(); await q2.bind(alias, 'reloaded');
      const t2 = new ClaudeQueueTransport({ queue: q2, worker, inputSafe: () => true, ...more }); bind(t2, 'new', id, 'reloaded'); return { q2, t2 };
    };
    const unconfirmed = async () => { await add(); const p = transport.offer('app', 'incarnation', offer()); const l = await stage(); return { p, l }; };
    return { queue, id, transport, worker, add, offer, event, stage, deliver, restart, unconfirmed, records, storage, bind, enters: () => ids(worker, 'queue-enter').length, snap: () => queue.snapshot(id) };
  }

  // the helper inside Claude Code asks for work as soon as it starts, before the app has linked the chat
  it('holds the helper\'s early question until the chat is linked, then answers it; a waiting message goes out without another question', async () => {
    const f = await fixture(); const t = new ClaudeQueueTransport({ queue: f.queue, worker: f.worker, inputSafe: () => true, prepare: async p => ({ wireText: p.originalText, files: [] }) });
    let answered: unknown = null; const early = t.poll('late', 'incarnation').then(op => (answered = op));
    await Promise.resolve(); expect(answered, 'not told to go away and come back').toBeNull();
    f.bind(t, 'late'); await f.add(); t.requestIdle('late');
    expect(await early).toEqual({ kind: 'idle' });
    await t.close(); await f.transport.close();
  });

  it('lets the held question go when the chat is never linked, is closed, or the app quits, and a paused message stays where it is', async () => {
    const f = await fixture(); const mk = () => new ClaudeQueueTransport({ queue: f.queue, worker: f.worker, inputSafe: () => true });
    vi.useFakeTimers();
    try {
      const never = mk().poll('a', 'incarnation'); await vi.advanceTimersByTimeAsync(20000); expect(await never).toEqual({ kind: 'wait' });
    } finally { vi.useRealTimers(); }
    const t = mk(); const closed = t.poll('b', 'incarnation'); await t.unbind('b'); expect(await closed).toEqual({ kind: 'wait' });
    const again = t.poll('c', 'incarnation'); const second = t.poll('c', 'incarnation'); expect(await again, 'one held question per chat').toEqual({ kind: 'wait' });
    await t.close(); expect(await second).toEqual({ kind: 'wait' }); expect(await t.poll('c', 'incarnation')).toEqual({ kind: 'wait' });
    // linked to a queue that is paused: the held question is answered by nothing but the ordinary idle wait, and the message is not offered
    const { item } = await f.add(); await f.queue.stop(f.id, 'incarnation', [item.queueItemId]);
    const p = mk(); const held = p.poll('d', 'incarnation'); f.bind(p, 'd');
    expect(await p.offer('d', 'incarnation', f.offer(1, 'idle'))).toEqual({ released: true });
    expect(f.worker).not.toHaveBeenCalled(); expect(f.snap().items[0].status).toBe('waiting');
    await p.close(); expect(await held).toEqual({ kind: 'wait' }); await f.transport.close();
  });

  it('claims, stages and enters once; records native acceptance apart from the transcript row; clear waits for both', async () => {
    const f = await fixture();
    expect(await f.transport.offer('app', 'incarnation', f.offer())).toEqual({ released: true }); // nothing waiting
    await f.add(); await f.add('next', 'head-two');
    for (const bad of [await f.transport.offer('app', 'incarnation', f.offer(2, 'batch', { agentId: 'nested' })), await f.transport.offer('app', 'wrong', f.offer(2)), await f.transport.offer('app', 'incarnation', f.offer(2, 'batch', { expiresAt: Date.now() - 1 }))])
      expect(bad).toEqual({ released: true });
    expect(f.worker).not.toHaveBeenCalled();
    const pending = f.transport.offer('app', 'incarnation', f.offer(3)); const lease = await f.stage();
    expect(f.snap().items[0].status).toBe('delivering');
    expect(f.worker.mock.calls.map(c => c[1].type)).toEqual(['queue-acquire', 'queue-enter']);
    await f.event('admitted', lease); expect(f.snap().items[0].attempt?.admission).toBe(lease.attemptId);
    await f.event('accepted', lease); await pending; expect(f.snap().items[0].attempt?.receipt).toBe(lease.attemptId);
    expect(f.snap().items).toHaveLength(2); // accepted is not yet "recorded in the transcript"
    await f.event('transcript', lease, { uuid: 'real-human-row' }); expect(f.snap().items.map(i => i.sendId)).toEqual(['next']);
    const idle = await f.deliver(4, 'idle', 'idle-row'); expect(idle.turnId).toBeNull(); // an idle chat takes it without a turn
    await f.add('third'); const p3 = f.transport.offer('app', 'incarnation', f.offer(5)); const third = await f.stage(); // the row may arrive before the receipt
    await f.event('transcript', third, { uuid: 'actual-row' }); await f.event('accepted', third); await p3;
    const c = await f.queue.freezeForClear(f.id, 'incarnation'); expect(f.transport.canExecuteClear('app', c.clearId)).toBe(false);
    await f.queue.beginClear(f.id, c.clearId); expect(f.transport.canExecuteClear('app', c.clearId)).toBe(true);
    expect(f.transport.canControl('app')).toBe(false); await f.transport.close();
  });

  it('waits while the person has text in Claude Code\'s box, then sends once it is empty; a late race backs out unsent', async () => {
    const busy = vi.fn(); const f = await fixture(() => true, { onComposerBusy: busy }); await f.add();
    await f.transport.offer('app', 'incarnation', f.offer(1, 'idle', { composerBusy: true }));
    expect(f.worker).not.toHaveBeenCalled(); expect(f.snap().items[0].status).toBe('waiting'); expect(busy).toHaveBeenLastCalledWith('app', true);
    const sending = f.transport.offer('app', 'incarnation', f.offer(2, 'idle')); expect(busy).toHaveBeenLastCalledWith('app', false);
    const op = await f.transport.poll('app', 'incarnation'); expect(op.kind).toBe('stage');
    // The race: text typed after the offer. Claude Code's side refuses before filling: definitely not sent, back to waiting.
    await f.event('revoked', op.lease!, { beforeAdmission: true, composerSafe: true, detail: 'box-not-empty' }); await sending;
    expect(f.snap()).toMatchObject({ paused: false, quarantines: [], items: [{ status: 'waiting' }] });
    expect(f.enters()).toBe(0); expect(busy).toHaveBeenLastCalledWith('app', true); await f.transport.close();
  });

  it('declines to start when the screen is not safe, the text is too big, or priority changed while files were prepared', async () => {
    const f = await fixture(); await f.add(); const second = await f.add('two', 'different text');
    const mk = (name: string, o: Partial<ConstructorParameters<typeof ClaudeQueueTransport>[0]>) => { const t = new ClaudeQueueTransport({ queue: f.queue, worker: f.worker, inputSafe: () => true, ...o }); f.bind(t, name); return t; };
    const popup = mk('popup', { inputSafe: () => false }); await popup.offer('popup', 'incarnation', f.offer());
    const huge = mk('huge', { prepare: async () => ({ wireText: 'x'.repeat(262145), files: [] }) }); await huge.offer('huge', 'incarnation', f.offer(2));
    const raced = mk('race', { prepare: async p => { await f.queue.prioritize(f.id, second.item.queueItemId, 'incarnation'); return { wireText: p.originalText, files: [] }; } });
    await raced.offer('race', 'incarnation', f.offer(3)); // a different message is now first: the prepared one must not be sent under its identity
    expect(f.worker).not.toHaveBeenCalled(); expect(f.snap().items.every(i => i.status === 'waiting')).toBe(true);
    await Promise.all([popup.close(), huge.close(), raced.close(), f.transport.close()]);
  });

  it('gives an untouched claim back when the screen turns unsafe before the helper was told anything', async () => {
    let safe = true; const f = await fixture(() => safe); await f.add(); const original = f.storage.save;
    let commit!: () => void; f.storage.save = async (...a) => { await new Promise<void>(r => { commit = r; }); await original(...a); f.storage.save = original; };
    const pending = f.transport.offer('app', 'incarnation', f.offer());
    await vi.waitFor(() => expect(commit).toBeTypeOf('function')); safe = false; commit(); await pending; // went unsafe during the write
    expect(f.snap().items[0].status).toBe('waiting'); expect(f.worker).not.toHaveBeenCalled();
    safe = true; await f.deliver(2, 'batch', 'first-row'); // a fresh fence works
    const worker = f.worker.getMockImplementation()!; // the same, but unsafe while the helper takes ownership
    await f.add('again'); f.worker.mockImplementation(async (id, op) => { const r = await worker(id, op); if (op.type === 'queue-acquire') safe = false; return r; });
    const second = f.transport.offer('app', 'incarnation', f.offer(3));
    await vi.waitFor(() => expect(ids(f.worker, 'queue-revoke')).toHaveLength(1));
    expect(f.snap().items[0].status).toBe('waiting'); expect(f.snap().items[0].attempt).toBeUndefined();
    f.worker.mockImplementation(worker); safe = true; await f.deliver(4); await f.transport.close(); await second;
  });

  it('keeps a message unconfirmed, paused and unsent again when an answer is lost, and the person can dismiss it', async () => {
    const f = await fixture(); const first = await f.add();
    const pending = f.transport.offer('app', 'incarnation', f.offer()); const old = await f.stage(); await f.add('behind');
    await f.event('unknown', old); await pending;
    expect(f.snap()).toMatchObject({ paused: true, pauseCause: old.attemptId, items: [{ status: 'uncertain' }, {}] }); expect(f.transport.canControl('app')).toBe(false);
    await f.transport.offer('app', 'incarnation', f.offer(2)); expect(f.enters()).toBe(1); // nothing behind it may go
    const dismiss = f.transport.dismiss('app', first.item.queueItemId); expect(f.transport.dismiss('app', first.item.queueItemId)).toBe(dismiss);
    expect((await f.transport.poll('app', 'incarnation')).kind).toBe('abandon'); expect(f.worker.mock.calls.at(-1)?.[1].type).toBe('queue-revoke');
    await f.event('abandoned', old); await dismiss;
    expect(f.snap()).toMatchObject({ paused: false, quarantines: [], items: [{ sendId: 'behind', status: 'waiting' }], tombstones: [{ reason: 'dismissed' }] });
    expect(f.snap().pauseCause).toBeUndefined();
    await f.transport.dismiss('app', first.item.queueItemId); // a repeat is a no-op
    for (const kind of ['staged', 'admitted', 'accepted', 'transcript', 'revoked', 'unknown', 'recovered']) await f.event(kind, old, { uuid: 'late-row' }); // late evidence is ignored
    expect(f.transport.canControl('app')).toBe(false); // 'behind' is waiting
    await f.deliver(3, 'batch', 'behind-row');
    await f.queue.enqueue(f.id, { sendEpoch: f.snap().sendEpoch, sendId: 'manual', originalText: 'new manual', displayContent: 'new manual', attachments: [] }, undefined, true);
    const next = f.transport.offer('app', 'incarnation', f.offer(4, 'idle')); const fresh = await f.stage(); expect(fresh.sendId).toBe('manual');
    await f.add('q1'); await f.add('q2'); expect(f.snap().paused).toBe(false); // new messages queue in order, no leftover pause
    await f.event('accepted', fresh); await f.event('transcript', fresh, { uuid: 'manual-row' }); await next;
    for (const [seq, sendId] of [[5, 'q1'], [6, 'q2']] as const) { const p = f.transport.offer('app', 'incarnation', f.offer(seq)); const l = await f.stage(); expect(l.sendId).toBe(sendId); await f.event('accepted', l); await f.event('transcript', l, { uuid: sendId }); await p; }
    expect(f.snap()).toMatchObject({ paused: false, items: [] });
    const { q2, t2 } = await f.restart(); const calls = f.worker.mock.calls.length; // after a restart a repeat is still harmless
    await t2.dismiss('new', first.item.queueItemId); await t2.event('new', 'reloaded', { kind: 'unknown', attemptId: old.attemptId, wireHash: old.wireHash });
    expect(f.worker).toHaveBeenCalledTimes(calls); expect(t2.canControl('new')).toBe(true);
    expect((await q2.enqueue(f.id, { sendEpoch: q2.snapshot(f.id).sendEpoch, sendId: 's', originalText: 'head', displayContent: 'head', attachments: [] })).duplicate).toBe(true);
    await t2.close(); await f.transport.close();
  });

  it('keeps a queue paused for another reason paused when the unconfirmed message is dismissed, and ignores a slow cancel ACK', async () => {
    const f = await fixture(); const first = await f.add(); const pending = f.transport.offer('app', 'incarnation', f.offer()); const lease = await f.stage();
    await f.add('older'); await f.event('unknown', lease); await pending;
    const r = f.snap(); delete r.pauseCause; (f.queue as unknown as { records: Map<string, QueueJournal> }).records.set(f.id, r); // paused for another reason too
    const dismiss = f.transport.dismiss('app', first.item.queueItemId); await f.transport.poll('app', 'incarnation'); await f.event('abandoned', lease); await dismiss;
    expect(f.snap()).toMatchObject({ paused: true, items: [{ sendId: 'older', status: 'waiting' }] }); await f.transport.close();
    const g = await fixture(); const one = await g.add(); const original = g.worker.getMockImplementation()!; // a late worker answer must not cancel the NEXT lease
    let release!: (v: { status: string }) => void;
    g.worker.mockImplementation(async (id, op) => op.type === 'queue-enter' && !release ? new Promise<{ status: string }>(res => { release = res; }) : original(id, op));
    const offered = g.transport.offer('app', 'incarnation', g.offer()); const op = await g.transport.poll('app', 'incarnation'); const old = op.lease!;
    const oldEnter = g.event('staged', old); await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    await g.event('unknown', old); await offered;
    const dismissed = g.transport.dismiss('app', one.item.queueItemId); expect((await g.transport.poll('app', 'incarnation')).kind).toBe('abandon');
    await g.event('abandoned', old); await dismissed;
    await g.add('fresh'); const next = g.transport.offer('app', 'incarnation', g.offer(2)); const fresh = await g.stage();
    release({ status: 'revoked' }); await oldEnter;
    expect(ids(g.worker, 'queue-revoke')).toHaveLength(1);
    expect(g.snap().items[0]).toMatchObject({ status: 'delivering', attempt: { attemptId: fresh.attemptId } });
    await g.event('accepted', fresh); await next; await g.transport.close();
  });

  it('cancels before the final Enter and never calls half-staged text "not sent"', async () => {
    const f = await fixture(); await f.add(); const pending = f.transport.offer('app', 'incarnation', f.offer());
    const stageOp = await f.transport.poll('app', 'incarnation'); await f.transport.revoke('app');
    expect((await f.transport.poll('app', 'incarnation')).kind).toBe('revoke');
    await f.event('revoked', stageOp.lease!, { composerSafe: false, beforeAdmission: true }); await pending; // the person's newer draft stays
    expect(f.enters()).toBe(0); expect(f.snap().items[0].status).toBe('uncertain'); await f.transport.close();
  });

  it('lets go of held input once a briefly busy screen settles, drops it when a prompt owns the screen, and retries a failed release', async () => {
    let safe = true; const f = await fixture(() => safe, { waitInputSafe: async () => { safe = true; return true; } });
    await f.add(); const p = f.transport.offer('app', 'incarnation', f.offer()); const lease = await f.stage(); safe = false; // mid-redraw as it was accepted
    await f.event('accepted', lease); await p;
    expect(ids(f.worker, 'queue-release')).toHaveLength(1); expect(ids(f.worker, 'queue-abandon')).toHaveLength(0); expect(f.transport.canControl('app')).toBe(true); await f.transport.close();
    const card = { now: true }; const g = await fixture(() => card.now, { waitInputSafe: async () => false });
    await g.add(); const p2 = g.transport.offer('app', 'incarnation', g.offer()); const l2 = await g.stage(); card.now = false;
    await g.event('accepted', l2); await p2; // flushing could press a stale Enter on the card; holding would hold the answer forever
    expect(ids(g.worker, 'queue-release')).toHaveLength(0); expect(ids(g.worker, 'queue-abandon')).toHaveLength(1); expect(g.transport.canControl('app')).toBe(true); await g.transport.close();
    const h = await fixture(); await h.add(); const p3 = h.transport.offer('app', 'incarnation', h.offer()); const l3 = await h.stage();
    const original = h.worker.getMockImplementation()!; h.worker.mockImplementationOnce(async (id, op) => op.type === 'queue-release' ? { status: 'unknown' } : original(id, op));
    await h.event('accepted', l3); await p3; expect(h.transport.canControl('app')).toBe(false); // kept fenced, not reported as unconfirmed
    await h.transport.retryWorkerRelease('app', l3.attemptId); expect(h.transport.canControl('app')).toBe(true); expect(h.enters()).toBe(1); await h.transport.close();
  });

  it('answers a wake that arrived mid-attempt at once, and polls quickly only while a message is waiting', async () => {
    const f = await fixture(); await f.add();
    const pending = f.transport.offer('app', 'incarnation', f.offer()); const op = await f.transport.poll('app', 'incarnation'); expect(op.kind).toBe('stage');
    f.transport.requestIdle('app'); // the screen became safe mid-attempt
    await f.event('revoked', op.lease!, { beforeAdmission: true, composerSafe: true }); await pending; expect(f.snap().items[0].status).toBe('waiting');
    expect(await Promise.race([f.transport.poll('app', 'incarnation'), new Promise(r => setTimeout(() => r('late'), 1000))])).toEqual({ kind: 'idle' });
    await f.transport.close();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const g = await fixture(); let answered = false; const ask = () => { answered = false; void g.transport.poll('app', 'incarnation').then(() => { answered = true; }); };
      ask(); await vi.advanceTimersByTimeAsync(3500); expect(answered).toBe(false); // quiet poll with nothing to send
      await vi.advanceTimersByTimeAsync(17000); expect(answered).toBe(true);
      await g.add(); ask(); await vi.advanceTimersByTimeAsync(3500); expect(answered).toBe(true); await g.transport.close();
    } finally { vi.useRealTimers(); }
  });

  it('after a restart only asks about the original attempt, never resends, and confirms only requested proof', async () => {
    const f = await fixture(); await f.add();
    const claim = (await f.queue.claim(f.id, { boundaryId: 'old-boundary', boundarySeq: 1, incarnation: 'incarnation', alias, wireHash: 'a'.repeat(64) }))!;
    await f.queue.close(f.id, 'incarnation'); await f.transport.close();
    const onIssue = vi.fn(); const { q2, t2 } = await f.restart({ onIssue });
    const checking = t2.reconcile('new', claim.attempt.attemptId); const query = await t2.poll('new', 'reloaded');
    expect(query).toMatchObject({ kind: 'evidence', attempt: claim.attempt }); expect(query.lease).toBeUndefined();
    await t2.event('new', 'reloaded', { kind: 'recovered', attemptId: claim.attempt.attemptId, wireHash: claim.attempt.wireHash }); // no row found
    expect(await checking).toBe(false); expect(onIssue).toHaveBeenCalledWith('new', expect.objectContaining({ message: expect.stringContaining('conversation') }));
    expect(f.worker).not.toHaveBeenCalled(); expect(t2.canControl('new')).toBe(false);
    expect(q2.snapshot(f.id).items[0]).toMatchObject({ status: 'uncertain', attempt: { incarnation: 'incarnation', alias: { conversationId: 'conversation' } } });
    const verifyEvidence = vi.fn(async () => true); const { q2: q3, t2: t3 } = await f.restart({ verifyEvidence });
    const evidence = { kind: 'recovered', attemptId: claim.attempt.attemptId, wireHash: claim.attempt.wireHash, uuid: 'durable-original-row' };
    await expect(t3.event('new', 'reloaded', evidence)).rejects.toThrow('Unrequested');
    const again = t3.reconcile('new', claim.attempt.attemptId); const op = await t3.poll('new', 'reloaded');
    expect(op.kind).toBe('evidence'); expect(op.attempt?.incarnation).toBe('incarnation'); expect(op.lease).toBeUndefined();
    await expect(t3.event('new', 'incarnation', evidence)).rejects.toThrow('Stale');
    await expect(t3.event('new', 'reloaded', { ...evidence, wireHash: 'b'.repeat(64) })).rejects.toThrow('Unrequested');
    expect(q3.snapshot(f.id).items).toHaveLength(1);
    await t3.event('new', 'reloaded', evidence); expect(await again).toBe(true);
    expect(q3.snapshot(f.id)).toMatchObject({ paused: true, quarantines: [], items: [], tombstones: [{ reason: 'confirmed', transcriptUuid: 'durable-original-row', attempt: { incarnation: 'incarnation' } }] });
    expect(f.worker).not.toHaveBeenCalled(); await t2.close(); await t3.close();
  });
});

describe('a chat\'s queue as the screens see it (wired the way the app wires it)', () => {
  const roots: string[] = [];
  afterEach(async () => { vi.mocked(noteMilestone).mockClear(); for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true, maxRetries: 5 }); });
  async function wired(opts: { block?: () => QueueInputBlock | null } = {}) {
    const root = await mkdtemp(join(tmpdir(), 'queue-runtime-')); roots.push(root);
    const bridge = Object.assign(new EventEmitter(), { attachQueueTransport: vi.fn(), setQueueInitializer: vi.fn(), isReady: (): boolean => true, executeQueueClear: vi.fn(async () => ({ status: 'accepted', requestId: 'clear', claudeSessionId: 'new-conversation' })) });
    const manager = { claudeBridgeForQueues: () => bridge, getSession: () => ({ id: 's', cwd: root, provider: 'claude' }), sendInput: vi.fn(() => true), queueWorkerCommand: vi.fn(async (_id: string, c: { type: string }) => ({ status: c.type === 'queue-acquire' ? 'owned' : ['queue-release', 'queue-abandon'].includes(c.type) ? 'released' : 'revoked' })) };
    let safe = false; let working = false; const block = opts.block ?? (() => (safe ? null : 'screen'));
    const screens = { queueInputSafe: vi.fn(() => safe), queueInputBlock: vi.fn(() => block()), waitForQueueInputSafe: vi.fn(async () => safe) };
    const noteSend = vi.fn(); const publish = vi.fn();
    const runtime = wireClaudeQueues(manager as never, { facts: () => ({ working }), noteSend } as never, screens as never, publish as never, () => root) as ClaudeQueueRuntime;
    bridge.emit('native-ready', 's', 'inc'); bridge.emit('state', 's', { claudeSessionId: 'conversation', turnId: null });
    const identity = async (sid = 's') => { const r = await runtime.action(sid, { kind: 'identity' }); if (r.status !== 'identity') throw Error('identity: ' + JSON.stringify(r)); return r.identity; };
    await vi.waitFor(async () => expect((await runtime.action('s', { kind: 'identity' })).status).toBe('identity'));
    const send = async (sendId: string, text = sendId, sid = 's') => { const i = await identity(sid); const r = await runtime.action(sid, { kind: 'enqueue', queueId: i.queueId, payload: { sendEpoch: i.sendEpoch, sendId, originalText: text, displayContent: text, attachments: [] } }); if (r.status !== 'queued') throw Error('enqueue: ' + JSON.stringify(r)); return r.itemId; };
    const shown = () => (publish.mock.lastCall?.[2] as { paused: boolean; queue: { queueId: string; sendId: string; content: string; status: string; notice?: string }[] });
    const transport = () => bridge.attachQueueTransport.mock.lastCall![0] as ClaudeQueueTransport;
    const idleOffer = (seq = 1, more = {}) => transport().offer('s', 'inc', { boundaryId: 'idle' + seq, boundarySeq: seq, conversationId: 'conversation', turnId: null, kind: 'idle', expiresAt: Date.now() + 10000, ...more });
    const journal = async (queueId: string) => JSON.parse(await readFile(join(root, 'claude-queues', queueId + '.json'), 'utf8'));
    return { root, bridge, manager, runtime, publish, noteSend, screens, identity, send, shown, transport, idleOffer, journal, setSafe: (v = true) => { safe = v; }, setWorking: (v: boolean) => { working = v; } };
  }

  it('hands each new message to the app: noted once, shown with its words, and the screens\' safety check is the one asked', async () => {
    const f = await wired(); const id = await f.identity();
    await f.send('one', 'exact @file');
    expect(f.noteSend).toHaveBeenCalledWith('s', 'one'); expect(noteMilestone).toHaveBeenCalledWith('first_message');
    expect(f.publish).toHaveBeenCalledWith('s', IPC.SESSION_LIVE, expect.objectContaining({ sessionId: 's', kind: 'queue', queue: [expect.objectContaining({ content: 'exact @file', sendEpoch: id.sendEpoch })] }));
    expect(f.screens.queueInputSafe).toHaveBeenCalled(); await f.runtime.close();
  });

  it('answers "did you get my send?" without sending anything, and refuses another conversation\'s id', async () => {
    const f = await wired(); const id = await f.identity(); await f.send('arrived'); const sends = f.noteSend.mock.calls.length;
    expect(await f.runtime.action('s', { kind: 'lookup', queueId: id.queueId, sendId: 'arrived' })).toMatchObject({ status: 'lookup', found: true, identity: id });
    expect(await f.runtime.action('s', { kind: 'lookup', queueId: id.queueId, sendId: 'never-sent' })).toMatchObject({ status: 'lookup', found: false });
    expect(await f.runtime.action('s', { kind: 'lookup', queueId: '00000000-0000-4000-8000-000000000000', sendId: 'arrived' })).toMatchObject({ status: 'unknown' });
    expect(f.noteSend.mock.calls.length).toBe(sends); await f.runtime.close();
  });

  it('shows a stalled idle send after a short while with a note when the terminal box is busy; a quiet one stays hidden until unconfirmed, and dismissing returns the words', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const f = await wired(); f.setSafe(); await f.send('slow', 'hi');
      expect(f.shown().queue).toEqual([]); // an idle send is already drawn as a bubble
      await vi.advanceTimersByTimeAsync(9000); expect(f.shown().queue).toEqual([expect.objectContaining({ sendId: 'slow' })]);
      await f.idleOffer(1, { composerBusy: true }); expect(f.shown().queue[0].notice).toBeTruthy(); await f.runtime.close();
    } finally { vi.useRealTimers(); }
    const g = await wired(); g.setSafe(); await g.send('quiet', 'hi'); await g.transport().poll('s', 'inc');
    const pending = g.idleOffer(); const staged = await g.transport().poll('s', 'inc'); expect(staged.kind).toBe('stage'); expect(g.shown().queue).toEqual([]);
    await g.transport().event('s', 'inc', { kind: 'unknown', attemptId: staged.lease!.attemptId, wireHash: staged.lease!.wireHash }); await pending;
    const row = g.shown().queue[0]; expect(row).toMatchObject({ status: 'uncertain', content: 'hi' }); expect(row.notice).toBeTruthy(); // on THIS row, not pasted into the words
    const dismissing = g.runtime.action('s', { kind: 'dismiss', itemId: row.queueId });
    expect((await g.transport().poll('s', 'inc')).kind).toBe('abandon');
    await g.transport().event('s', 'inc', { kind: 'abandoned', attemptId: staged.lease!.attemptId, wireHash: staged.lease!.wireHash });
    expect(await dismissing).toEqual({ status: 'done', restore: { text: 'hi', attachments: [] } }); await g.runtime.close();
  });

  // WHY: an idle send is drawn as a bubble; a screen that reads not-ready for an instant must not make it hop into the strip and back.
  it('keeps an idle send out of the strip through a brief busy reading, and keeps it in the strip once moved there', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const f = await wired(); f.setSafe(); await f.send('a');
      const sending = () => (f.publish.mock.lastCall?.[2] as { sending?: string[] }).sending;
      expect(f.shown().queue).toEqual([]); expect(sending()).toEqual(['a']);
      // The terminal reads as not ready for a moment; a second send (not idle, so listed) makes the host publish meanwhile.
      f.setSafe(false); await f.send('b');
      expect(f.shown().queue.map((q) => q.sendId)).toEqual(['b']); expect(sending()).toEqual(['a']);
      // The reason outlasted the grace: now the strip lists it.
      await vi.advanceTimersByTimeAsync(2100);
      expect(f.shown().queue.map((q) => q.sendId)).toEqual(['a', 'b']);
      // Ready again: it does not hop back to a hidden bubble.
      f.setSafe(true); await f.send('c');
      expect(f.shown().queue.map((q) => q.sendId)).toEqual(['a', 'b', 'c']); await f.runtime.close();
    } finally { vi.useRealTimers(); }
  });

  it('shows an idle send in the strip at once when a question is waiting, without the grace', async () => {
    let block: QueueInputBlock | null = null;
    const f = await wired({ block: () => block }); f.setSafe(); await f.send('a');
    expect(f.shown().queue).toEqual([]);
    block = 'question'; f.setSafe(false); await f.send('b');
    expect(f.shown().queue.map((q) => q.sendId)).toEqual(['a', 'b']); await f.runtime.close();
  });

  it('Send now waits for cleanup, and a message it cannot send yet says why: differently per reason, only on the pressed one, and not for a passing reason', async () => {
    let block: QueueInputBlock | null = 'question'; const f = await wired({ block: () => block });
    const first = await f.send('first'); const second = await f.send('second');
    const barrier = (() => { let go!: () => void; const promise = new Promise<void>(r => { go = r; }); return { promise, go }; })();
    const revoke = vi.spyOn(f.transport(), 'revokeAndWait').mockReturnValueOnce(barrier.promise); const prioritize = vi.spyOn(ClaudeQueue.prototype, 'prioritize');
    const sending = f.runtime.action('s', { kind: 'send-now', itemId: second });
    await vi.waitFor(() => expect(revoke).toHaveBeenCalled()); expect(prioritize).not.toHaveBeenCalled(); // cleanup first
    barrier.go(); expect(await sending).toMatchObject({ status: 'done' }); expect(prioritize).toHaveBeenCalledTimes(1); prioritize.mockRestore();
    const note = (itemId: string) => f.shown().queue.find(r => r.queueId === itemId)?.notice;
    const question = note(second); expect(question).toBeTruthy(); expect(note(first)).toBeUndefined();
    block = 'screen'; await f.runtime.action('s', { kind: 'send-now', itemId: first });
    const screen = note(first); expect(screen).toBeTruthy(); expect(screen).not.toBe(question);
    block = 'updating'; await f.runtime.action('s', { kind: 'send-now', itemId: second }); expect(f.shown().queue.every(r => r.notice === undefined)).toBe(true);
    block = 'question'; await f.runtime.action('s', { kind: 'send-now', itemId: second }); expect(note(second)).toBe(question);
    block = null; f.setSafe(); f.runtime.wake('s'); // the question was answered: the note goes, the message stays
    await vi.waitFor(() => expect(note(second)).toBeUndefined()); expect(f.shown().queue.map(r => r.queueId)).toContain(second);
    await f.runtime.close();
  });

  it('Stop sends exactly one Escape even with an unhealthy helper; Clear waits for cleanup, runs once and keeps messages paused', async () => {
    const f = await wired(); f.setSafe(); f.setWorking(true); await f.send('pending', 'retain me'); f.setWorking(false); // waiting in the strip, not just sent (a Stop takes a just-sent message back)
    const unhealthy = vi.spyOn(f.bridge, 'isReady').mockReturnValue(false);
    expect(await f.runtime.action('s', { kind: 'stop' })).toMatchObject({ status: 'done' }); unhealthy.mockRestore();
    expect(f.manager.sendInput).toHaveBeenCalledExactlyOnceWith('s', '\x1b');
    await f.transport().poll('s', 'inc'); const offered = f.idleOffer(); const staged = await f.transport().poll('s', 'inc'); expect(staged.kind).toBe('stage');
    f.bridge.executeQueueClear.mockImplementation(async () => { f.bridge.emit('state', 's', { claudeSessionId: 'new-conversation' }); await f.runtime.identityChanged('s', 'clear', 'new-conversation'); return { status: 'accepted', requestId: 'clear', claudeSessionId: 'new-conversation' }; });
    const clearing = f.runtime.action('s', { kind: 'clear' }); const revoke = await f.transport().poll('s', 'inc');
    expect(revoke.kind).toBe('revoke'); expect(f.bridge.executeQueueClear).not.toHaveBeenCalled(); // not until the half-entered text is cleaned up
    await f.transport().event('s', 'inc', { kind: 'revoked', attemptId: staged.lease!.attemptId, wireHash: staged.lease!.wireHash, composerSafe: true, beforeAdmission: true });
    expect(await clearing).toMatchObject({ status: 'done' }); await offered; expect(f.bridge.executeQueueClear).toHaveBeenCalledTimes(1);
    expect(f.shown()).toMatchObject({ paused: true, queue: [expect.objectContaining({ content: 'retain me', status: 'waiting' })] });
    f.bridge.executeQueueClear.mockResolvedValueOnce({ status: 'failed' } as never);
    expect(await f.runtime.action('s', { kind: 'clear' })).toMatchObject({ status: 'unknown' }); await f.runtime.close();
  });

  it('serializes duplicate Clear reports without freezing again, and rebinds paused for a change made in the terminal', async () => {
    const f = await wired(); const id = await f.identity(); const kept = await f.send('retained', 'keep');
    const defer = () => { let go!: () => void; const promise = new Promise<void>(r => { go = r; }); return { promise, go }; };
    const entered = defer(), releaseRebind = defer(), releaseDup = defer();
    const freeze0 = ClaudeQueue.prototype.freezeForClear, rebind0 = ClaudeQueue.prototype.rebindAfterClear; let freezes = 0;
    const freeze = vi.spyOn(ClaudeQueue.prototype, 'freezeForClear').mockImplementation(async function (this: ClaudeQueue, ...a) { if (++freezes > 2) await releaseDup.promise; return freeze0.apply(this, a); });
    const rebind = vi.spyOn(ClaudeQueue.prototype, 'rebindAfterClear').mockImplementation(async function (this: ClaudeQueue, ...a) { entered.go(); await releaseRebind.promise; return rebind0.apply(this, a); });
    try {
      f.bridge.executeQueueClear.mockImplementation(async () => {
        const hook = f.runtime.identityChanged('s', 'clear', 'new-conversation'); await entered.promise;
        const duplicate = f.runtime.identityChanged('s', 'clear', 'new-conversation'); f.bridge.emit('state', 's', { claudeSessionId: 'new-conversation' });
        releaseRebind.go(); await hook; releaseDup.go(); await duplicate; return { status: 'accepted', requestId: 'clear', claudeSessionId: 'new-conversation' };
      });
      expect(await f.runtime.action('s', { kind: 'clear' })).toMatchObject({ status: 'done' });
      await f.runtime.action('s', { kind: 'identity' }); // drain the raw state report through the same chain
      expect(await f.journal(id.queueId)).toMatchObject({ alias: { conversationId: 'new-conversation' }, clear: { phase: 'rebound' }, paused: true, quarantines: [] }); expect(freezes).toBe(2);
      expect(await f.runtime.action('s', { kind: 'send-now', itemId: kept })).toMatchObject({ status: 'done' }); expect(f.shown().paused).toBe(false);
      await f.runtime.identityChanged('s', 'resume', 'external-conversation'); // an outside change rebinds, retained messages pause again
      expect(await f.journal(id.queueId)).toMatchObject({ alias: { conversationId: 'external-conversation' }, paused: true });
    } finally { releaseRebind.go(); releaseDup.go(); freeze.mockRestore(); rebind.mockRestore(); await f.runtime.close(); }
  });

  it('keeps sending after Claude Code changes conversation by itself, restarts its helper, or a chat did not close cleanly', async () => {
    const f = await wired();
    f.bridge.emit('state', 's', { claudeSessionId: 'cleared-elsewhere', turnId: null }); await f.runtime.identityChanged('s', 'clear', 'cleared-elsewhere');
    await f.send('after', 'hello'); // used to be refused until the chat was reopened
    const before = await f.identity(); await f.send('waiting', 'kept');
    f.bridge.emit('native-ready', 's', 'inc-2'); f.bridge.emit('state', 's', { claudeSessionId: 'cleared-elsewhere', turnId: null }); // the helper introduced itself again
    expect((await f.identity()).queueId).toBe(before.queueId); expect(f.shown().queue.map(r => r.content)).toContain('kept'); await f.send('after-restart');
    const close = vi.spyOn(ClaudeQueue.prototype, 'close').mockRejectedValueOnce(Error('Stale send epoch')); // closing threw: stayed marked live
    try { await expect(f.runtime.forget('s')).rejects.toThrow('Stale send epoch'); } finally { close.mockRestore(); }
    f.bridge.emit('native-ready', 's2', 'inc-reopened'); f.bridge.emit('state', 's2', { claudeSessionId: 'cleared-elsewhere', turnId: null });
    await f.send('reopened', 'again', 's2');
    f.bridge.emit('native-ready', 'other', 'inc-other'); f.bridge.emit('state', 'other', { claudeSessionId: 'cleared-elsewhere', turnId: null }); // a chat still using it cannot be robbed
    expect(await f.runtime.action('other', { kind: 'identity' })).toMatchObject({ status: 'rejected' });
    expect(await f.runtime.action('s2', { kind: 'identity' })).toMatchObject({ status: 'identity' }); await f.runtime.close();
  });

  it('links the conversation on the first send when the first link failed, instead of refusing every send', async () => {
    const root = await mkdtemp(join(tmpdir(), 'queue-runtime-')); roots.push(root);
    const bridge = Object.assign(new EventEmitter(), { attachQueueTransport: vi.fn(), setQueueInitializer: vi.fn(), isReady: (): boolean => true, executeQueueClear: vi.fn() });
    const manager = { claudeBridgeForQueues: () => bridge, getSession: () => ({ id: 's', cwd: root, provider: 'claude' }), sendInput: vi.fn(() => true), queueWorkerCommand: vi.fn(async () => ({ status: 'revoked' })) };
    const screens = { queueInputSafe: () => false, queueInputBlock: () => 'screen', waitForQueueInputSafe: async () => false };
    const bind = vi.spyOn(ClaudeQueue.prototype, 'bind').mockRejectedValueOnce(Error('disk busy'));
    const runtime = wireClaudeQueues(manager as never, { facts: () => null, noteSend: vi.fn() } as never, screens as never, vi.fn() as never, () => root) as ClaudeQueueRuntime;
    try {
      bridge.emit('native-ready', 's', 'inc'); bridge.emit('state', 's', { claudeSessionId: 'conversation', turnId: null });
      await vi.waitFor(() => expect(bind).toHaveBeenCalledTimes(1)); // no further report will come: the send must link it
      const id = await runtime.action('s', { kind: 'identity' }); if (id.status !== 'identity') throw Error('identity');
      expect(await runtime.action('s', { kind: 'enqueue', queueId: id.identity.queueId, payload: { sendEpoch: id.identity.sendEpoch, sendId: 'first', originalText: 'hi', attachments: [], displayContent: 'hi' } })).toMatchObject({ status: 'queued' });
      expect(bind.mock.calls.length).toBe(2);
    } finally { bind.mockRestore(); await runtime.close(); }
  });

  it('retries queue start-up after a failed first attempt instead of failing every later chat', async () => {
    const root = await mkdtemp(join(tmpdir(), 'queue-runtime-')); roots.push(root);
    const bridge = Object.assign(new EventEmitter(), { attachQueueTransport: vi.fn(), setQueueInitializer: vi.fn() });
    const runtime = new ClaudeQueueRuntime({ userDataRoot: () => root, bridge: bridge as any, manager: {} as any, inputSafe: () => false, working: () => false, publish: vi.fn(), noteSend: vi.fn() });
    const init = bridge.setQueueInitializer.mock.calls[0][0] as () => Promise<void>;
    const restore = vi.spyOn(ClaudeQueue.prototype, 'restore').mockRejectedValueOnce(new Error('EBUSY'));
    try {
      await expect(init()).rejects.toThrow('EBUSY');
      await expect(init()).resolves.toBeUndefined();
      expect(bridge.attachQueueTransport).toHaveBeenCalledTimes(1);
    } finally { restore.mockRestore(); }
    await runtime.close();
  });

  it('rolls a full, drained history to a fresh epoch only when asked for identity, and rejects the old epoch', async () => {
    const f = await wired(); const old = await f.identity();
    const original = ClaudeQueue.prototype.snapshot;
    const spy = vi.spyOn(ClaudeQueue.prototype, 'snapshot').mockImplementation(function (this: ClaudeQueue, id: string) { const r = original.call(this, id); r.cancelledCheckouts = Array.from({ length: 1024 }, (_, n) => ({ checkoutId: 'old-' + n, sessionId: 's', draftRevision: 0 })); return r; });
    let fresh; try { fresh = await f.identity(); } finally { spy.mockRestore(); }
    expect(fresh.sendEpoch).not.toBe(old.sendEpoch);
    expect(await f.runtime.action('s', { kind: 'enqueue', queueId: old.queueId, payload: { sendEpoch: old.sendEpoch, sendId: 'stale', originalText: 'old', attachments: [], displayContent: 'old' } })).toMatchObject({ status: 'rejected' });
    const item = await f.send('new'); await f.runtime.action('s', { kind: 'remove', itemId: item }); await f.runtime.forget('s');
    await expect(readFile(join(f.root, 'claude-queues', fresh.queueId + '.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' }); await f.runtime.close();
  });

  it('keeps a message that was mid-delivery when the helper restarted for checking, and never offers it again', async () => {
    const f = await wired(); f.setSafe(); const id = await f.identity(); await f.send('mid');
    await f.transport().poll('s', 'inc'); void f.idleOffer(); expect((await f.transport().poll('s', 'inc')).kind).toBe('stage');
    f.bridge.emit('native-ready', 's', 'inc-2'); f.bridge.emit('state', 's', { claudeSessionId: 'conversation', turnId: null });
    expect(await f.runtime.action('s', { kind: 'identity' })).toMatchObject({ status: 'identity' });
    const j = await f.journal(id.queueId); expect(j.live).toEqual({ incarnation: 'inc-2' });
    expect(j.items.find((i: { sendId: string }) => i.sendId === 'mid')?.status).toBe('uncertain'); expect(j.quarantines.length).toBeGreaterThan(0);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); // the quiet poll answers after 20 s
    try { const next = f.transport().poll('s', 'inc-2'); await vi.advanceTimersByTimeAsync(20000); expect((await next).kind).not.toBe('stage'); } finally { vi.useRealTimers(); }
    await f.runtime.close();
  });
});

describe('a Clear that is never confirmed, a restart, and terminal output', () => {
  const roots: string[] = [];
  afterEach(async () => { vi.restoreAllMocks(); for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true, maxRetries: 5 }); });
  async function chat() {
    const root = await mkdtemp(join(tmpdir(), 'queue-runtime-')); roots.push(root);
    const bridge = Object.assign(new EventEmitter(), { attachQueueTransport: vi.fn(), setQueueInitializer: vi.fn(), isReady: (): boolean => true, executeQueueClear: vi.fn(async (): Promise<any> => ({ status: 'unknown' })) });
    const manager = { claudeBridgeForQueues: () => bridge, getSession: () => ({ id: 's', cwd: root, provider: 'claude' }), sendInput: vi.fn(() => true), queueWorkerCommand: vi.fn(async (_id: string, c: { type: string }) => ({ status: c.type === 'queue-acquire' ? 'owned' : ['queue-release', 'queue-abandon'].includes(c.type) ? 'released' : 'revoked' })) };
    let safe = false; const publish = vi.fn();
    const screens = { queueInputSafe: () => safe, queueInputBlock: () => (safe ? null : 'screen'), waitForQueueInputSafe: async () => safe };
    const runtime = wireClaudeQueues(manager as never, { facts: () => ({ working: false }), noteSend: vi.fn() } as never, screens as never, publish as never, () => root) as ClaudeQueueRuntime;
    bridge.emit('native-ready', 's', 'inc'); bridge.emit('state', 's', { claudeSessionId: 'conversation', turnId: null });
    await vi.waitFor(async () => expect((await runtime.action('s', { kind: 'identity' })).status).toBe('identity'));
    const r = await runtime.action('s', { kind: 'identity' }); if (r.status !== 'identity') throw Error('identity');
    const id = r.identity;
    const send = (sendId: string) => runtime.action('s', { kind: 'enqueue', queueId: id.queueId, payload: { sendEpoch: id.sendEpoch, sendId, originalText: sendId, attachments: [], displayContent: sendId } });
    const shown = () => (publish.mock.lastCall![2] as { queue: { queueId: string; content: string; paused: boolean }[] }).queue;
    const transport = () => bridge.attachQueueTransport.mock.lastCall![0] as ClaudeQueueTransport;
    return { root, bridge, manager, runtime, id, send, shown, transport, setSafe: () => { safe = true; } };
  }
  /** Clear comes back unconfirmed while the clear/start hook is still rebinding, at some point of the rebind. */
  const clearDuringHook = async (f: Awaited<ReturnType<typeof chat>>, source: string, delay: number) => {
    let hook: Promise<unknown> = Promise.resolve();
    f.bridge.executeQueueClear.mockImplementation(async () => {
      hook = f.runtime.identityChanged('s', source, 'new'); hook.catch(() => {});
      for (let i = 0; i < delay; i++) await Promise.resolve();
      if (delay < 0) await new Promise(r => setTimeout(r, -delay)); // a real delay, past the file writes
      return { status: 'unknown' };
    });
    await f.runtime.action('s', { kind: 'clear' }); await hook;
    expect(await f.send('x')).toMatchObject({ status: 'queued' }); await f.runtime.close();
  };

  it('lets the chat send again after an unconfirmed Clear, without sending the old message', async () => {
    const f = await chat(); await f.send('old');
    expect((await f.runtime.action('s', { kind: 'clear' })).status).toBe('unknown');
    await f.send('new');
    expect(f.shown().map(q => [q.content, q.paused])).toEqual([['old', true], ['new', false]]);
    expect((await f.runtime.action('s', { kind: 'send-now', itemId: f.shown()[0].queueId })).status).toBe('done');
    expect((await f.runtime.action('s', { kind: 'clear' })).status).toBe('unknown'); // can be asked again
    await f.runtime.close();
  });

  it.each([0, 1, 2, 3, 5, 8, 12, 20, 40, -1, -2, -4])('keeps accepting sends when the clear hook is still running as Clear comes back unconfirmed (delay %i)', async delay => {
    await clearDuringHook(await chat(), 'clear', delay);
  });

  it.each(['startup', 'resume'].flatMap(source => [0, 12, -1].map(delay => [source, delay] as const)))('moves to the new conversation when a %s hook lands during an unconfirmed Clear (delay %i)', async (source, delay) => {
    await clearDuringHook(await chat(), source, delay);
  });

  it('links again after a write failed while the chat was being linked', async () => {
    vi.spyOn(ClaudeQueue.prototype, 'abandonClear').mockRejectedValueOnce(Error('disk full'));
    const f = await chat(); f.setSafe(); await f.send('x');
    await f.transport().poll('s', 'inc');
    void f.transport().offer('s', 'inc', { boundaryId: 'idle', boundarySeq: 1, conversationId: 'conversation', turnId: null, kind: 'idle', expiresAt: Date.now() + 15000 });
    expect((await f.transport().poll('s', 'inc')).kind).toBe('stage'); // really delivered, not only listed
    await f.runtime.close();
  });

  it('after a restart, drops a half-done Clear and an edit held by a chat that is gone', async () => {
    const f = await chat(); await f.send('kept'); const item = f.shown()[0].queueId;
    await f.runtime.action('s', { kind: 'checkout', itemId: item, token: { checkoutId: 'edit', sessionId: 's', draftRevision: 0, sendEpoch: f.id.sendEpoch } });
    f.bridge.executeQueueClear.mockImplementation(() => new Promise(() => {}));
    void f.runtime.action('s', { kind: 'clear' }); // still in flight when the app quits
    await vi.waitFor(() => expect(f.bridge.executeQueueClear).toHaveBeenCalled());
    const bridge = Object.assign(new EventEmitter(), { attachQueueTransport: vi.fn(), setQueueInitializer: vi.fn(), isReady: () => true });
    const publish = vi.fn();
    const next = new ClaudeQueueRuntime({ userDataRoot: () => f.root, bridge: bridge as any, manager: f.manager as any, inputSafe: () => false, working: () => false, publish, noteSend: vi.fn() });
    bridge.emit('native-ready', 's2', 'inc-2'); bridge.emit('state', 's2', { claudeSessionId: 'conversation', turnId: null });
    await vi.waitFor(() => expect(publish.mock.lastCall?.[1].queue).toEqual([expect.objectContaining({ content: 'kept', editing: false, paused: true })]));
    expect((await next.action('s2', { kind: 'send-now', itemId: item })).status).toBe('done');
    await next.close();
  });

  it('with nothing queued, terminal output asks Claude Code for nothing and copies no saved queue', async () => {
    const f = await chat(); f.setSafe();
    const idle = vi.spyOn(f.transport(), 'requestIdle'); const copies = vi.spyOn(ClaudeQueue.prototype, 'snapshot');
    const wake = async () => { for (let i = 0; i < 20; i++) f.runtime.wake('s'); await new Promise(r => setTimeout(r, 0)); };
    await wake();
    expect(idle).not.toHaveBeenCalled(); expect(copies).not.toHaveBeenCalled();
    await f.send('w'); idle.mockClear(); await wake();
    expect(idle).toHaveBeenCalled();
    copies.mockRestore(); await f.runtime.close();
  });

  it('keeps waking while Claude Code\u2019s own box was last seen holding text, so that reading cannot go stale', async () => {
    const f = await chat(); f.setSafe();
    const offer = (boundarySeq: number, composerBusy?: true) => f.transport().offer('s', 'inc', { boundaryId: 'b' + boundarySeq, boundarySeq, conversationId: 'conversation', turnId: null, kind: 'idle', expiresAt: Date.now() + 10000, ...(composerBusy ? { composerBusy } : {}) });
    const idle = vi.spyOn(f.transport(), 'requestIdle');
    await offer(1, true); f.runtime.wake('s'); await new Promise(r => setTimeout(r, 0));
    expect(idle).toHaveBeenCalledTimes(1);
    await offer(2); idle.mockClear(); f.runtime.wake('s'); await new Promise(r => setTimeout(r, 0));
    expect(idle).not.toHaveBeenCalled();
    await f.runtime.close();
  });
});
