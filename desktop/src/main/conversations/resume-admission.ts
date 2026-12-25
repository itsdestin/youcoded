// One backend owner for the lease check and the session it admits: an in-flight acquire must not
// outlive a holder handoff and spawn a new writer.
export function createResumeAdmission<T>(deps: {
  acquire(id: string): Promise<{ ok: boolean; holder?: { device?: string } | null } | null>;
  release(id: string): Promise<void>;
  getLive(id: string): T | undefined;
}) {
  type Result = T | { status: 'lease-denied'; device?: string };
  const pending = new Map<string, Promise<Result>>();
  const handoffs = new Map<string, Promise<void>>();
  const invalidated = new Set<string>();
  const draining = new Map<string, Promise<void>>();
  const endVersions = new Map<string, number>();
  const stopping = new Map<string, Promise<void>>();
  const endedWhileOpening = new Set<string>();
  const unsafe = new Set<string>();
  const reserved = new Map<string, symbol>();
  return {
    // A pending handoff must not coalesce with an ordinary open; only the reservation owner enters.
    reserve(id: string): { token: symbol; release: () => void } | null {
      if (reserved.has(id) || pending.has(id) || deps.getLive(id) || unsafe.has(id)) return null;
      const token = Symbol(id);
      reserved.set(id, token);
      return { token, release: () => { if (reserved.get(id) === token) reserved.delete(id); } };
    },
    async open(id: string, start: () => Promise<T>, enabled = true, reservation?: symbol, requireLease = false): Promise<Result> {
      if (reserved.has(id) && reserved.get(id) !== reservation) return { status: 'lease-denied' };
      if (reservation && reserved.get(id) !== reservation) return { status: 'lease-denied' };
      // Never take over a running writer, and never acquire twice for two windows.
      const handoff = handoffs.get(id);
      if (handoff) await handoff;
      if (reserved.has(id) && reserved.get(id) !== reservation) return { status: 'lease-denied' };
      if (reservation && reserved.get(id) !== reservation) return { status: 'lease-denied' };
      const existing = pending.get(id);
      if (existing) return existing;
      const live = deps.getLive(id);
      if (live && !unsafe.has(id)) return live;
      if (unsafe.has(id)) throw new Error('This conversation could not be opened because its previous writer could not be stopped.');
      const attempt = (async (): Promise<Result> => {
        let held = false;
        const beforeStartEnd = endVersions.get(id) ?? 0;
        try {
          // WHY: an old release must finish before re-acquiring (the hub keys releases by device).
          await draining.get(id);
          if (unsafe.has(id)) throw new Error('This conversation could not be opened because its previous writer could not be stopped.');
          if (enabled) {
            // A null reply still starts the lease client's optimistic hold.
            const res = await deps.acquire(id).catch(() => null);
            if (res?.ok === false || (requireLease && res?.ok !== true)) {
              // Strict handoffs must undo that local hold.
              if (requireLease && res === null) await deps.release(id);
              return { status: 'lease-denied', device: res?.holder?.device };
            }
            held = true;
          }
          if (invalidated.has(id)) {
            if (held) await deps.release(id);
            return { status: 'lease-denied' };
          }
          const result = await start();
          // The session may have exited while start() was settling.
          if (endedWhileOpening.has(id)) throw new Error('This conversation ended before startup completed.');
          return result;
        } catch (e) {
          // Release only this attempt's hold, after any exit's stop/drain has settled.
          await stopping.get(id);
          if ((endVersions.get(id) ?? 0) !== beforeStartEnd) await draining.get(id);
          else if (held && !unsafe.has(id) && !deps.getLive(id)) await deps.release(id).catch(() => {});
          throw e;
        }
      })();
      pending.set(id, attempt);
      try { return await attempt; }
      finally {
        if (pending.get(id) === attempt) { pending.delete(id); endedWhileOpening.delete(id); }
      }
    },
    async handoff(id: string, teardown: () => Promise<void>): Promise<void> {
      const active = handoffs.get(id);
      if (active) return active;
      // Must precede the first await.
      invalidated.add(id);
      const task = (async () => {
        try {
          await pending.get(id)?.catch(() => {});
          // No manager entry does not prove the old writer stopped.
          await stopping.get(id);
          await draining.get(id);
          if (unsafe.has(id)) return;
          await teardown();
        } finally {
          invalidated.delete(id);
        }
      })();
      handoffs.set(id, task);
      try { await task; }
      finally { if (handoffs.get(id) === task) handoffs.delete(id); }
    },
    markExit(id: string, stop: Promise<void> = Promise.resolve()): void {
      // Register the stop synchronously: a late resume may need another destroy first.
      const previous = stopping.get(id);
      const settled = Promise.all([previous, stop]).then(() => {}, () => { unsafe.add(id); });
      stopping.set(id, settled);
      if (pending.has(id)) endedWhileOpening.add(id);
      else this.end(id);
    },
    waitForStop(id: string): Promise<void> { return stopping.get(id) ?? Promise.resolve(); },
    protect(id: string): void { unsafe.add(id); },
    isUnsafe(id: string): boolean { return unsafe.has(id); },
    clearProtection(id: string): boolean { return unsafe.delete(id); },
    end(id: string): void {
      if (unsafe.has(id)) return;
      endVersions.set(id, (endVersions.get(id) ?? 0) + 1);
      // Bound the exit generations, keeping any a startup still needs.
      if (endVersions.size > 1024) for (const oldId of endVersions.keys()) {
        if (endVersions.size <= 1024) break;
        if (oldId !== id && !pending.has(oldId) && !draining.has(oldId)) endVersions.delete(oldId);
      }
      const previous = draining.get(id);
      const task = (async () => {
        await previous;
        await stopping.get(id);
        if (!unsafe.has(id)) await deps.release(id).catch(() => {});
      })();
      draining.set(id, task);
      void task.finally(() => { if (draining.get(id) === task) draining.delete(id); });
    },
    endVersion(id: string): number { return endVersions.get(id) ?? 0; },
    async releaseAbandoned(id: string, beforeDispose: number): Promise<void> {
      // destroy may itself emit session-exit and release; never release twice.
      await stopping.get(id);
      if ((endVersions.get(id) ?? 0) !== beforeDispose) { await draining.get(id); return; }
      if (!unsafe.has(id) && !deps.getLive(id)) await deps.release(id);
    },
    isOpening(id: string): boolean { return pending.has(id); },
    isHandingOff(id: string): boolean { return invalidated.has(id); },
  };
}
