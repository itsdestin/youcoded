// Schedules versions.pruneAll: after a snapshot (never on the save itself), coalesced, at least minGapMs apart, so the
// 1 GB cap holds while the app runs.

export interface PruneScheduler {
  /** No-op while one is already waiting. */
  request(): void;
  /** A run already going finishes. */
  cancel(): void;
}

const live = new Set<PruneScheduler>();
/** At quit. */
export function cancelAllPruning(): void {
  for (const p of [...live]) p.cancel();
}

export function createPruneScheduler(run: () => Promise<void>, opts: { delayMs: number; minGapMs: number }): PruneScheduler {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastStart = -Infinity;
  let running: Promise<void> = Promise.resolve();
  let cancelled = false;
  const self: PruneScheduler = {
    cancel() {
      cancelled = true;
      live.delete(self);
      if (timer) { clearTimeout(timer); timer = null; }
    },
    request() {
      if (timer || cancelled) return;
      const wait = Math.max(opts.delayMs, lastStart + opts.minGapMs - Date.now());
      timer = setTimeout(() => {
        timer = null;
        // Chained so runs never overlap.
        running = running.then(async () => {
          if (cancelled) return;
          lastStart = Date.now();
          await run().catch(() => {});
        });
      }, wait);
      (timer as { unref?: () => void }).unref?.();
    },
  };
  live.add(self);
  return self;
}
