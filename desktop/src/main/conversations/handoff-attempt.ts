import { randomUUID } from 'node:crypto';
import { parseHandoffReceipt, type TransferContext } from './handoff-receipt';
import type { FreshnessCheck } from './handoff-transcript';
import { createResumeAdmission } from './resume-admission';

export type AttemptStatus<T> =
  | { status: 'waiting' | 'incomplete' | 'cancelled' | 'failed'; id: string; cause?: string }
  | { status: 'admitted'; id: string; source: 'confirmed' | 'saved-copy'; session: T };
type Admission<T> = ReturnType<typeof createResumeAdmission<T>>;
type Owner = string; // 'window:<webContents.id>' or 'remote:<connection-id>', never a device label
interface Attempt<T, O> {
  id: string; owner: Owner; context: TransferContext; options?: Readonly<O>;
  reservation: NonNullable<ReturnType<Admission<T>['reserve']>>;
  pin: { active: () => boolean; release: () => void };
  state: AttemptStatus<T>; generation: number; sent: boolean;
  holder?: { deviceId: string; device: string };
  task?: Promise<AttemptStatus<T>>;
}
class Incomplete extends Error {}
class Cancelled extends Error {}

/** The one main-process owner of handoff attempts; transports connect to this instance. */
export function createHandoffAttempts<T extends { id: string }, O>(deps: {
  deviceId: string;
  validate?: (context: TransferContext, options: O) => boolean;
  query(id: string): Promise<{ held: boolean; deviceId?: string; device?: string; self?: boolean; source?: 'hub' | 'file' | 'none' }>;
  takeover(id: string, nonce: string): Promise<unknown | null>;
  forceIfHolder?: (id: string, expectedHolderId: string) => Promise<{
    ok: boolean; op: string; sessionId: string; holder: { deviceId: string } | null
  } | null>;
  releaseForced?: (id: string) => Promise<void>;
  sync(): Promise<unknown>;
  confirm(context: TransferContext, pinActive: () => boolean, mayCommit: () => boolean): Promise<FreshnessCheck>;
  pin(id: string): { active: () => boolean; release: () => void } | null;
  project(context: TransferContext): Promise<string | null>;
  savedProject?: (context: TransferContext) => Promise<string | null>;
  start(owner: Owner, context: TransferContext, cwd: string, check: () => void, opts: Readonly<O>): Promise<T>;
  dispose(session: T): Promise<void>;
  admission: Admission<T>;
  delay(ms: number): Promise<void>;
  pollCount?: number;
}) {
  const attempts = new Map<string, Attempt<T, O>>();
  const byConversation = new Map<string, string>();
  const startedPins = new Map<string, { sessionId: string; release: () => void }>();
  // WHY: the force confirmation must name the original holder, not a later lease occupant.
  const snapshot = (a: Attempt<T, O>) => ({ ...a.state,
    ...(a.state.status === 'incomplete' && a.holder ? { holder: { ...a.holder } } : {}) });
  function owned(owner: Owner, id: string): Attempt<T, O> {
    const a = attempts.get(id);
    if (!a || a.owner !== owner) throw new Error('Unknown handoff attempt owner or id.');
    return a;
  }
  const active = (a: Attempt<T, O>, gen: number) => a.generation === gen && a.state.status !== 'cancelled';
  function assertActive(a: Attempt<T, O>, gen: number): void { if (!active(a, gen)) throw new Cancelled(); }
  function finish(a: Attempt<T, O>, status: AttemptStatus<T>): AttemptStatus<T> {
    if (a.state.status === 'cancelled') return snapshot(a);
    a.state = status;
    if (status.status === 'admitted' || status.status === 'failed') {
      a.reservation.release(); byConversation.delete(a.context.sessionId);
      if (status.status === 'failed' && !deps.admission.isUnsafe(a.context.sessionId)) a.pin.release();
    }
    return snapshot(a);
  }
  async function admit(a: Attempt<T, O>, gen: number, source: 'confirmed' | 'saved-copy'): Promise<AttemptStatus<T>> {
    const context = a.context;
    assertActive(a, gen);
    const options = a.options;
    if (!options) return finish(a, { id: a.id, status: 'incomplete', cause: 'create parameters missing' });
    const pin = a.pin;
    try {
      const result = await deps.admission.open(context.sessionId, async () => {
        assertActive(a, gen);
        const project = await (source === 'saved-copy' ? (deps.savedProject ?? deps.project) : deps.project)(context);
        assertActive(a, gen);
        if (!project || !pin.active()) throw new Incomplete('project or pin unavailable');
        if (source === 'confirmed') {
          const check = await deps.confirm(context, pin.active, () => active(a, gen) && pin.active());
          assertActive(a, gen);
          if (check.status !== 'confirmed') throw new Incomplete(check.reason);
        }
        // WHY: import may await I/O, so re-resolve rather than start under a stale mapping.
        if (await (source === 'saved-copy' ? (deps.savedProject ?? deps.project) : deps.project)(context) !== project)
          throw new Incomplete('project changed');
        assertActive(a, gen);
        let session: T | undefined;
        try {
          session = await deps.start(a.owner, context, project, () => assertActive(a, gen), options);
          assertActive(a, gen);
          return session;
        } catch (error) {
          if (session) {
            try { await deps.dispose(session); }
            catch (cleanupError) {
              deps.admission.protect(context.sessionId);
              throw new Error(`Handoff startup cleanup failed: ${String(cleanupError)}`);
            }
          }
          throw error;
        }
      }, true, a.reservation.token, true);
      if ('status' in result && result.status === 'lease-denied') return finish(a, { id: a.id, status: 'incomplete', cause: 'lease-denied' });
      const session = result as T;
      if (!active(a, gen)) {
        const beforeDispose = deps.admission.endVersion(context.sessionId);
        try { await deps.dispose(session); }
        catch (error) { deps.admission.protect(context.sessionId); throw error; }
        await deps.admission.releaseAbandoned(context.sessionId, beforeDispose);
        throw new Cancelled();
      }
      startedPins.set(session.id, { sessionId: context.sessionId, release: pin.release });
      return finish(a, { id: a.id, status: 'admitted', source, session });
    } catch (error) {
      // WHY: a timed-out generation must not rewrite the incomplete result already delivered.
      if (!active(a, gen) || error instanceof Cancelled) return snapshot(a);
      if (error instanceof Incomplete) return finish(a, { id: a.id, status: 'incomplete', cause: error.message });
      return finish(a, { id: a.id, status: 'failed', cause: String(error) });
    } finally {
      // WHY: failed disposal may leave a writer behind; keep the destination pinned until a proven stop.
      if (deps.admission.isUnsafe(context.sessionId))
        startedPins.set(context.sessionId, { sessionId: context.sessionId, release: pin.release });
    }
  }
  async function poll(a: Attempt<T, O>, gen: number): Promise<AttemptStatus<T>> {
    try {
      assertActive(a, gen);
      if (!a.sent) {
        // WHY: retry may discover the holder only before any send; changing identity after sending
        // could accept a different writer.
        if (!a.context.senderDeviceId) {
          const q = await deps.query(a.context.sessionId).catch(() => null);
          assertActive(a, gen);
          if (!q?.held || q.self || q.source === 'file' || !q.deviceId || q.deviceId === deps.deviceId)
            return finish(a, { id: a.id, status: 'incomplete', cause: 'no distinct verified sender' });
          a.context = Object.freeze({ ...a.context, senderDeviceId: q.deviceId });
          a.holder = { deviceId: q.deviceId, device: q.device ?? '' };
        }
        a.sent = true; // null may be a lost acknowledgment: never resend on retry.
        await deps.takeover(a.context.sessionId, a.context.transferNonce).catch(() => null);
      }
      assertActive(a, gen);
      const deadline = Date.now() + 25_000;
      for (let n = 0; n < (deps.pollCount ?? 25) && Date.now() < deadline; n++) {
        // A finished pull is not evidence; only the local receipt is.
        await deps.sync().catch(() => {});
        assertActive(a, gen);
        // The sender can still hold the lease while its receipt is in flight: not a fresh snapshot.
        const q = await deps.query(a.context.sessionId).catch(() => null);
        assertActive(a, gen);
        if (q?.held && !q.self) {
          if (q.deviceId && q.deviceId !== a.context.senderDeviceId)
            return finish(a, { id: a.id, status: 'incomplete', cause: 'holder changed' });
          if (n + 1 < (deps.pollCount ?? 25)) { await deps.delay(1_000); assertActive(a, gen); }
          continue;
        }
        const result = await admit(a, gen, 'confirmed');
        if (result.status === 'admitted' || result.status === 'failed' || result.status === 'cancelled' || result.cause === 'lease-denied') return result;
        if (n + 1 < (deps.pollCount ?? 25)) { await deps.delay(1_000); assertActive(a, gen); }
      }
      return finish(a, { id: a.id, status: 'incomplete', cause: 'receipt not confirmed' });
    } catch (error) {
      return !active(a, gen) || error instanceof Cancelled ? snapshot(a) : finish(a, { id: a.id, status: 'failed', cause: String(error) });
    }
  }
  function run(a: Attempt<T, O>, work: (gen: number) => Promise<AttemptStatus<T>>, timed = false): Promise<AttemptStatus<T>> {
    const gen = ++a.generation;
    a.state = { id: a.id, status: 'waiting' };
    // WHY: sync/query can hang. Report incomplete at the deadline but keep the reservation and pin
    // while old I/O drains; the generation check stops its late continuation from importing.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const operation = work(gen);
    const task = timed ? Promise.race([operation, new Promise<AttemptStatus<T>>(resolve => {
      timer = setTimeout(() => {
        if (active(a, gen)) { a.generation++; resolve(finish(a, { id: a.id, status: 'incomplete', cause: 'receipt not confirmed' })); }
        else resolve(snapshot(a));
      }, 25_000);
    })]) : operation;
    a.task = task;
    void operation.then(() => {
      if (timer) clearTimeout(timer);
      if (a.task === task) a.task = undefined;
      if (a.state.status === 'cancelled') {
        a.reservation.release(); byConversation.delete(a.context.sessionId);
        if (!deps.admission.isUnsafe(a.context.sessionId)) a.pin.release();
      }
    }, () => { if (timer) clearTimeout(timer); if (a.task === task) a.task = undefined; });
    return task;
  }
  return {
    begin(owner: Owner, sessionId: string, provider: TransferContext['provider'], options?: O) {
      if (!owner || (options !== undefined && (!options || typeof options !== 'object')) ||
          (provider !== 'native' && provider !== 'claude') || !sessionId)
        throw new Error('Invalid handoff parameters.');
      const existing = attempts.get(byConversation.get(sessionId) ?? '');
      // WHY: after a lost begin reply, the same owner adopts its attempt (and nonce); others are refused.
      if (existing && existing.owner === owner && existing.state.status !== 'cancelled') return snapshot(existing);
      if (byConversation.has(sessionId)) throw new Error('Conversation already has a pending handoff.');
      const nonce = randomUUID();
      const proposed: TransferContext = { transferNonce: nonce, sessionId, provider, requesterDeviceId: deps.deviceId, senderDeviceId: 'pending' };
      if (!parseHandoffReceipt({ ...proposed, v: 1, byteLength: 1, sha256: '0'.repeat(64) }) ||
          (options && deps.validate && !deps.validate(proposed, options))) throw new Error('Invalid handoff create parameters.');
      // WHY: capture the create request once (the renderer's object is mutable), and clone before
      // reserving so an uncloneable payload cannot leak admission.
      const frozenOptions = options === undefined ? undefined : structuredClone(options);
      if (frozenOptions) {
        for (const value of Object.values(frozenOptions)) if (value && typeof value === 'object') Object.freeze(value);
        Object.freeze(frozenOptions);
      }
      const reservation = deps.admission.reserve(sessionId);
      if (!reservation) throw new Error('Conversation already opening or unsafe.');
      // WHY: ordinary materialization stays fenced while we wait, across retry and saved-copy.
      const pin = deps.pin(sessionId);
      if (!pin) { reservation.release(); throw new Error('Destination is already pinned.'); }
      const id = randomUUID();
      const a: Attempt<T, O> = { id, owner, options: frozenOptions, pin,
        context: { ...proposed, senderDeviceId: '' },
        reservation, state: { id, status: 'waiting' }, generation: 0, sent: false };
      attempts.set(id, a); byConversation.set(sessionId, id);
      // WHY: bound the finished-attempt ledger; never evict an active one or one still cleaning up.
      if (attempts.size > 256) for (const [oldId, old] of attempts) {
        if (attempts.size <= 256) break;
        if (oldId !== id && !old.task && (old.state.status === 'cancelled' ||
            old.state.status === 'admitted' || old.state.status === 'failed')) attempts.delete(oldId);
      }
      // WHY: learn the actual holder install ID before sending any request.
      void run(a, async (gen) => {
        try {
          const q = await deps.query(sessionId);
          assertActive(a, gen);
          const context = { ...a.context, senderDeviceId: q.deviceId ?? '' };
          if (!q.held || q.self || q.source === 'file' || !parseHandoffReceipt({ ...context, v: 1, byteLength: 1, sha256: '0'.repeat(64) }))
            return finish(a, { id, status: 'incomplete', cause: 'no distinct verified sender' });
          a.context = Object.freeze(context);
          a.holder = { deviceId: q.deviceId!, device: q.device ?? '' };
          return poll(a, gen);
        } catch (error) { return !active(a, gen) || error instanceof Cancelled ? snapshot(a) : finish(a, { id, status: 'incomplete', cause: 'lease query unavailable' }); }
      }, true);
      return { id, status: 'waiting' as const };
    },
    status(owner: Owner, id: string) { return snapshot(owned(owner, id)); },
    context(owner: Owner, id: string) { return { ...owned(owner, id).context }; },
    wait(owner: Owner, id: string) { const a = owned(owner, id); return a.task ?? Promise.resolve(snapshot(a)); },
    async retry(owner: Owner, id: string) {
      const a = owned(owner, id);
      if (a.state.status !== 'incomplete' || a.task) throw new Error('Stale handoff action.');
      return run(a, gen => poll(a, gen), true);
    },
    async savedCopy(owner: Owner, id: string, consent: boolean) {
      const a = owned(owner, id);
      if (!consent || a.state.status !== 'incomplete' || a.task) throw new Error('Stale handoff action or consent missing.');
      return run(a, gen => admit(a, gen, 'saved-copy'));
    },
    async force(owner: Owner, id: string, consent: boolean, expectedHolderId: string) {
      const a = owned(owner, id);
      if (consent !== true || a.state.status !== 'incomplete' || a.task ||
          !a.options || !a.holder || !expectedHolderId || a.holder.deviceId !== expectedHolderId)
        throw new Error('Stale handoff force action or separate holder consent missing.');
      return run(a, async (gen) => {
        let granted = false;
        let enteringAdmission = false;
        try {
          // WHY: a query alone never authorizes force; the Worker compares the original holder atomically.
          if (!deps.forceIfHolder || !deps.releaseForced)
            return finish(a, { id, status: 'incomplete', cause: 'conditional force unavailable' });
          const q = await deps.query(a.context.sessionId);
          assertActive(a, gen);
          if (!q.held || q.self || q.source !== 'hub' || q.deviceId !== expectedHolderId)
            return finish(a, { id, status: 'incomplete', cause: 'holder changed or unavailable' });
          const result = await deps.forceIfHolder(a.context.sessionId, expectedHolderId);
          if (result?.ok !== true || result.op !== 'force-acquire-if-holder' ||
              result.sessionId !== a.context.sessionId || result.holder?.deviceId !== deps.deviceId)
            return finish(a, { id, status: 'incomplete', cause: 'conditional force not confirmed' });
          granted = true;
          assertActive(a, gen);
          enteringAdmission = true;
          // Saved local history, never a freshness receipt; the usual admission checks apply.
          return await admit(a, gen, 'saved-copy');
        } catch (error) {
          return !active(a, gen) || error instanceof Cancelled ? snapshot(a)
            : finish(a, { id, status: 'incomplete', cause: 'conditional force unavailable' });
        } finally {
          // Cancelled between the hub grant and admission: release the lease (no writer started).
          if (granted && !enteringAdmission && deps.releaseForced)
            await deps.releaseForced(a.context.sessionId).catch(() => {});
        }
      });
    },
    cancel(owner: Owner, id: string) {
      const a = owned(owner, id);
      if (a.state.status === 'admitted' || a.state.status === 'failed' || a.state.status === 'cancelled') throw new Error('Stale handoff action.');
      a.generation++; a.state = { id, status: 'cancelled' };
      if (!a.task) {
        a.reservation.release(); byConversation.delete(a.context.sessionId);
        if (!deps.admission.isUnsafe(a.context.sessionId)) a.pin.release();
      }
      return snapshot(a);
    },
    hasSession(sessionId: string) { return startedPins.has(sessionId); },
    ended(sessionId: string) {
      // WHY: call only on proven stop; session-exit can fire before the PTY is asked to die.
      const pin = startedPins.get(sessionId);
      if (pin) { startedPins.delete(sessionId); pin.release(); }
    },
    cancelOwner(owner: Owner) {
      for (const a of attempts.values()) if (a.owner === owner && (a.state.status === 'waiting' || a.state.status === 'incomplete')) this.cancel(owner, a.id);
    },
  };
}
