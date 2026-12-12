// The durable driver of the switch (machine.ts): saves the phase, then runs the actions that phase asks for, and picks up where it left off after a kill.
//
// THE RULE THAT MAKES A KILL SAFE (write-ahead): the new phase is saved FIRST, durably, and only then are its actions run. The saved phase is what both start-ups read to decide
// what may run (`flagsFor`), so:
//   * a kill BEFORE the save leaves the old phase: the device is exactly where it was, the event is simply lost and arrives again (the outcomes are re-reported by re-running the actions);
//   * a kill AFTER the save and before / during the actions leaves the new phase with some of its actions done: `resume()` runs the phase's actions again (every action is safe to repeat).
// Crash table (what a kill right after each step leaves; "resume" = run the phase's actions again):
//   step                                    saved phase          what is running                      resume does
//   -------------------------------------   ------------------   ----------------------------------   --------------------------------------------------------------------
//   update arrives, before saving           old                  old only                             nothing (the event is delivered again by the release start-up)
//   finishing-old saved                     finishing-old        old only                             runs the last ordinary sync again
//   last sync done, before saving           finishing-old        old only                             runs the last sync again (harmless: an ordinary sync)
//   old-stopped saved, before its action    old-stopped          old (still pulling!) but never mesh  disable-old-pull, then moves to importing
//   importing saved, mid-actions            importing            old OFF first, mesh maybe started    the same actions again; the import is idempotent (import.ts)
//   mesh saved                              mesh                 mesh only                            starts the mesh (already running: no change)
//   rolling-back saved, mid-write-back      rolling-back         neither                              stops the mesh, writes back again (only adds, never overwrites a longer file)
//   rolled-back saved, before enable        rolled-back          neither (mesh stopped first)         stop-mesh, then enable-old-pull
// At no row are both running. At no row is a chat file touched by the switch: the import only READS chat files, and the write-back only adds to today's folders under the prefix rule,
// so data is never stranded: either a side is running, or the very next resume starts the one the phase names.
//
// An action that THROWS is treated like a kill: the saved phase stays and the error goes up to the caller (the next start resumes). An action that cannot finish for a NAMED reason
// (the last sync could not push, the import has chats it cannot read yet) returns `{ ok: false, reason }`; the reason is kept in the saved state so the app can say so, the device
// stays in its phase and `retry()` / the next start tries again.
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { readFileIfExists, writeFileDurable } from '../fs-durable';
import { reportFailure } from '../../report-failure';
import { actionsFor, flagsFor, initialState, step, type Action, type Flags, type SwitchEvent, type SwitchState } from './machine';

// ---------------------------------------------------------------------------------------------------------------------------------------------- saving
export interface SwitchStorage {
  /** `state: null` + `problem: null` = nothing saved (a device that has never been switched). `problem` set = something is saved but cannot be read: the caller fails safe. */
  load(): Promise<{ state: SwitchState | null; problem: string | null }>;
  save(s: SwitchState): Promise<void>;
}

interface Envelope { v: 1; sha: string; state: SwitchState }
const shaOf = (s: SwitchState): string => createHash('sha256').update(JSON.stringify(s)).digest('hex');
const PHASES = new Set(['old', 'finishing-old', 'old-stopped', 'importing', 'mesh', 'rolling-back', 'rolled-back']);

function parseEnvelope(raw: Buffer | undefined): SwitchState | 'bad' | null {
  if (!raw) return null;
  try {
    const e = JSON.parse(raw.toString('utf8')) as Envelope; const s = e?.state;
    if (e?.v === 1 && s && s.v === 1 && PHASES.has(s.phase) && Number.isSafeInteger(s.epoch) && s.epoch >= 0 && e.sha === shaOf(s)) return s;
  } catch (cause) { reportFailure({ what: 'read the switch-over phase file (the second copy is tried)', cause, where: 'mesh.switchover.driver' }); }
  return 'bad';
}

/**
 * Two copies of the phase in one folder, each written whole and fsynced (writeFileDurable), main first. The copy with the higher epoch wins, so a kill between the two writes
 * leaves a readable newer-or-equal answer; a damaged copy is ignored while the other is good; both damaged is reported as a problem and the caller fails safe.
 */
export class FileSwitchStorage implements SwitchStorage {
  constructor(private readonly dir: string) { if (!path.isAbsolute(dir)) throw new Error('the switch-over folder must be an absolute path'); }
  private file(n: 'state' | 'state.copy'): string { return path.join(this.dir, `${n}.json`); }
  async load(): Promise<{ state: SwitchState | null; problem: string | null }> {
    const a = parseEnvelope(await readFileIfExists(this.file('state'))); const b = parseEnvelope(await readFileIfExists(this.file('state.copy')));
    const good = [a, b].filter((x): x is SwitchState => x !== null && x !== 'bad');
    if (good.length > 0) return { state: good.sort((x, y) => y.epoch - x.epoch)[0], problem: null };
    if (a === 'bad' || b === 'bad') return { state: null, problem: 'both saved copies of the switch-over phase are unreadable' };
    return { state: null, problem: null };
  }
  async save(s: SwitchState): Promise<void> {
    const bytes = Buffer.from(JSON.stringify({ v: 1, sha: shaOf(s), state: s } satisfies Envelope));
    await writeFileDurable(this.file('state'), bytes);
    await writeFileDurable(this.file('state.copy'), bytes);
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------- running
export type Outcome = { ok: true } | { ok: false; reason: string };
export interface SwitchEffects {
  /** Do one action. Must be safe to run twice. Actions that report an outcome (`run-last-sync`, `run-import`, `export-store-to-old`) return it; the rest return nothing. */
  run(action: Action, state: SwitchState): Promise<Outcome | void>;
}

/** When the saved phase cannot be read, NOTHING runs: not old sync, not the Mesh. Chat files are untouched, and the failure is loud. */
const NOTHING_RUNS: Flags = { oldTwoWay: false, mesh: false, backupLane: false };

export class SwitchDriver {
  #state: SwitchState = initialState();
  #unreadable: string | null = null;
  #loaded = false;
  #q: Promise<unknown> = Promise.resolve();
  constructor(private readonly storage: SwitchStorage, private readonly effects: SwitchEffects) {}

  state(): SwitchState { return this.#state; }
  /** What may run right now. Both start-ups ask THIS (never their own setting) before they start anything. */
  flags(): Flags { return this.#unreadable ? NOTHING_RUNS : flagsFor(this.#state.phase); }
  unreadable(): string | null { return this.#unreadable; }

  /** Read the saved phase (cheap; no action runs). The start-ups call this first, then `flags()`. */
  async load(): Promise<SwitchState> {
    const { state, problem } = await this.storage.load();
    this.#loaded = true;
    if (problem) { this.#unreadable = problem; reportFailure({ what: 'read the switch-over phase: neither the old sync nor the Mesh is started until it is repaired', cause: new Error(problem), where: 'mesh.switchover.driver' }); return this.#state; }
    this.#unreadable = null;
    this.#state = state ?? initialState();
    return this.#state;
  }

  /** Start-up: load, then run the actions of the saved phase again (they are safe to repeat) until the phase can go no further by itself. */
  resume(): Promise<SwitchState> { return this.#serial(async () => { await this.load(); if (!this.#unreadable) await this.#settle(); return this.#state; }); }
  /** The same as `resume` for a phase that said it was stuck (a named reason): try again now. */
  retry(): Promise<SwitchState> { return this.resume(); }

  /** Deliver one event and SAVE the new phase, but do not run its actions yet. WHY: the boot decides which side may start from the saved phase, starts exactly that side, and only then calls `resume()`
   *  (the last sync needs the old sync running; the import needs the Mesh running). */
  begin(e: SwitchEvent): Promise<SwitchState> { return this.#serial(async () => { if (!this.#loaded) await this.load(); if (this.#unreadable) throw new Error(this.#unreadable); await this.#apply(e); return this.#state; }); }

  /** Deliver one event: save the new phase first, then run its actions. */
  dispatch(e: SwitchEvent): Promise<SwitchState> { return this.#serial(async () => { if (!this.#loaded) await this.load(); if (this.#unreadable) throw new Error(this.#unreadable); await this.#apply(e); await this.#settle(); return this.#state; }); }

  #serial<T>(f: () => Promise<T>): Promise<T> {
    // one thing at a time: an outcome arriving while an action is running must not interleave with it
    const p = this.#q.then(f, f);
    this.#q = p.catch(() => undefined /* benign: the caller of this call gets the failure; the queue only keeps one failed call from blocking the next */);
    return p;
  }

  async #apply(e: SwitchEvent): Promise<boolean> {
    const r = step(this.#state, e);
    if (!r.changed) return false;
    await this.storage.save(r.state);                  // WRITE-AHEAD: the phase is durable before any action of it runs
    this.#state = r.state;
    return true;
  }

  async #settle(): Promise<void> {
    // a bounded loop: the longest honest path is old -> finishing-old -> old-stopped -> importing -> mesh (five phases); the bound only stops a bug from spinning
    for (let guard = 0; guard < 12; guard++) {
      const phase = this.#state.phase;
      let next: SwitchEvent | null = null;
      for (const a of actionsFor(phase)) {
        const out = await this.effects.run(a, this.#state);
        if (a === 'run-last-sync' && out) next = out.ok ? { type: 'last-sync-ok' } : { type: 'last-sync-failed', reason: out.reason };
        else if (a === 'run-import' && out) next = out.ok ? { type: 'import-done' } : { type: 'import-failed', reason: out.reason };
        else if (a === 'export-store-to-old' && out) next = out.ok ? { type: 'export-done' } : { type: 'export-failed', reason: out.reason };
        if (next) break;
        if (a === 'run-last-sync' || a === 'run-import' || a === 'export-store-to-old') return;   // an outcome action that reported nothing: stop here, resume asks again
      }
      // old-stopped has one action and no outcome: once old sync is off the device moves on by itself
      if (!next && phase === 'old-stopped') next = { type: 'old-off-confirmed' };
      if (!next) return;
      if (!(await this.#apply(next))) return;
      if (this.#state.phase === phase) return;         // a note only (a named reason saved): wait for retry / the next start
    }
  }
}
