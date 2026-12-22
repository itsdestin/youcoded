// THE SWITCH AS A PURE STATE MACHINE (design 7.2, 2.9; the owner's hard rule: OLD AND NEW SYNC NEVER RUN SIDE BY SIDE ON A DEVICE).
//
// WHAT IT IS, in plain words. One device is always in exactly one PHASE. A phase says, by itself, which of the two syncs may run:
//
//   old            today's sync runs, the Mesh is off. (Where every device starts; the app behaves exactly as today.)
//   finishing-old  the update has arrived; one last ordinary sync is being run. Old still runs, Mesh still off.
//   old-stopped    the last sync SUCCEEDED. Old sync may never pull again; the Mesh is not on yet. Neither syncs.
//   importing      the Mesh is on and is taking in the chats that were already on the device (the one-time import). Old sync stays off.
//   mesh           the Mesh is on and the import is done. Old sync stays off.
//
// THERE IS NO WAY BACK in this machine (2026-12-22): one release switches everyone. A developer who turns the Mesh off gets the old sync again, because the phase is then not read at all.
//
// THE INVARIANT: no phase lets both run (`flagsFor`). Both start-ups read `flagsFor(phase)` from the one saved phase, so a crash, a kill or a slow second thread can never turn both on:
// the saved phase is the only authority and it names at most one. Every transition passes through a phase where the side being turned off is already off before the side being
// turned on is allowed (old -> finishing-old -> old-stopped -> importing).
//
// NO TIMERS, NO SCREENS, NO FILES here: inputs are events, outputs are the next phase and the list of ACTIONS the owner of the effect should run. `driver.ts` saves the phase before
// it runs any action ("write-ahead"), and every action is safe to run again, so a kill at any point resumes or rolls back (see driver.ts for the crash table).
//
// WHERE THE DESIGN IS SILENT, and what was chosen (each is marked ASSUMPTION so the owner can overrule):
//  * A failed last sync returns to `old` and records why ("a failed push is never silent", 7.3): the device "stays on the old system and says so"; the next start tries again.

export type Phase = 'old' | 'finishing-old' | 'old-stopped' | 'importing' | 'mesh';

export interface SwitchState {
  v: 1;
  phase: Phase;
  /** Counts saved transitions. The higher value wins when two saved copies disagree (a kill between the two writes). */
  epoch: number;
  /** Why the last attempt of the one last sync failed (plain name, never text of a chat), or null. */
  lastSyncFailure: string | null;
  /** Why the import has not finished yet, or null. */
  stuck: string | null;
}

export type SwitchEvent =
  | { type: 'update-arrived' }                              // the release that switches the device started on it
  | { type: 'last-sync-ok' }
  | { type: 'last-sync-failed'; reason: string }
  | { type: 'old-off-confirmed' }                           // old sync is switched off (saved first, then effect)
  | { type: 'import-done' }
  | { type: 'import-failed'; reason: string };

/** Things to do, in order. Each is idempotent (safe to run twice). OFF-actions always come before ON-actions in one list. */
export type Action =
  | 'run-last-sync'          // one ordinary two-way sync; reports last-sync-ok / last-sync-failed
  | 'disable-old-pull'       // old sync never pulls again (and its two-way mode is off)
  | 'enable-old-pull'        // old sync as it was before the update
  | 'stop-mesh'
  | 'start-mesh'
  | 'run-import';            // the one-time import; reports import-done / import-failed

export interface Flags {
  /** Old sync may pull and push two-way. */
  oldTwoWay: boolean;
  /** The Mesh may run. */
  mesh: boolean;
}

/**
 * What may run in a phase. THE INVARIANT lives here: `!(oldTwoWay && mesh)` for every phase (a test walks them all).
 */
export function flagsFor(phase: Phase): Flags {
  switch (phase) {
    case 'old': case 'finishing-old': return { oldTwoWay: true, mesh: false };
    case 'old-stopped': return { oldTwoWay: false, mesh: false };
    case 'importing': case 'mesh': return { oldTwoWay: false, mesh: true };
  }
}

/** Actions to (re)run on entering a phase AND on resuming in it after a kill. Safe to repeat. */
export function actionsFor(phase: Phase): Action[] {
  switch (phase) {
    // Both change nothing on a device that never switched ("off" leaves it exactly as today); after a last sync that failed they say again which side runs.
    case 'old': return ['stop-mesh', 'enable-old-pull'];
    case 'finishing-old': return ['run-last-sync'];
    case 'old-stopped': return ['disable-old-pull'];
    // WHY disable-old-pull again here: a kill between "old-stopped saved" and its action must not leave old pulling while the Mesh starts
    case 'importing': return ['disable-old-pull', 'start-mesh', 'run-import'];
    case 'mesh': return ['disable-old-pull', 'start-mesh'];
  }
}

export const initialState = (): SwitchState => ({ v: 1, phase: 'old', epoch: 0, lastSyncFailure: null, stuck: null });

export interface StepResult { state: SwitchState; /** false when the event means nothing in this phase (a late or repeated event): the state is returned unchanged and is NOT saved. */ changed: boolean }

const move = (s: SwitchState, phase: Phase, patch: Partial<SwitchState> = {}): StepResult => ({ changed: true, state: { ...s, phase, epoch: s.epoch + 1, ...patch } });
const same = (s: SwitchState): StepResult => ({ changed: false, state: s });
/** A record-only change (a reason): saved, but the phase does not move. */
const note = (s: SwitchState, patch: Partial<SwitchState>): StepResult => ({ changed: true, state: { ...s, epoch: s.epoch + 1, ...patch } });

/**
 * The whole machine. TOTAL: every (phase, event) pair gives an answer, and an event that does not apply is ignored, never an error: after a kill the driver may deliver an
 * outcome twice, and a late `import-done` in `mesh` must not move anything.
 */
export function step(s: SwitchState, e: SwitchEvent): StepResult {
  switch (e.type) {
    case 'update-arrived': return s.phase === 'old' ? move(s, 'finishing-old', { lastSyncFailure: null, stuck: null }) : same(s);
    case 'last-sync-ok': return s.phase === 'finishing-old' ? move(s, 'old-stopped', { lastSyncFailure: null }) : same(s);
    // a failed last sync: back to `old` (old keeps running, Mesh never started) with the reason kept so the app can say so
    case 'last-sync-failed': return s.phase === 'finishing-old' ? move(s, 'old', { lastSyncFailure: e.reason }) : same(s);
    case 'old-off-confirmed': return s.phase === 'old-stopped' ? move(s, 'importing') : same(s);
    case 'import-done': return s.phase === 'importing' ? move(s, 'mesh', { stuck: null }) : same(s);
    case 'import-failed': return s.phase === 'importing' && s.stuck !== e.reason ? note(s, { stuck: e.reason }) : same(s);
  }
}
