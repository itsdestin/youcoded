// Reads a local chat's opening in the background while the user types (llama.cpp reuses a matching
// prefix, else the first reply waits minutes). It must never make a reply slower: a send during the
// read would take a second slot and read it all again, so a turn that starts mid-read WAITS, one that
// starts before it cancels it. One background read app-wide.

export interface WarmRead {
  // History included before the placeholder, by identity.
  prefix: readonly unknown[];
  modelId: string;
  // Estimated tokens covered.
  promptTokens: number;
}

interface Run { abort: AbortController; started: boolean; done: Promise<void> }

let queue: Promise<void> = Promise.resolve();

export class LocalPrewarm {
  private current: Run | null = null;
  private warm: WarmRead | null = null;

  // A failure only means no head start.
  start(read: (signal: AbortSignal) => Promise<WarmRead>): void {
    this.cancel();
    const run: Run = { abort: new AbortController(), started: false, done: Promise.resolve() };
    const before = queue;
    run.done = (async () => {
      await before;
      if (run.abort.signal.aborted) return;
      run.started = true;
      try {
        const w = await read(run.abort.signal);
        if (this.current === run && !run.abort.signal.aborted) this.warm = w;
      } catch { /* engine busy, stopped or refused: the turn simply reads it itself */ }
      if (this.current === run) this.current = null;
    })();
    queue = run.done;
    this.current = run;
  }

  // A read not yet begun is dropped; one in progress is waited for (Stop ends both). Returns it at most once.
  async beforeTurn(turnSignal: AbortSignal, onWait: () => void): Promise<WarmRead | null> {
    const run = this.current;
    if (run && !run.started) this.cancel();
    else if (run) {
      onWait();
      const stop = () => run.abort.abort();
      turnSignal.addEventListener('abort', stop, { once: true });
      try { await run.done; } finally { turnSignal.removeEventListener('abort', stop); }
    }
    const w = this.warm;
    this.warm = null;
    return w;
  }

  // Model changed, chat closed, or it no longer matches.
  cancel(): void {
    this.current?.abort.abort();
    this.current = null;
    this.warm = null;
  }
}
