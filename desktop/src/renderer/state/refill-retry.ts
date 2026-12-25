// A phone's failed refills are retried on their own. Retries are FRESH fills (a failed
// catch-up may have moved past events it never applied), bounded, paused while the page is
// hidden; a new round cancels this one.
export const REFILL_RETRY_MS = [2_000, 5_000, 15_000, 30_000, 60_000];

export interface RefillRetryDeps {
  refill(sessionId: string): Promise<string>;
  /** Every failed conversation is filled: the strip may say "Up to date". */
  healed(): void;
  hidden(): boolean;
  /** Call `cb` once when the page is next shown; returns a canceller. */
  whenVisible(cb: () => void): () => void;
}

export function createRefillRetry(deps: RefillRetryDeps) {
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopWaiting: (() => void) | null = null;

  const cancel = (): void => {
    generation++;
    if (timer) { clearTimeout(timer); timer = null; }
    if (stopWaiting) { stopWaiting(); stopWaiting = null; }
  };

  const schedule = (failed: string[], attempt: number, gen: number): void => {
    if (attempt >= REFILL_RETRY_MS.length) return;
    timer = setTimeout(() => {
      timer = null;
      const run = async () => {
        if (gen !== generation) return;
        const outcomes = await Promise.all(failed.map((id) => deps.refill(id)));
        if (gen !== generation) return;
        const still = failed.filter((_, i) => outcomes[i] !== 'ok');
        if (still.length === 0) deps.healed();
        else schedule(still, attempt + 1, gen);
      };
      if (deps.hidden()) stopWaiting = deps.whenVisible(() => { stopWaiting = null; void run(); });
      else void run();
    }, REFILL_RETRY_MS[attempt]);
  };

  return {
    /** A round of fills ended: retry the failures, replacing any pending retry. */
    start(ids: string[], outcomes: string[]): void {
      cancel();
      const failed = ids.filter((_, i) => outcomes[i] !== 'ok');
      if (failed.length > 0) schedule(failed, 0, generation);
    },
    cancel,
  };
}
