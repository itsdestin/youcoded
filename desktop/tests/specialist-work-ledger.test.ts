// The durable record of every job handed to a helper: who still owes the parent a report, which
// process holds it, and what a crash or a late teardown must never lose. Real files in a temp
// folder through the real ledger — no storage mocks except to inject a write that fails.
import { deadPid } from './helpers/dead-pid';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as fs from 'fs'; import * as os from 'os'; import * as path from 'path';
import { NativeHome } from '../src/main/native-home';
import {
  DelegationLedger, OWNER, isOwnerAlive, toRunView, RAW_REPORT_CAP_CHARS, MISSED_STEERS_MAX_ENTRIES, type DelegationRecord,
} from '../src/main/harness/specialists/delegation-ledger';
import { SPECIALIST_NOTE_MAX_CHARS } from '../src/main/harness/specialists/limits';
import type { SpecialistNote } from '../src/shared/types';

const DEAD = { pid: deadPid(), instanceId: 'long-gone' };
const CWD = '/some/project';
let home: NativeHome; let ledger: DelegationLedger;

beforeEach(() => { home = new NativeHome(fs.mkdtempSync(path.join(os.tmpdir(), 'delegation-ledger-'))); ledger = new DelegationLedger(home); });

// WHY background:true: only background reports are ever leased for re-delivery; a foreground
// outcome already came back inline as the Task tool's own result.
const rec = (o: Partial<DelegationRecord> & { childId: string }): DelegationRecord => ({
  parentToolCallId: 'tc-1', agentType: 'explorer', title: 'Fig the Explorer', workDir: CWD, description: 'd',
  background: true, status: 'running', startedAt: Date.now(), delivered: false, owner: OWNER, missedSteers: [], ...o,
});
const add = (o: Parameters<typeof rec>[0]) => ledger.recordStart(CWD, 'p1', rec(o));
const get = (id = 'c1', l = ledger) => l.listFor(CWD, 'p1').find((r) => r.childId === id)!;
const claim = () => ledger.claimUndelivered(CWD, 'p1');
/** Make the next storage write commit and THEN throw (the lock release failing after the data landed). */
function commitThenThrow(msg: string, after?: () => Promise<unknown>) {
  const mutate = home.mutateJson.bind(home);
  return vi.spyOn(home, 'mutateJson').mockImplementationOnce(async (...a) => { await mutate(...a); await after?.(); throw new Error(msg); });
}

describe('handing a finished report back to the parent chat', () => {
  it('leases the oldest finished background report, skips running and foreground ones, and never delivers twice', async () => {
    expect(ledger.listFor(CWD, 'never-delegated')).toEqual([]);
    await add({ childId: 'running', startedAt: 50 });
    await add({ childId: 'fg-failed', background: false, status: 'failed', startedAt: 60, failureText: 'boom' });
    await add({ childId: 'old', status: 'completed', startedAt: 100 });
    await add({ childId: 'new', status: 'completed', startedAt: 200 });

    expect((await claim())?.childId).toBe('old');
    expect(get('old')).toMatchObject({ delivered: false, claimedBy: OWNER }); // leased, not yet delivered
    expect(typeof get('old').claimedAt).toBe('number');

    await ledger.releaseClaim(CWD, 'p1', 'old'); // a failed injection hands the lease back
    expect(get('old').claimedBy).toBeUndefined();
    expect(get('old').delivered).toBe(false);
    expect((await claim())?.childId).toBe('old');

    await ledger.confirmDelivered(CWD, 'p1', 'old');
    expect(get('old').delivered).toBe(true);
    expect((await claim())?.childId).toBe('new');
    await ledger.confirmDelivered(CWD, 'p1', 'new');
    expect(await claim()).toBeNull(); // only the running and foreground rows remain
  });

  // Who may re-claim a report whose lease is already stamped: a crash must re-deliver, a report
  // that really reached the chat must never repeat.
  it.each<[string, Partial<DelegationRecord>, boolean]>([
    ['leased by a dead process', { claimedBy: DEAD }, true],
    ['leased by this very process (its earlier attempt never finished)', { claimedBy: OWNER }, true],
    ['leased by another live instance', { claimedBy: { pid: process.pid, instanceId: 'some-other-instance' } }, false],
    ['already injected, leased by this process', { claimedBy: OWNER, injectionAttempted: true }, false],
    ['already injected, leased by a dead process', { claimedBy: DEAD, injectionAttempted: true }, false],
    ['already injected, lease released', { injectionAttempted: true }, false],
  ])('%s', async (_name, over, claimable) => {
    await add({ childId: 'c1', status: 'completed', claimedAt: 1, ...over });
    const got = await claim();
    expect(got?.childId).toBe(claimable ? 'c1' : undefined);
    if (got) expect(got.claimedBy).toEqual(OWNER); // re-stamped to us, never the dead owner
  });

  it('knows its own process is alive and a made-up one is not', () => {
    expect(isOwnerAlive(OWNER)).toBe(true);
    expect(isOwnerAlive(DEAD)).toBe(false);
  });

  it('takes an injection back only when it never began, never for another owner or a delivered report', async () => {
    await add({ childId: 'c1', status: 'completed', claimedBy: OWNER, claimedAt: 1, injectionAttempted: true });
    await add({ childId: 'foreign', status: 'completed', claimedBy: { ...OWNER, instanceId: 'other' }, injectionAttempted: true });
    await add({ childId: 'done', status: 'completed', claimedBy: OWNER, injectionAttempted: true, delivered: true });
    expect(await ledger.cancelUnstartedInjection(CWD, 'p1', 'foreign')).toBe(false);
    expect(await ledger.cancelUnstartedInjection(CWD, 'p1', 'done')).toBe(false);
    expect(get('foreign').injectionAttempted && get('done').injectionAttempted).toBe(true);
    expect(await ledger.cancelUnstartedInjection(CWD, 'p1', 'c1')).toBe(true);
    expect(get('c1')).toMatchObject({ delivered: false });
    expect(get('c1').injectionAttempted).toBeUndefined();
    expect((await claim())?.childId).toBe('c1');
  });

  it('keeps a failed rollback for the next claim, and a genuine attempt stays unclaimable', async () => {
    await add({ childId: 'c1', status: 'completed' });
    const claimed = (await claim())!;
    await ledger.markInjectionAttempted(CWD, 'p1', 'c1');
    const write = vi.spyOn(home, 'mutateJson').mockRejectedValueOnce(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
    await expect(ledger.cancelUnstartedInjection(CWD, 'p1', 'c1', claimed.deliveryClaimId)).rejects.toThrow('disk full');
    write.mockRestore();
    expect(get().injectionAttempted).toBe(true);
    expect((await claim())?.childId).toBe('c1'); // rollback intent survived the failed write
    await ledger.markInjectionAttempted(CWD, 'p1', 'c1');
    expect(await claim()).toBeNull();
  });

  it('never lets an old rollback undo a newer claim, even after a write that committed then threw', async () => {
    await add({ childId: 'c1', status: 'completed' });
    const old = (await claim())!;
    await ledger.markInjectionAttempted(CWD, 'p1', 'c1');
    commitThenThrow('after commit');
    await expect(ledger.cancelUnstartedInjection(CWD, 'p1', 'c1', old.deliveryClaimId)).rejects.toThrow('after commit');
    const other = new DelegationLedger(home); // same process, advances the claim while old cleanup is pending
    const fresh = (await other.claimUndelivered(CWD, 'p1'))!;
    expect(fresh.deliveryClaimId).not.toBe(old.deliveryClaimId);
    await other.markInjectionAttempted(CWD, 'p1', 'c1');
    expect(await claim()).toBeNull();
    expect(get()).toMatchObject({ injectionAttempted: true, deliveryClaimId: fresh.deliveryClaimId });
  });

  it('a delivery for a replaced run leaves the replacement run and its lease alone', async () => {
    await add({ childId: 'c1', runNumber: 2, claimedBy: OWNER, claimedAt: 42, deliveryClaimId: 'claim-b' });
    const before = ledger.listFor(CWD, 'p1');
    await ledger.confirmDelivered(CWD, 'p1', 'c1', 1);
    await ledger.markInjectionAttempted(CWD, 'p1', 'c1', 1);
    await ledger.releaseClaim(CWD, 'p1', 'c1', 'claim-a');
    await ledger.updateForRun(CWD, 'p1', 'c1', 1, { reportPath: 'old-report', injectionAttempted: false });
    expect(ledger.listFor(CWD, 'p1')).toEqual(before);
    await ledger.confirmDelivered(CWD, 'p1', 'c1', 2);
    expect(get().delivered).toBe(true);

    // The run number is checked INSIDE the write: a resume landing mid-confirmation wins.
    await add({ childId: 'c2' });
    let entered!: () => void, release!: () => void;
    const blocked = new Promise<void>((r) => { entered = r; }); const proceed = new Promise<void>((r) => { release = r; });
    const mutate = home.mutateJson.bind(home);
    const spy = vi.spyOn(home, 'mutateJson').mockImplementationOnce(async (...a) => { entered(); await proceed; return mutate(...a); });
    const stale = ledger.confirmDelivered(CWD, 'p1', 'c2', 1);
    await blocked;
    await ledger.update(CWD, 'p1', 'c2', { runNumber: 2, delivered: false });
    release(); await stale; spy.mockRestore();
    expect(get('c2')).toMatchObject({ runNumber: 2, delivered: false });
  });
});

describe('after a crash or a late teardown', () => {
  it('turns a dead owner\'s running job into interrupted without clearing an attempted injection', async () => {
    const old = rec({ childId: 'c1', owner: DEAD, claimedBy: DEAD, deliveryClaimId: 'old-claim', injectionAttempted: true });
    await ledger.recordStart(CWD, 'p1', old);
    await ledger.reconcileOwner(CWD, 'p1', old);
    expect(get()).toMatchObject({ status: 'interrupted', injectionAttempted: true });
    expect(get().claimedBy).toBeUndefined();
    expect(await claim()).toBeNull();
  });

  it('rechecks the owner inside the lock, so a newer claim and run survive a stale reconcile', async () => {
    const old = rec({ childId: 'c1', owner: DEAD, claimedBy: DEAD, deliveryClaimId: 'old-claim' });
    await ledger.recordStart(CWD, 'p1', old);
    await ledger.update(CWD, 'p1', 'c1', { owner: OWNER, startedAt: old.startedAt + 1, claimedBy: OWNER, deliveryClaimId: 'fresh', injectionAttempted: true });
    await ledger.reconcileOwner(CWD, 'p1', old);
    expect(get()).toMatchObject({ status: 'running', owner: OWNER, claimedBy: OWNER, deliveryClaimId: 'fresh', injectionAttempted: true });
  });

  it('lets teardown win over a failure in either order, but never over a finished report', async () => {
    await add({ childId: 'a' }); await add({ childId: 'b' });
    await ledger.update(CWD, 'p1', 'a', { status: 'interrupted', endedAt: 1 }); // teardown first
    await ledger.updateIfRunning(CWD, 'p1', 'a', { status: 'failed', endedAt: 2, failureText: 'aborted' });
    expect(get('a').status).toBe('interrupted');
    expect(get('a').failureText).toBeUndefined(); // the no-op write touched nothing
    await ledger.updateIfRunning(CWD, 'p1', 'b', { status: 'failed', endedAt: 1, failureText: 'aborted' }); // failure first
    await ledger.update(CWD, 'p1', 'b', { status: 'interrupted', endedAt: 2 });
    expect(get('b').status).toBe('interrupted');

    await add({ childId: 'run' }); await add({ childId: 'failed', status: 'failed' });
    await add({ childId: 'done', status: 'completed', endedAt: 200, rawReport: 'the real report' });
    for (const id of ['run', 'failed', 'done']) await ledger.updateUnlessCompleted(CWD, 'p1', id, { status: 'interrupted', endedAt: 9999 });
    expect(get('run').status).toBe('interrupted');
    expect(get('failed').status).toBe('interrupted');
    expect(get('done')).toMatchObject({ status: 'completed', endedAt: 200, rawReport: 'the real report' });
    expect((await claim())?.childId).toBe('done'); // the report is not stranded behind a status nothing claims
  });

  it('patches only the named record and caps a huge report', async () => {
    await add({ childId: 'c1' }); await add({ childId: 'c2' });
    await ledger.update(CWD, 'p1', 'c1', { status: 'completed', endedAt: 999, rawReport: 'x'.repeat(RAW_REPORT_CAP_CHARS + 5000) });
    expect(get()).toMatchObject({ status: 'completed', endedAt: 999 });
    expect(get().rawReport).toHaveLength(RAW_REPORT_CAP_CHARS);
    expect(get('c2').status).toBe('running');
  });
});

describe('steering notes left for a helper that was not running', () => {
  it.each(['before', 'after'] as const)('replays a rejected take once even when the rollback fails %s committing', async (failure) => {
    await add({ childId: 'c1', status: 'completed', missedSteers: ['saved'] });
    const mutate = home.mutateJson.bind(home);
    const storage = vi.spyOn(home, 'mutateJson')
      .mockImplementationOnce(async (...a) => { await mutate(...a); throw new Error('take rejected after commit'); })
      .mockImplementationOnce(async (...a) => { if (failure === 'after') await mutate(...a); throw new Error('rollback rejected'); });
    await expect(ledger.takeMissedSteers(CWD, 'p1', 'c1', { status: 'running', owner: OWNER })).rejects.toThrow('take rejected');
    storage.mockRestore();
    await ledger.appendMissedSteers(CWD, 'p1', 'c1', ['newer']);
    expect(get().missedSteers).toEqual(['saved', 'newer']);
    expect(await ledger.takeMissedSteers(CWD, 'p1', 'c1')).toEqual(['saved', 'newer']);
    await ledger.appendMissedSteers(CWD, 'p1', 'c1', ['latest']);
    expect(get().missedSteers).toEqual(['latest']);
  });

  it('keeps the newest bound across repeated rejected takes and never restores an old packet over a newer take', async () => {
    const full = (p: string) => Array.from({ length: MISSED_STEERS_MAX_ENTRIES }, (_, i) => `${p}-${i}`);
    await add({ childId: 'c1', missedSteers: full('original') });
    for (let cycle = 0; cycle < 3; cycle++) {
      const newer = full(`cycle-${cycle}`);
      const s = commitThenThrow('take committed then rejected', () => ledger.appendMissedSteers(CWD, 'p1', 'c1', newer));
      await expect(ledger.takeMissedSteers(CWD, 'p1', 'c1')).rejects.toThrow('take committed');
      s.mockRestore();
      expect(get().missedSteers).toEqual(newer);
    }
    await add({ childId: 'c2', missedSteers: ['saved'] });
    const other = new DelegationLedger(home);
    let newerToken: string | undefined;
    commitThenThrow('old take rejected', async () => {
      await other.appendMissedSteers(CWD, 'p1', 'c2', ['newer']);
      expect(await other.takeMissedSteers(CWD, 'p1', 'c2')).toEqual(['newer']);
      newerToken = get('c2', other).missedSteerTakeId;
    });
    await expect(ledger.takeMissedSteers(CWD, 'p1', 'c2')).rejects.toThrow('old take rejected');
    expect(get('c2')).toMatchObject({ missedSteers: [], missedSteerTakeId: newerToken });
  });

  it('clamps every steer and the count on every write path, and shortens an oversized record on disk', async () => {
    const long = 'x'.repeat(SPECIALIST_NOTE_MAX_CHARS + 500);
    await add({ childId: 'c1' });
    await ledger.appendMissedSteers(CWD, 'p1', 'c1', [long]);
    await ledger.update(CWD, 'p1', 'c1', {}, [long]);
    await ledger.updateIfRunning(CWD, 'p1', 'c1', {}, [long]);
    expect(get().missedSteers).toHaveLength(3);
    for (const s of get().missedSteers) expect(s).toHaveLength(SPECIALIST_NOTE_MAX_CHARS);

    await add({ childId: 'c2' });
    for (let i = 0; i < MISSED_STEERS_MAX_ENTRIES + 5; i++) await ledger.appendMissedSteers(CWD, 'p1', 'c2', [`steer-${i}`]);
    expect(get('c2').missedSteers).toHaveLength(MISSED_STEERS_MAX_ENTRIES);
    expect(get('c2').missedSteers[0]).toBe('steer-5'); // oldest dropped

    await add({ childId: 'c3', missedSteers: Array.from({ length: 60 }, (_, i) => `old-${i}`) });
    expect(get('c3').missedSteers).toHaveLength(60); // already-oversized still readable
    await ledger.appendMissedSteers(CWD, 'p1', 'c3', ['new']);
    expect(get('c3').missedSteers).toHaveLength(MISSED_STEERS_MAX_ENTRIES);
    expect(get('c3').missedSteers.at(-1)).toBe('new');
  });

  it('keeps notes in order and lands a parked steer with its note in one write', async () => {
    await add({ childId: 'c1' }); // an older record with no notes field
    const [n1, n2]: SpecialistNote[] = [{ text: 'first', from: 'user', at: 1 }, { text: 'second', from: 'assistant', at: 2 }];
    await ledger.appendNote(CWD, 'p1', 'c1', n1); await ledger.appendNote(CWD, 'p1', 'c1', n2);
    expect(get().notes).toEqual([n1, n2]);

    const onChange = vi.fn();
    const l = new DelegationLedger(home, onChange);
    const note: SpecialistNote = { text: 'parked steer', from: 'user', at: 5 };
    await l.appendMissedSteers(CWD, 'p1', 'c1', ['parked steer'], note);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(get('c1', l).missedSteers).toEqual(['parked steer']);
    expect(get('c1', l).notes).toEqual([n1, n2, note]);
  });
});

describe('telling the screen about changes', () => {
  const touched = (onChange: ReturnType<typeof vi.fn>, id: string) => {
    expect(onChange).toHaveBeenCalledTimes(1);
    const [cwd, parent, changed] = onChange.mock.calls[0];
    expect([cwd, parent, changed.map((r: DelegationRecord) => r.childId)]).toEqual([CWD, 'p1', [id]]);
  };

  it.each<[string, (l: DelegationLedger) => Promise<unknown>]>([
    ['update', (l) => l.update(CWD, 'p1', 'c1', { status: 'completed', endedAt: 1 })],
    ['updateIfRunning', (l) => l.updateIfRunning(CWD, 'p1', 'c1', { status: 'failed', endedAt: 1 })],
    ['updateUnlessCompleted', (l) => l.updateUnlessCompleted(CWD, 'p1', 'c1', { status: 'interrupted', endedAt: 1 })],
    ['appendMissedSteers', (l) => l.appendMissedSteers(CWD, 'p1', 'c1', ['steer'])],
    ['takeMissedSteers', (l) => l.takeMissedSteers(CWD, 'p1', 'c1')],
    ['markInjectionAttempted', (l) => l.markInjectionAttempted(CWD, 'p1', 'c1')],
    ['confirmDelivered', (l) => l.confirmDelivered(CWD, 'p1', 'c1')],
    ['releaseClaim', (l) => l.releaseClaim(CWD, 'p1', 'c1')],
    ['appendNote', (l) => l.appendNote(CWD, 'p1', 'c1', { text: 'hi', from: 'user', at: 1 })],
  ])('%s reports only the record it touched', async (_n, run) => {
    await add({ childId: 'c1' }); await add({ childId: 'c2' }); // seeded without a listener
    const onChange = vi.fn();
    await run(new DelegationLedger(home, onChange));
    touched(onChange, 'c1');
  });

  it('reports a new record and the oldest claimed one, but never a read or a no-op', async () => {
    const onChange = vi.fn();
    const l = new DelegationLedger(home, onChange);
    await l.recordStart(CWD, 'p1', rec({ childId: 'c1', status: 'completed', startedAt: 100 }));
    touched(onChange, 'c1');
    await l.recordStart(CWD, 'p1', rec({ childId: 'c2', status: 'completed', startedAt: 200 }));
    onChange.mockClear();
    await l.claimUndelivered(CWD, 'p1');
    touched(onChange, 'c1');
    onChange.mockClear();
    l.listFor(CWD, 'p1');
    await l.update(CWD, 'p1', 'no-such-child', { status: 'completed' });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('still saves when the listener throws', async () => {
    const onChange = vi.fn(() => { throw new Error('disconnected screen'); });
    await expect(new DelegationLedger(home, onChange).recordStart(CWD, 'p1', rec({ childId: 'c1' }))).resolves.toBeUndefined();
    expect(get().childId).toBe('c1');
    expect(onChange).toHaveBeenCalledOnce();
  });

  it('shows the screen the run without delivery bookkeeping, stamped in increasing order', () => {
    const note: SpecialistNote = { text: 'steer', from: 'user', at: 1 };
    const r = rec({
      childId: 'c1', description: 'does a thing', status: 'failed', endedAt: 200, steps: 7, stale: true, rawReport: 'raw',
      reportPath: '/spill.txt', failureText: 'boom', delivered: true, injectionAttempted: true, claimedBy: OWNER, claimedAt: 123,
      missedSteers: ['s1'], notes: [note], model: { label: 'Sonnet 5', via: 'named', fallback: false },
    });
    const view = toRunView(r);
    const { seq, ...shown } = view;
    expect(shown).toMatchObject({
      childId: 'c1', parentToolCallId: 'tc-1', agentType: 'explorer', title: 'Fig the Explorer', reportPending: undefined, resumedAt: undefined, description: 'does a thing', background: true, status: 'failed',
      startedAt: r.startedAt, endedAt: 200, steps: 7, stale: true, notes: [note], model: r.model, runNumber: 1, activeToolCallId: 'tc-1', reportStale: false,
    });
    expect(seq).toBeGreaterThan(0);
    expect(toRunView(r).seq!).toBeGreaterThan(seq!); // lets the screen tell a straggler from an update
    for (const k of ['delivered', 'injectionAttempted', 'claimedBy', 'claimedAt', 'owner', 'missedSteers', 'rawReport', 'reportPath']) {
      expect(view).not.toHaveProperty(k);
    }
  });
});
