import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { mkdtemp, rm, writeFile, mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeQueue } from '../src/main/claude-queue';
import { ClaudeQueueStore } from '../src/main/claude-queue-store';
import type { QueueAttempt, QueueJournal, QueuePayload, QueueStorage } from '../src/shared/conversation-queue-types';

// The host's list of messages waiting to be sent to a Claude Code chat: what it keeps, in what order, and what it
// refuses to do twice. First against an in-memory journal, then against the real private files on disk.
const alias = { provider: 'claude' as const, conversationId: 'conversation-one' };
const payload = (sendId = 'send-one') => ({ sendId, originalText: '  Read @notes.md\nexactly é ', attachments: ['/tmp/a.png', '/tmp/notes.md'], displayContent: 'Original display\nwith image' });
type Opts = { maxItems?: number; maxTombstones?: number; maxCheckouts?: number; ready?: () => boolean };
function memory() {
  const records = new Map<string, QueueJournal>();
  const store: QueueStorage = {
    load: async () => structuredClone([...records.values()]),
    retire: vi.fn(async (id, expected) => { if (records.get(id)?.revision !== expected) throw Error('revision conflict'); records.delete(id); }),
    save: vi.fn(async (record, expected) => { if ((records.get(record.queueId)?.revision ?? null) !== expected) throw Error('revision conflict'); records.set(record.queueId, structuredClone(record)); }),
  };
  return { store, records };
}
async function fixture(options: Opts = {}) {
  const m = memory(); const publish = vi.fn();
  const q = new ClaudeQueue({ storage: m.store, publish, ready: () => true, ...options });
  await q.restore(); const id = await q.bind(alias, 'live-one');
  return { ...m, q, id, publish, reopen: async (extra: Opts = {}, live = 'new-live') => { const r = new ClaudeQueue({ storage: m.store, ...extra }); await r.restore(); await r.bind(alias, live); return r; } };
}
const enqueue = (q: ClaudeQueue, id: string, p: Omit<QueuePayload, 'sendEpoch'> & { sendEpoch?: string }) => q.enqueue(id, { sendEpoch: q.snapshot(id).sendEpoch, ...p });
// Each boundary id gets the next sequence number, like Claude Code's own fences.
const sequences = new WeakMap<ClaudeQueue, Map<string, number>>();
const claim = (q: ClaudeQueue, id: string, boundaryId = 'batch-one', incarnation = 'live-one', a = alias) => {
  let map = sequences.get(q); if (!map) { map = new Map(); sequences.set(q, map); }
  const key = incarnation + ':' + boundaryId; if (!map.has(key)) map.set(key, map.size + 1);
  return q.claim(id, { boundaryId, boundarySeq: map.get(key)!, incarnation, alias: a, wireHash: 'a'.repeat(64) });
};
const attemptOf = async (q: ClaudeQueue, id: string, ...rest: [string?, string?]) => (await claim(q, id, ...rest))!.attempt;
const editor = (checkoutId = 'edit', extra = {}) => ({ checkoutId, sessionId: 'screen', draftRevision: 1, ...extra });
const slot = (q: ClaudeQueue, id: string) => q.snapshot(id).items[0];

describe('waiting messages are delivered in order, one at a time, and only when it is safe', () => {
  it('keeps the original words, hands out one claim at a time in order, and never lets callers change the saved list', async () => {
    const { q, id } = await fixture();
    const p = payload(); const pending = enqueue(q, id, p); p.attachments.length = 0; // caller changes its copy mid-write
    const first = await pending; await enqueue(q, id, payload('second'));
    expect(first.item).toMatchObject(payload());
    const copy = q.snapshot(id); copy.items[0].attachments.length = 0;
    expect(slot(q, id).attachments).toEqual(payload().attachments);
    const a = (await claim(q, id))!; expect(a.item.sendId).toBe('send-one');
    expect(await claim(q, id, 'batch-two')).toBeNull(); // one active delivery
    const attempt = structuredClone(a.attempt);
    a.item.attachments.length = 0; a.attempt.alias.conversationId = 'changed'; // the returned claim is a copy too
    expect(slot(q, id).attempt?.alias).toEqual(alias); expect(slot(q, id).attachments).toEqual(payload().attachments);
    await q.confirm(id, attempt, 'transcript-one');
    expect((await claim(q, id, 'batch-two'))?.item.sendId).toBe('second');
  });

  it('claims only with a ready screen, the live helper, an unused fence and without touching storage for stale tokens', async () => {
    let ready = false; const ask = vi.fn(() => ready);
    const { q, id, store, reopen } = await fixture({ ready: ask }); await enqueue(q, id, payload());
    expect(await claim(q, id)).toBeNull(); ready = true;
    ask.mockClear(); const saves = vi.mocked(store.save).mock.calls.length;
    expect(await claim(q, id, 'batch-one', 'stale')).toBeNull();
    expect(ask).not.toHaveBeenCalled(); expect(store.save).toHaveBeenCalledTimes(saves); // an obsolete token costs nothing
    const a = (await claim(q, id))!; await q.confirm(id, a.attempt, 'u1');
    await enqueue(q, id, payload('two')); expect(await claim(q, id)).toBeNull(); // that boundary is used up
    const restored = await reopen({ ready: () => true }, 'live-two');
    expect(restored.snapshot(id).paused).toBe(true); expect(await claim(restored, id, 'new', 'live-two')).toBeNull(); // restart waits for a deliberate resume
    await restored.prioritize(id, slot(restored, id).queueItemId, 'live-two');
    expect((await claim(restored, id, 'new', 'live-two'))?.item.sendId).toBe('two');
    await expect(enqueue(q, id, payload('stale-writer'))).rejects.toThrow(/revision conflict/); // the old instance cannot overwrite
  });

  it('remembers the highest fence in constant space and rejects old sequence numbers under any name', async () => {
    const { q, id } = await fixture(); await enqueue(q, id, payload());
    for (let n = 0; n < 300; n++) await q.notSent(id, await attemptOf(q, id, 'boundary-' + n));
    expect(await claim(q, id, 'boundary-0')).toBeNull();
    const next = (await claim(q, id, 'next'))!; expect(next.attempt.boundarySeq).toBe(301);
    expect(q.snapshot(id).boundaryHighWater).toBe(301);
    await q.notSent(id, next.attempt);
    expect(await q.claim(id, { ...next.attempt, boundaryId: 'different-name', alias })).toBeNull();
  });

  it('answers each Send now priority and interrupt request, and lets Stop leave waiting messages alone', async () => {
    const { q, id } = await fixture(); await enqueue(q, id, payload()); const b = await enqueue(q, id, payload('two'));
    expect(await q.prioritize(id, b.item.queueItemId, 'live-one', true)).toEqual({ interrupt: true });
    const first = (await claim(q, id))!; expect(first.item.sendId).toBe('two');
    await enqueue(q, id, payload('three')); await q.stop(id, 'live-one');
    expect(q.snapshot(id).paused).toBe(false);
    expect(await claim(q, id, 'after-stop')).toBeNull(); // the half-sent message must be resolved first
    await q.accept(id, first.attempt, 'native-resolved');
    expect((await claim(q, id, 'after-stop'))?.item.sendId).toBe('send-one');
    expect(q.snapshot(id).items.find(i => i.sendId === 'two')?.status).toBe('uncertain');
  });

  it('keeps the same claim valid only while the screen stays ready and nothing frozen it', async () => {
    let ready = true; const { q, id } = await fixture({ ready: () => ready }); await enqueue(q, id, payload()); const a = await attemptOf(q, id);
    expect(q.isCurrentClaim(id, a)).toBe(true); ready = false; expect(q.isCurrentClaim(id, a)).toBe(false); ready = true;
    expect(q.isCurrentClaim(id, { ...a, wireHash: 'b'.repeat(64) })).toBe(false);
    await q.freezeForClear(id, 'live-one'); expect(q.isCurrentClaim(id, a)).toBe(false);
  });
});

describe('what the queue refuses to take twice or at all', () => {
  it('treats a repeated send as the same message, even when asked at the same moment, and refuses a changed one', async () => {
    const { q, id } = await fixture({ maxTombstones: 2 });
    const [a, b] = await Promise.all([enqueue(q, id, payload()), enqueue(q, id, payload())]);
    expect(a.item.queueItemId).toBe(b.item.queueItemId); expect(b.duplicate).toBe(true);
    await expect(enqueue(q, id, { ...payload(), originalText: 'conflict' })).rejects.toThrow(/different payload/);
    await q.remove(id, a.item.queueItemId);
    expect((await enqueue(q, id, payload())).duplicate).toBe(true); // still remembered after removal
    const second = await enqueue(q, id, payload('second')); await q.remove(id, second.item.queueItemId);
    await expect(enqueue(q, id, payload('third'))).rejects.toThrow(/identity history/); // never forgets one to make room
  });

  it('checks size, shape and source before copying attachment files, and copies once per real message', async () => {
    const { q, id } = await fixture({ maxItems: 1 }); const prepare = vi.fn(async () => ['/private/retained.png']);
    const p = { ...payload(), sendEpoch: q.snapshot(id).sendEpoch };
    const first = await q.enqueue(id, p, prepare); expect(slot(q, id).preparedAttachments).toEqual(['/private/retained.png']);
    expect((await q.enqueue(id, p, prepare)).duplicate).toBe(true);
    await expect(q.enqueue(id, { ...p, sendId: 'full' }, prepare)).rejects.toThrow(/full/);
    await expect(q.enqueue(id, { ...p, sendId: 'stale', sendEpoch: randomUUID() }, prepare)).rejects.toThrow(/epoch/);
    expect(prepare).toHaveBeenCalledTimes(1);
    await q.remove(id, first.item.queueItemId);
    await expect(enqueue(q, id, { ...payload('big'), source: 'task-notification' } as never)).rejects.toThrow(/payload/);
    await expect(enqueue(q, id, { ...payload('big'), originalText: 'x'.repeat(262145) })).rejects.toThrow(/payload/);
    expect(await q.enqueue(id, { ...p, sendId: 'next' }, prepare)).toMatchObject({ duplicate: false }); expect(prepare).toHaveBeenCalledTimes(2);
  });

  it('refuses to save over a different durable state and says nothing is queued when the write fails', async () => {
    const { q, id, store, publish } = await fixture();
    const original = store.save; let finish!: () => void;
    vi.mocked(store.save).mockImplementationOnce(async (...args) => { await new Promise<void>(r => { finish = r; }); await original(...args); });
    const pending = enqueue(q, id, payload()); await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    expect(q.snapshot(id).items).toHaveLength(0); expect(publish).toHaveBeenCalledTimes(1); // not visible until saved
    finish(); await pending;
    vi.mocked(store.save).mockRejectedValueOnce(Error('disk full'));
    await expect(claim(q, id)).rejects.toThrow('disk full'); expect(slot(q, id).status).toBe('waiting');
    let release!: () => void; // a claim is handed out only after its write completes
    vi.mocked(store.save).mockImplementationOnce(async (...args) => { await new Promise<void>(r => { release = r; }); await original(...args); });
    let returned = false; const claiming = claim(q, id).then(v => { returned = true; return v; });
    await vi.waitFor(() => expect(release).toBeTypeOf('function')); expect(returned).toBe(false); expect(slot(q, id).status).toBe('waiting');
    release(); expect((await claiming)?.item.status).toBe('delivering');
    const a = slot(q, id).attempt as QueueAttempt;
    vi.mocked(store.save).mockRejectedValueOnce(Error('storage offline'));
    await expect(q.freezeForClear(id, 'live-one')).rejects.toThrow('storage offline');
    expect(q.snapshot(id).clear).toBeNull(); expect(q.isCurrentClaim(id, a)).toBe(true);
    const fresh = await fixture(); vi.mocked(fresh.store.save).mockRejectedValueOnce(Error('storage offline'));
    await expect(enqueue(fresh.q, fresh.id, payload())).rejects.toThrow('storage offline');
    expect(fresh.q.snapshot(fresh.id).items).toHaveLength(0); expect(fresh.publish).toHaveBeenCalledTimes(1);
  });

  it('rejects duplicate aliases from storage and exposes nothing from a failed restore', async () => {
    const { records, id } = await fixture(); const one = structuredClone(records.get(id)!);
    const dup = new ClaudeQueue({ storage: { load: async () => [one, { ...one, queueId: randomUUID() }], save: async () => {}, retire: async () => {} } });
    await expect(dup.restore()).rejects.toThrow(/alias/); expect(() => dup.snapshot(id)).toThrow(/restored/);
  });
});

describe('send epochs (fresh start for duplicate detection)', () => {
  it('rotates only once nothing is active, then rejects every replay from the old epoch', async () => {
    const { q, id } = await fixture({ maxTombstones: 2 }); const old = q.snapshot(id).sendEpoch;
    const first = await enqueue(q, id, payload()); await expect(q.rotateSendEpoch(id, old)).rejects.toThrow(/active/);
    await q.remove(id, first.item.queueItemId); const second = await enqueue(q, id, payload('two')); await q.remove(id, second.item.queueItemId);
    const next = await q.rotateSendEpoch(id, old); expect(next).not.toBe(old);
    await expect(enqueue(q, id, { ...payload(), sendEpoch: old })).rejects.toThrow(/epoch/);
    await expect(q.rotateSendEpoch(id, old)).rejects.toThrow(/epoch/);
    expect((await enqueue(q, id, { ...payload(), sendEpoch: next })).duplicate).toBe(false);
  });

  it('keeps going past 1,024 sends through fresh epochs, and survives a failed rotation or retirement', async () => {
    const { q, id, store } = await fixture({ maxTombstones: 8 }); const originalEpoch = q.snapshot(id).sendEpoch;
    for (let n = 0; n < 1030; n++) {
      if (q.snapshot(id).tombstones.length === 8) await q.rotateSendEpoch(id, q.snapshot(id).sendEpoch);
      const row = await enqueue(q, id, payload('same-id-' + (n % 8))); await q.remove(id, row.item.queueItemId);
    }
    expect(q.snapshot(id).tombstones.length).toBeLessThanOrEqual(8);
    await expect(q.enqueue(id, { ...payload('same-id-0'), sendEpoch: originalEpoch })).rejects.toThrow(/epoch/);
    const epoch = q.snapshot(id).sendEpoch; vi.mocked(store.save).mockRejectedValueOnce(Error('rotation IO'));
    await expect(q.rotateSendEpoch(id, epoch)).rejects.toThrow('rotation IO');
    expect(q.snapshot(id).sendEpoch).toBe(epoch); // the identity history is kept, so a repeat is still a duplicate
    expect((await enqueue(q, id, payload('same-id-' + ((1029) % 8)))).duplicate).toBe(true);
    await q.rotateSendEpoch(id, epoch); vi.mocked(store.retire).mockRejectedValueOnce(Error('retire IO'));
    await expect(q.close(id, 'live-one')).rejects.toThrow('retire IO');
    expect(q.snapshot(id).live).toBeNull(); await q.retireClosed(id); expect(() => q.snapshot(id)).toThrow(/Unknown/);
  });

  it('frees registry room after many empty chats without bringing an old id back', async () => {
    const { q, id, store } = await fixture(); await q.close(id, 'live-one');
    expect(() => q.snapshot(id)).toThrow(/Unknown/);
    await expect(q.enqueue(id, { ...payload(), sendEpoch: randomUUID() })).rejects.toThrow(/Unknown/);
    for (let n = 0; n < 140; n++) { const next = await q.bind({ ...alias, conversationId: 'unused-' + n }, 'live'); await q.close(next, 'live'); }
    expect(await store.load()).toEqual([]); expect(await q.bind(alias, 'replacement')).not.toBe(id);
  });

  it('closing keeps unsent messages, edits and remembered ids, and a later chat binds without auto-sending', async () => {
    const { q, id } = await fixture(); const first = await enqueue(q, id, payload());
    await q.checkout(id, first.item.queueItemId, editor());
    await expect(q.rotateSendEpoch(id, q.snapshot(id).sendEpoch)).rejects.toThrow(/active/);
    await q.close(id, 'live-one'); expect(q.snapshot(id)).toMatchObject({ paused: true, live: null }); expect(slot(q, id).checkout).toBeDefined();
    await q.bind(alias, 'live-two'); expect(await claim(q, id)).toBeNull();
    await q.cancelCheckout(id, editor()); await q.remove(id, first.item.queueItemId); await q.close(id, 'live-two');
    expect(q.snapshot(id).tombstones).toHaveLength(1); // not forgotten by automatic empty retirement
    await expect(q.retireClosed(id)).rejects.toThrow(/recoverable/);
    await q.rotateSendEpoch(id, q.snapshot(id).sendEpoch); await q.retireClosed(id); expect(() => q.snapshot(id)).toThrow(/Unknown/);
  });
});

describe('editing a waiting message', () => {
  it('reserves it idempotently, survives a restart, and only the matching editor can finish it', async () => {
    const { q, id, reopen } = await fixture(); const a = await enqueue(q, id, payload()); const e = editor('edit-one', { draftRevision: 4 });
    const x = await q.checkout(id, a.item.queueItemId, e); expect(x).toMatchObject({ ...payload(), checkout: e });
    expect(await q.checkout(id, a.item.queueItemId, e)).toEqual(x); expect(await claim(q, id)).toBeNull();
    await expect(q.ackCheckout(id, { ...e, draftRevision: 5 })).rejects.toThrow(/checkout/);
    const restored = await reopen({}, 'again'); expect(slot(restored, id).checkout).toEqual(e);
    await restored.cancelCheckout(id, e); expect(slot(restored, id).checkout).toBeUndefined();
    await expect(restored.checkout(id, a.item.queueItemId, e)).rejects.toThrow(/cancelled/);
    const again = { ...e, checkoutId: 'edit-after-cancel' };
    await restored.checkout(id, a.item.queueItemId, again); await restored.ackCheckout(id, again); await restored.ackCheckout(id, again);
    expect(restored.snapshot(id).items).toHaveLength(0); expect((await enqueue(restored, id, payload())).duplicate).toBe(true);
  });

  it('removes or edits only a still-waiting message, and repeated cancels never release a newer editor', async () => {
    const { q, id, reopen } = await fixture(); const a = await enqueue(q, id, payload()); const b = await enqueue(q, id, payload('two'));
    expect(await q.remove(id, b.item.queueItemId)).toMatchObject(payload('two'));
    const old = editor('cancelled'); await q.checkout(id, a.item.queueItemId, old); await q.cancelCheckout(id, old);
    await expect(q.cancelCheckout(id, old)).resolves.toBeUndefined();
    await expect(q.checkout(id, a.item.queueItemId, old)).rejects.toThrow(/cancelled/);
    const newer = editor('newer', { sessionId: 'screen-two', draftRevision: 2 }); await q.checkout(id, a.item.queueItemId, newer);
    await q.cancelCheckout(id, old); expect(slot(q, id).checkout).toEqual(newer);
    const restored = await reopen({ ready: () => true }, 'again'); await restored.cancelCheckout(id, old); expect(slot(restored, id).checkout).toEqual(newer);
    await restored.cancelCheckout(id, newer); await restored.resume(id, 'again'); await claim(restored, id, 'c', 'again'); // now it is being delivered
    await expect(restored.remove(id, a.item.queueItemId)).rejects.toThrow(/waiting/);
    await expect(restored.checkout(id, a.item.queueItemId, editor('x'))).rejects.toThrow(/waiting/);
  });

  it('bounds old cancellations and rejects editor requests from before an epoch change', async () => {
    const { q, id } = await fixture({ maxCheckouts: 16 }); const row = await enqueue(q, id, payload()); const oldEpoch = q.snapshot(id).sendEpoch;
    const first = editor('old-cancel', { sendEpoch: oldEpoch });
    await q.checkout(id, row.item.queueItemId, first); await q.cancelCheckout(id, first);
    await q.remove(id, row.item.queueItemId); const epoch = await q.rotateSendEpoch(id, oldEpoch);
    const next = await enqueue(q, id, payload('next'));
    await expect(q.checkout(id, next.item.queueItemId, first)).rejects.toThrow(/epoch/);
    await expect(q.checkout(id, next.item.queueItemId, editor('unscoped'))).rejects.toThrow(/epoch/);
    const owner = { ...first, sendEpoch: epoch }; await q.checkout(id, next.item.queueItemId, owner);
    await expect(q.cancelCheckout(id, first)).rejects.toThrow(/epoch/);
    await q.cancelCheckout(id, editor('unscoped')); expect(slot(q, id).checkout).toEqual(owner);
    await q.cancelCheckout(id, owner);
    for (let n = 0; n < 15; n++) { const t = { checkoutId: 'terminal-' + n, sessionId: 'screen', draftRevision: n, sendEpoch: epoch }; await q.checkout(id, next.item.queueItemId, t); await q.cancelCheckout(id, t); }
    expect(q.snapshot(id).cancelledCheckouts).toHaveLength(16);
    await expect(q.checkout(id, next.item.queueItemId, { checkoutId: 'overflow', sessionId: 'screen', draftRevision: 2000, sendEpoch: epoch })).rejects.toThrow(/history full/);
    await q.cancelCheckout(id, owner); expect(slot(q, id).checkout).toBeUndefined(); // an old terminal cancel still works at the cap
  });
});

describe('a message whose delivery is unclear is never sent again on its own', () => {
  it.each([false, true])('restores it as unconfirmed after a restart (Claude Code accepted it: %s)', async accepted => {
    const { q, id, reopen } = await fixture(); await enqueue(q, id, payload());
    const a = await attemptOf(q, id); if (accepted) await q.accept(id, a, 'receipt-one');
    const restored = await reopen(); const row = slot(restored, id);
    expect(row.status).toBe('uncertain'); expect(row.attempt?.receipt).toBe(accepted ? 'receipt-one' : undefined);
    if (accepted) await restored.resume(id, 'new-live'); else await expect(restored.resume(id, 'new-live')).rejects.toThrow(/quarantine/);
    expect(await claim(restored, id, 'new-boundary', 'new-live')).toBeNull();
    await restored.confirm(id, a, 'actual-human-attachment');
    expect(restored.snapshot(id).items).toHaveLength(0); expect((await enqueue(restored, id, payload())).duplicate).toBe(true);
  });

  it('keeps entering the chat, accepting and confirming separate, and holds Clear until the handoff is settled', async () => {
    const { q, id } = await fixture(); await enqueue(q, id, payload()); const a = await attemptOf(q, id);
    await q.admit(id, a, 'native-CAS');
    expect(slot(q, id).attempt).toMatchObject({ admission: 'native-CAS' }); expect(slot(q, id).attempt?.receipt).toBeUndefined();
    const c = await q.freezeForClear(id, 'live-one');
    await expect(q.beginClear(id, c.clearId)).rejects.toThrow(/unresolved/);
    await expect(q.rebindAfterClear(id, c.clearId, alias, 'next')).rejects.toThrow(/Clear/);
    await expect(q.revokeBeforeAdmission(id, a, { revocationId: 'revoked', composerEmpty: true })).rejects.toThrow(/admission/);
    const other = await fixture(); await enqueue(other.q, other.id, payload()); const oa = await attemptOf(other.q, other.id);
    await other.q.admit(other.id, oa, 'native-CAS'); const oc = await other.q.freezeForClear(other.id, 'live-one');
    const fresh = await other.reopen(); // an admission-only claim restores quarantined, not as accepted
    expect(slot(fresh, other.id).attempt).toMatchObject({ admission: 'native-CAS' }); expect(slot(fresh, other.id).attempt?.receipt).toBeUndefined();
    expect(fresh.hasWriteBarrier(other.id)).toBe(true); await expect(fresh.beginClear(other.id, oc.clearId)).rejects.toThrow(/unresolved/);
    await fresh.confirm(other.id, oa, 'actual-user-row'); await fresh.admit(other.id, oa, 'native-CAS'); await fresh.accept(other.id, oa, 'late-next'); // any order
    await fresh.beginClear(other.id, oc.clearId);
    await q.accept(id, a, 'next-e-success'); expect(slot(q, id).attempt?.receipt).toBe('next-e-success');
    expect(q.snapshot(id).items).toHaveLength(1); // no transcript id was invented
    await q.accept(id, a, 'next-e-success'); await expect(q.accept(id, a, 'different')).rejects.toThrow(/receipt/); // idempotent, never rewritten
    await q.confirm(id, a, 'uuid'); await expect(q.accept(id, a, 'different')).rejects.toThrow(/receipt/);
    await expect(q.accept(id, a, 'next-e-success')).resolves.toBeUndefined();
  });

  it('keeps a half-staged message blocking resume and Clear until native proves nothing was entered', async () => {
    const { q, id } = await fixture(); await enqueue(q, id, payload()); const a = await attemptOf(q, id);
    await q.uncertain(id, a); expect(q.snapshot(id).quarantines).toEqual([a.attemptId]);
    await expect(q.resume(id, 'live-one')).rejects.toThrow(/quarantine/);
    const c = await q.freezeForClear(id, 'live-one'); await expect(q.beginClear(id, c.clearId)).rejects.toThrow(/unresolved/);
    await q.revokeBeforeAdmission(id, a, { revocationId: 'native-CAS-revoked', composerEmpty: true });
    expect(slot(q, id).status).toBe('waiting'); expect(q.snapshot(id).quarantines).toEqual([]);
    await q.beginClear(id, c.clearId); await q.rebindAfterClear(id, c.clearId, alias, 'next'); expect(q.snapshot(id).paused).toBe(true);
  });

  it('retries a claim only when proven untouched, and rejects a claim for a different message hash', async () => {
    const { q, id } = await fixture(); await enqueue(q, id, payload()); const a = await attemptOf(q, id);
    await q.notSent(id, a); expect(slot(q, id).status).toBe('waiting');
    const b = await attemptOf(q, id, 'second'); await q.uncertain(id, b);
    expect(q.snapshot(id)).toMatchObject({ paused: true });
    await expect(q.notSent(id, b)).rejects.toThrow(/Claim/);
    await expect(q.accept(id, { ...b, wireHash: 'b'.repeat(64) }, 'wrong')).rejects.toThrow(/attempt/);
  });

  it('Stop, Clear and new messages do not wait on a delivery that is in flight', async () => {
    const { q, id } = await fixture(); await enqueue(q, id, payload()); const a = await attemptOf(q, id);
    await enqueue(q, id, payload('next')); await q.stop(id, 'live-one'); expect(q.snapshot(id).paused).toBe(false);
    const clear = await q.freezeForClear(id, 'live-one');
    expect(clear.revoked.map(x => x.attemptId)).toEqual([a.attemptId]);
    expect(q.snapshot(id).items.map(x => x.status)).toEqual(['uncertain', 'waiting']);
  });
});

describe('Clear (starting a new Claude Code conversation) keeps what is waiting', () => {
  it('freezes durably, moves to the new conversation paused, and keeps old attempt evidence only for receipts', async () => {
    const { q, id, store } = await fixture(); await enqueue(q, id, payload()); const b = await enqueue(q, id, payload('next'));
    const a = await attemptOf(q, id); const clear = await q.freezeForClear(id, 'live-one'); const replacement = { ...alias, conversationId: 'after-clear' };
    await expect(q.resume(id, 'live-one')).rejects.toThrow(/frozen/);
    await q.accept(id, a, 'late-receipt'); await q.beginClear(id, clear.clearId);
    await expect(q.beginClear(id, clear.clearId)).rejects.toThrow(/invalid or already/i);
    const other = { ...alias, conversationId: 'second' }; await q.bind(other, 'other');
    await expect(q.rebindAfterClear(id, clear.clearId, other, 'new')).rejects.toThrow(/alias/); // owned by another queue
    await q.rebindAfterClear(id, clear.clearId, replacement, 'live-two');
    expect(q.snapshot(id)).toMatchObject({ queueId: id, alias: replacement, paused: true });
    expect(slot(q, id)).toMatchObject({ status: 'uncertain', attempt: { alias, incarnation: 'live-one' } });
    await q.accept(id, a, 'late-receipt'); await q.confirm(id, a, 'real-row');
    expect(q.snapshot(id).items.map(x => x.queueItemId)).toEqual([b.item.queueItemId]);
    await expect(q.bind(alias, 'live-two')).rejects.toThrow(/historical/); // old evidence never authorizes a live binding
    await expect(q.bind(replacement, 'other-live')).rejects.toThrow(/bound/);
    await q.close(id, 'live-two'); const fresh = new ClaudeQueue({ storage: store }); await fresh.restore(); // ...including after a restart
    await expect(fresh.bind(alias, 'live-three')).rejects.toThrow(/historical/);
    expect(await fresh.bind(replacement, 'live-three')).toBe(id);
  });

  it('keeps a failed Clear frozen after a restart and shows nothing until every recovery write succeeded', async () => {
    const { q, id, store } = await fixture(); await enqueue(q, id, payload()); await q.freezeForClear(id, 'live-one');
    const publish = vi.fn(); const restored = new ClaudeQueue({ storage: store, publish });
    vi.mocked(store.save).mockRejectedValueOnce(Error('recovery IO'));
    await expect(restored.restore()).rejects.toThrow('recovery IO'); expect(publish).not.toHaveBeenCalled();
    expect(() => restored.snapshot(id)).toThrow(/restored/);
    await restored.restore(); await restored.bind(alias, 'new'); await expect(restored.resume(id, 'new')).rejects.toThrow(/frozen/);
  });

  it('compacts old aliases so 40 Clears work, and refuses to start one only when the alias list is truly full', async () => {
    const { q, id } = await fixture();
    for (let n = 0; n < 40; n++) { const c = await q.freezeForClear(id, n ? 'live-' + (n - 1) : 'live-one'); await q.beginClear(id, c.clearId); await q.rebindAfterClear(id, c.clearId, { ...alias, conversationId: 'clear-' + n }, 'live-' + n); }
    expect(q.snapshot(id).aliases).toHaveLength(1);
    const full = await fixture(); let current = alias; let live = 'live-one'; const attempts: QueueAttempt[] = [];
    for (let n = 0; n < 31; n++) {
      await enqueue(full.q, full.id, payload('send-' + n)); await full.q.resume(full.id, live);
      const a = (await full.q.claim(full.id, { boundaryId: 'batch', boundarySeq: 1, incarnation: live, alias: current, wireHash: 'a'.repeat(64) }))!.attempt;
      attempts.push(a); await full.q.accept(full.id, a, 'receipt-' + n);
      const c = await full.q.freezeForClear(full.id, live); await full.q.beginClear(full.id, c.clearId);
      current = { ...alias, conversationId: 'conversation-' + n }; live = 'live-' + n; await full.q.rebindAfterClear(full.id, c.clearId, current, live);
    }
    const c = await full.q.freezeForClear(full.id, live);
    await expect(full.q.beginClear(full.id, c.clearId)).rejects.toThrow(/alias capacity/);
    expect(full.q.snapshot(full.id).clear?.phase).toBe('frozen'); // the outside command was NOT authorized
    await full.q.confirm(full.id, attempts[0], 'old-row'); await full.q.beginClear(full.id, c.clearId);
    await full.q.rebindAfterClear(full.id, c.clearId, { ...alias, conversationId: 'last' }, 'last-live');
    expect(full.q.snapshot(full.id).aliases.length).toBeLessThanOrEqual(32);
    await enqueue(full.q, full.id, payload('new-waiting')); await full.q.resume(full.id, 'last-live');
    expect((await full.q.claim(full.id, { boundaryId: 'next', boundarySeq: 1, incarnation: 'last-live', alias: { ...alias, conversationId: 'last' }, wireHash: 'a'.repeat(64) }))?.item.sendId).toBe('new-waiting');
  }, 120_000);

  it('keeps room for the Clear result so later messages cannot crowd it out', async () => {
    const { q, id } = await fixture();
    for (let n = 0; n < 7; n++) await enqueue(q, id, { sendId: 'large-' + n, originalText: 'x'.repeat(262144), attachments: [], displayContent: '' });
    const c = await q.freezeForClear(id, 'live-one'); await q.beginClear(id, c.clearId);
    await expect(enqueue(q, id, { sendId: 'crowd-out-result', originalText: 'x'.repeat(253000), attachments: [], displayContent: '' })).rejects.toThrow(/reservation/);
    await q.rebindAfterClear(id, c.clearId, { ...alias, conversationId: 'b'.repeat(256) }, 'i'.repeat(256));
    expect(q.snapshot(id).items).toHaveLength(7);
  });
});

describe('the private journal files on disk', () => {
  const roots: string[] = [];
  afterEach(async () => { vi.restoreAllMocks(); for (const p of roots.splice(0)) await rm(p, { recursive: true, force: true, maxRetries: 5 }); });
  async function disk() {
    const root = await mkdtemp(join(tmpdir(), 'claude-queue-store-')); roots.push(root);
    const storage = new ClaudeQueueStore(root); const q = new ClaudeQueue({ storage }); await q.restore(); const id = await q.bind(alias, 'live');
    return { root, storage, q, id, file: join(root, 'claude-queues', id + '.json') };
  }
  const plain = (sendId: string) => ({ sendId, originalText: sendId, attachments: [], displayContent: sendId });

  it('saves exact words, files and aliases, restores paused, and rebuilds both Clear aliases without a separate index', async () => {
    const { storage, q, id } = await disk();
    const input = { sendId: 'stable', originalText: 'é\n@file  ', attachments: ['C:\\space folder\\image.png'], displayContent: 'display\nexact' };
    await enqueue(q, id, input);
    const published: QueueJournal[] = []; const fresh = new ClaudeQueue({ storage, publish: s => published.push(s) }); await fresh.restore();
    expect(slot(fresh, id)).toMatchObject(input); expect(published.every(s => s.paused && s.live === null)).toBe(true);
    expect(await fresh.bind(alias, 'new')).toBe(id);
    const clear = await fresh.freezeForClear(id, 'new'); const next = { ...alias, conversationId: 'replacement' };
    await fresh.beginClear(id, clear.clearId); await fresh.rebindAfterClear(id, clear.clearId, next, 'next-live');
    const again = new ClaudeQueue({ storage }); await again.restore();
    expect(await again.bind(next, 'restored')).toBe(id);
    expect(again.snapshot(id)).toMatchObject({ alias: next, aliases: [next], paused: true });
    expect(await again.bind(alias, 'independent-old-conversation')).not.toBe(id); // the unneeded old alias was compacted away
  });

  it('never loads bad bytes, copied journals, oversize, unknown versions or odd structure, and keeps their bytes', async () => {
    const { root, storage, q, id, file } = await disk(); await enqueue(q, id, plain('one'));
    const original = await readFile(file);
    await writeFile(file, Buffer.from([0xc3, 0x28])); expect(await storage.load()).toEqual([]); // not valid text
    await writeFile(file, original); await writeFile(join(root, 'claude-queues', '11111111-1111-4111-8111-111111111111.json'), original);
    expect((await storage.load()).map(r => r.queueId)).toEqual([id]); // the copy is set aside, never loaded
    for (const body of ['{bad', JSON.stringify({ version: 900 }), ' '.repeat(ClaudeQueueStore.MAX_BYTES + 1)]) {
      await writeFile(file, body); expect(await storage.load()).toEqual([]); expect(await readFile(file + '.unreadable', 'utf8')).toBe(body);
    }
    await writeFile(file, original); const record = (await storage.load())[0];
    await expect(storage.save({ ...record, queueId: '../escape' }, record.revision)).rejects.toThrow();
    for (const changed of [{ ...record, unexpected: true }, { ...record, items: [...record.items, ...record.items] }, { ...record, items: [{ ...record.items[0], status: 'go' }] }]) {
      await writeFile(file, JSON.stringify(changed)); expect(await storage.load()).toEqual([]);
    }
  });

  it('sets one unreadable file aside, keeps its bytes and still loads the others', async () => {
    const { root, storage, id } = await disk(); const bad = join(root, 'claude-queues', randomUUID() + '.json');
    await writeFile(bad, '{bad');
    expect((await storage.load()).map(r => r.queueId)).toEqual([id]);
    expect(await readFile(bad + '.unreadable', 'utf8')).toBe('{bad');
  });

  it('sets aside the older of two files claiming one conversation, so the queues still start', async () => {
    const { root, storage, q, id } = await disk(); const dir = join(root, 'claude-queues');
    await enqueue(q, id, plain('kept')); // an empty queue is retired on restore
    const other = randomUUID(); const copy = join(dir, other + '.json');
    await writeFile(copy, (await readFile(join(dir, id + '.json'), 'utf8')).replaceAll(id, other));
    await fs.utimes(copy, new Date(0), new Date(0));
    await new ClaudeQueue({ storage }).restore();
    expect((await storage.load()).map(r => r.queueId)).toEqual([id]);
    expect(await readFile(copy + '.unreadable', 'utf8')).toContain(other);
  });

  it('keeps the file with waiting messages over a newer empty one', async () => {
    const { root, storage, q, id } = await disk(); const dir = join(root, 'claude-queues');
    const other = randomUUID();
    await writeFile(join(dir, other + '.json'), (await readFile(join(dir, id + '.json'), 'utf8')).replaceAll(id, other));
    await enqueue(q, id, plain('waiting'));
    await fs.utimes(join(dir, id + '.json'), new Date(0), new Date(0));
    expect((await storage.load()).map(r => r.queueId)).toEqual([id]);
  });

  it.skipIf(process.platform === 'win32')('sets a symlinked queue file aside and loads the others', async () => {
    const { root, storage, id } = await disk(); const dir = join(root, 'claude-queues');
    await fs.symlink(join(dir, id + '.json'), join(dir, randomUUID() + '.json'));
    expect((await storage.load()).map(r => r.queueId)).toEqual([id]);
  });

  it('never turns a read error or blocked folder into an empty runnable queue', async () => {
    const { root } = await disk(); const blocked = join(root, 'file-not-directory'); await writeFile(blocked, 'x');
    await expect(new ClaudeQueue({ storage: new ClaudeQueueStore(blocked) }).restore()).rejects.toThrow();
    const bad = await mkdtemp(join(tmpdir(), 'queue-invalid-')); roots.push(bad); await mkdir(join(bad, 'claude-queues')); await writeFile(join(bad, 'claude-queues', 'bad.json'), '{}');
    await new ClaudeQueue({ storage: new ClaudeQueueStore(bad) }).restore();
    expect(await readFile(join(bad, 'claude-queues', 'bad.json.unreadable'), 'utf8')).toBe('{}');
  });

  it('retires a finished queue only at its exact revision, never one with recoverable data, and cannot bring it back', async () => {
    const { storage, q, id, file } = await disk(); const old = (await storage.load())[0];
    await expect(storage.retire(id, old.revision)).rejects.toThrow(/recoverable/); // still live
    await expect(storage.save({ ...old, revision: old.revision + 1 }, old.revision - 1)).rejects.toThrow(/revision/);
    const original = fs.unlink.bind(fs); // the file removal fails once, after the retirement marker was written
    vi.spyOn(fs, 'unlink').mockImplementationOnce(async p => { if (p === file) throw Object.assign(Error('busy unlink'), { code: 'EBUSY' }); return original(p); });
    await expect(q.close(id, 'live')).rejects.toThrow('busy unlink');
    const closed = q.snapshot(id); expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({ retired: true, queueId: id, revision: closed.revision + 1 });
    await expect(storage.retire(id, closed.revision - 1)).rejects.toThrow(/revision/);
    await q.retireClosed(id); expect(() => q.snapshot(id)).toThrow(/Unknown/); expect(await storage.load()).toEqual([]);
    await expect(storage.save({ ...old, revision: old.revision + 1 }, old.revision)).rejects.toThrow(/revision/); // no resurrection
    await writeFile(file, JSON.stringify({ version: 2, retired: true, queueId: id, revision: old.revision + 1 })); // a crash left the marker
    expect(await storage.load()).toEqual([]); expect(await storage.load()).toEqual([]);
    const next = await q.bind(alias, 'new-live'); expect(next).not.toBe(id);
    await enqueue(q, next, plain('s')); await q.close(next, 'new-live'); const record = (await storage.load())[0];
    await expect(storage.retire(next, record.revision - 1)).rejects.toThrow(/revision/);
    await expect(storage.retire(next, record.revision)).rejects.toThrow(/recoverable/);
  });

  it('never retires a stored edit or unclear delivery, and a rotated epoch fences old requests after a restart', async () => {
    const { storage, q, id } = await disk();
    const row = await enqueue(q, id, plain('edit')); const e = editor('checkout', { sessionId: 'screen', draftRevision: 7 });
    await q.checkout(id, row.item.queueItemId, e); await q.close(id, 'live');
    const r = (await storage.load())[0]; await expect(storage.retire(id, r.revision)).rejects.toThrow(/recoverable/);
    const fresh = new ClaudeQueue({ storage, ready: () => true }); await fresh.restore(); await fresh.bind(alias, 'new-live');
    expect(slot(fresh, id).checkout).toEqual(e); await fresh.cancelCheckout(id, e); await fresh.resume(id, 'new-live');
    const a = (await fresh.claim(id, { boundaryId: 'batch', boundarySeq: 1, incarnation: 'new-live', alias, wireHash: 'a'.repeat(64) }))!;
    await fresh.close(id, 'new-live'); const uncertain = (await storage.load())[0];
    await expect(storage.retire(id, uncertain.revision)).rejects.toThrow(/recoverable/);
    expect(uncertain.items[0]).toMatchObject({ status: 'uncertain', attempt: { attemptId: a.attempt.attemptId } });
    const two = await disk(); const epoch = two.q.snapshot(two.id).sendEpoch; const old = { sendEpoch: epoch, ...plain('stable') };
    const item = await two.q.enqueue(two.id, old); await two.q.remove(two.id, item.item.queueItemId);
    expect(await two.q.rotateSendEpoch(two.id, epoch)).not.toBe(epoch);
    const restarted = new ClaudeQueue({ storage: two.storage }); await restarted.restore();
    expect(await restarted.bind(alias, 'restored')).not.toBe(two.id); // history-free closed queue retired; a new id fences the old request
    await expect(restarted.enqueue(two.id, old)).rejects.toThrow(/Unknown/);
  });
});

describe('a message held for a move is not a stopped one', () => {
  it('only Stop marks a message for its words to go back to the box; a hold for a move leaves it in the list', async () => {
    const { q, id } = await fixture();
    await enqueue(q, id, payload('one')); await enqueue(q, id, payload('two'));
    const [one, two] = q.snapshot(id).items.map((i) => i.queueItemId);
    await q.stop(id, 'live-one', [one]);
    await q.holdAll(id);
    expect(q.snapshot(id).items.map((i) => [i.queueItemId, !!i.held, !!i.stopped])).toEqual([[one, true, true], [two, true, false]]);
  });
  it('Stop while a move is being decided, then the move is called off: the stopped one stays held', async () => {
    const { q, id } = await fixture();
    await enqueue(q, id, payload('one')); await enqueue(q, id, payload('two'));
    const ids = q.pause(id);
    await q.stop(id, 'live-one', [ids[0]]);
    q.stopPausing(id); await q.unpause(ids);
    expect(q.snapshot(id).items.map((i) => !!i.held)).toEqual([true, false]);
  });
});
