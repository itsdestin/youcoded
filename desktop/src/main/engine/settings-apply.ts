// Saved engine settings that are not in force yet, and the wait for a quiet moment to apply them.
// Changes are flags and a set of model ids, not a job queue: any number made during one wait cost one action.

// Ten minutes is long enough that no real reply is cut short, and short enough that a stream which never
// releases its hold cannot leave a saved setting unapplied for the rest of the session.
const POLL_MS = 1_000;
const MAX_WAIT_MS = 10 * 60_000;

export interface SettingsApplyHost {
  /** Any request at all in flight. */
  busy(): boolean;
  inFlightFor(modelId: string): number;
  writePresets(): void;
  reload(): Promise<void>;
  restart(): Promise<void>;
  /** Put these models' saved settings into force. */
  applyModels(ids: readonly string[]): Promise<void>;
  /** Record that one model's saved settings are being applied. */
  markApplied(modelId: string): Promise<void>;
  /** Something status() reports has changed. */
  changed(): void;
}

export class SettingsApply {
  needsReload = false;
  private needsRestart = false;
  private deadline = 0;                        // when the OLDEST engine-wide change lands regardless
  private waiter: Promise<void> | null = null;
  /** Why the last apply failed, in the engine's words. */
  error: string | null = null;
  // model id -> when its change lands whether or not the model is quiet. Per id: one shared deadline would let
  // a change to one model inherit another's nearly expired wait and cut a reply early.
  private readonly pendingModels = new Map<string, number>();
  private modelWaiter: Promise<void> | null = null;
  // One-way: a waiter that outlives app quit would write into the engine folder or respawn the engine.
  private stopped = false;
  private readonly pollWakers = new Set<() => void>();

  /** An engine-wide change is saved and not yet applied or failed. */
  get pending(): boolean { return this.waiter !== null; }

  constructor(private readonly host: SettingsApplyHost,
    private readonly timing: { pollMs?: number; maxWaitMs?: number } = {}) {}

  /** Ask for a reload (context length) or a fresh spawn (speed switch) once no reply is streaming: stopping the
   *  engine mid-answer kills it. The deadline is set here because it belongs to the oldest change. */
  request(kind: 'reload' | 'restart'): void {
    if (this.stopped) return;
    if (kind === 'reload') this.needsReload = true; else this.needsRestart = true;
    this.error = null;
    if (!this.waiter) this.startWaiter();
    this.host.changed();    // the "Applies after the current reply" footer
  }

  private startWaiter(): void {
    this.deadline = Date.now() + (this.timing.maxWaitMs ?? MAX_WAIT_MS);
    this.waiter = this.drain().finally(() => {
      this.waiter = null;
      // A change saved while the previous apply ran set a flag that no waiter is watching.
      if (!this.stopped && (this.needsReload || this.needsRestart)) this.startWaiter();
      this.host.changed();
    });
  }

  private async drain(): Promise<void> {
    const pollMs = this.timing.pollMs ?? POLL_MS;
    while (!this.stopped && this.host.busy() && Date.now() < this.deadline) await this.pause(pollMs);
    // Quitting: the change is saved in config, and the next launch's engine reads it.
    if (this.stopped) { this.needsReload = false; this.needsRestart = false; return; }
    // Cleared BEFORE the work: a change made during a restart is a new change with its own waiter.
    const reload = this.needsReload;
    const restart = this.needsRestart;
    this.needsReload = false;
    this.needsRestart = false;
    try {
      if (reload) this.host.writePresets();
      // A fresh process reads both on its way up, so a restart covers a pending reload.
      if (restart) await this.host.restart();
      else if (reload) await this.host.reload();
    } catch (err: any) {
      this.error = err?.message ? String(err.message) : String(err);
    }
  }

  /** One model's settings changed: apply them once THAT model is quiet. A second save to the same model keeps
   *  the first deadline, so repeated saves during a wedged reply still reach the bound. */
  noteModel(modelId: string): void {
    if (!this.pendingModels.has(modelId)) {
      this.pendingModels.set(modelId, Date.now() + (this.timing.maxWaitMs ?? MAX_WAIT_MS));
    }
    this.startModelWaiter();
    this.host.changed();
  }

  /** A model whose change no longer needs applying (deleted, or a fresh engine already read it). */
  forgetModel(modelId: string): void {
    this.pendingModels.delete(modelId);
  }

  private startModelWaiter(): void {
    if (this.stopped || this.modelWaiter || this.pendingModels.size === 0) return;
    this.modelWaiter = this.drainModels().finally(() => {
      this.modelWaiter = null;
      this.host.changed();
      this.startModelWaiter();   // a save may have landed after the drain's last check
    });
  }

  private async drainModels(): Promise<void> {
    const pollMs = this.timing.pollMs ?? POLL_MS;
    while (!this.stopped && this.pendingModels.size > 0) {
      const now = Date.now();
      const ready = [...this.pendingModels]
        .filter(([id, deadline]) => now >= deadline || this.host.inFlightFor(id) === 0)
        .map(([id]) => id);
      if (ready.length === 0) {
        await this.pause(pollMs);
        continue;
      }
      // Removed before the work, with no await between: a save made now is a new change with its own deadline.
      for (const id of ready) this.pendingModels.delete(id);
      try {
        await this.host.applyModels(ready);
      } catch (err: any) {
        this.error = err?.message ? String(err.message) : String(err);
      }
    }
    if (this.stopped) this.pendingModels.clear();   // still `pendingApply` in config for the next launch
  }

  /** Pending models idle right now, marked applied so a reload being made anyway can carry them.
   *  A busy one stays pending, and its preset section is held back. */
  async takeIdleModels(): Promise<string[]> {
    const done: string[] = [];
    for (const id of [...this.pendingModels.keys()]) {
      if (this.host.inFlightFor(id) !== 0) continue;
      try {
        await this.host.markApplied(id);
        this.pendingModels.delete(id);
        done.push(id);
      } catch { /* benign: left pending, the model waiter tries again */ }
    }
    return done;
  }

  /** One poll interval, cut short by stop(). */
  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const wake = () => { clearTimeout(t); this.pollWakers.delete(wake); resolve(); };
      const t = setTimeout(wake, ms);
      t.unref?.();
      this.pollWakers.add(wake);
    });
  }

  /** App quit: abandon what is pending, and resolve only once nothing can write or spawn any more. */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const wake of [...this.pollWakers]) wake();
    await Promise.all([this.waiter, this.modelWaiter].filter(Boolean));
  }
}
