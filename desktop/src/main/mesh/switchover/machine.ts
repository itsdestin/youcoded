// THE SWITCH AS A PURE STATE MACHINE (design 7.2, 2.9; the owner's hard rule: OLD AND NEW SYNC NEVER RUN SIDE BY SIDE ON A DEVICE).
//
// WHAT IT IS, in plain words. One device is always in exactly one PHASE. A phase says, by itself, which of the two syncs may run:
//
//   old            today's sync runs, the Mesh is off. (Where every device starts; the app behaves exactly as today.)
//   finishing-old  the update has arrived; one last ordinary sync is being run. Old still runs, Mesh still off.
//   old-stopped    the last sync SUCCEEDED. Old sync may never pull again; the Mesh is not on yet. Neither syncs.
//   importing      the Mesh is on and is taking in the chats that were already on the device (the one-time import). Old sync stays off.
//   mesh           the Mesh is on and the import is done. Old sync stays off.
//   rolling-back   (rollback only) the Mesh is stopped and the store is being written back into today's folders. Neither syncs.
//   rolled-back    old sync runs again exactly as before, the Mesh is off.
//
// THE INVARIANT: no phase lets both run (`flagsFor`). Both start-ups read `flagsFor(phase)` from the one saved phase, so a crash, a kill or a slow second thread can never turn both on:
// the saved phase is the only authority and it names at most one. Every transition passes through a phase where the side being turned off is already off before the side being
// turned on is allowed (old -> finishing-old -> old-stopped -> importing; and mesh -> rolling-back -> rolled-back).
//
// NO TIMERS, NO SCREENS, NO FILES here: inputs are events, outputs are the next phase and the list of ACTIONS the owner of the effect should run. `driver.ts` saves the phase before
// it runs any action ("write-ahead"), and every action is safe to run again, so a kill at any point resumes or rolls back (see driver.ts for the crash table).
//
// WHERE THE DESIGN IS SILENT, and what was chosen (each is marked ASSUMPTION so the owner can overrule):
//  * A failed last sync returns to `old` and records why ("a failed push is never silent", 7.3): the device "stays on the old system and says so"; the next start tries again.
//  * Rollback is for the WHOLE release (7.3), never one device: the `rollback` event is what the later release's start-up sends to every device. From `old` it changes
//    nothing, from `finishing-old` it cancels the switch; from `old-stopped` the device simply returns to old sync (there is nothing in the Mesh to write back).
//  * ASSUMPTION: after `rolled-back` a later release may switch the device again (`rearm` -> `old`). The design only says rollback exists and is rehearsed.

export type Phase = 'old' | 'finishing-old' | 'old-stopped' | 'importing' | 'mesh' | 'rolling-back' | 'rolled-back';

export interface SwitchState {
  v: 1;
  phase: Phase;
  /** Counts saved transitions. The higher value wins when two saved copies disagree (a kill between the two writes). */
  epoch: number;
  /** Why the last attempt of the one last sync failed (plain name, never text of a chat), or null. */
  lastSyncFailure: string | null;
  /** Why the import / write-back has not finished yet, or null. */
  stuck: string | null;
}

export type SwitchEvent =
  | { type: 'update-arrived' }                              // the release that switches the device started on it
  | { type: 'last-sync-ok' }
  | { type: 'last-sync-failed'; reason: string }
  | { type: 'old-off-confirmed' }                           // old sync is switched off (saved first, then effect)
  | { type: 'import-done' }
  | { type: 'import-failed'; reason: string }
  | { type: 'rollback' }                                    // the whole release is being rolled back
  | { type: 'export-done' }                                 // the store has been written back to today's folders
  | { type: 'export-failed'; reason: string }
  | { type: 'rearm' };                                      // ASSUMPTION: a later release tries again after a rollback

/** Things to do, in order. Each is idempotent (safe to run twice). OFF-actions always come before ON-actions in one list. */
export type Action =
  | 'run-last-sync'          // one ordinary two-way sync; reports last-sync-ok / last-sync-failed
  | 'disable-old-pull'       // old sync never pulls again (and its two-way mode is off)
  | 'enable-old-pull'        // old sync as it was before the update
  | 'stop-mesh'
  | 'start-mesh'
  | 'run-import'             // the one-time import; reports import-done / import-failed
  | 'start-backup-lane'      // the interim GitHub lane: pushes only its own branch, never pulls
  | 'stop-backup-lane'
  | 'export-store-to-old';   // rollback: write the store back; reports export-done / export-failed

export interface Flags {
  /** Old sync may pull and push two-way. */
  oldTwoWay: boolean;
  /** The Mesh may run. */
  mesh: boolean;
  /** The one-way GitHub upload may run. */
  backupLane: boolean;
}

/**
 * What may run in a phase. THE INVARIANT lives here: `!(oldTwoWay && mesh)` for every phase (a test walks them all).
 * `old` and `rolled-back` are deliberately identical: that equality is what "rollback restores exactly the old behaviour" means.
 */
export function flagsFor(phase: Phase): Flags {
  switch (phase) {
    case 'old': case 'finishing-old': case 'rolled-back': return { oldTwoWay: true, mesh: false, backupLane: false };
    case 'old-stopped': case 'rolling-back': return { oldTwoWay: false, mesh: false, backupLane: false };
    case 'importing': case 'mesh': return { oldTwoWay: false, mesh: true, backupLane: true };
  }
}

/** Actions to (re)run on entering a phase AND on resuming in it after a kill. Safe to repeat. */
export function actionsFor(phase: Phase): Action[] {
  switch (phase) {
    // WHY these two (found by the random-order test): `old` can be reached after a rollback (`rearm`) whose own actions a kill cut short, so entering `old` makes sure the Mesh is
    // stopped and old sync is on. On a device that never switched both are no-ops that must not create or change anything ("off" leaves the device exactly as today).
    case 'old': return ['stop-mesh', 'enable-old-pull'];
    case 'finishing-old': return ['run-last-sync'];
    case 'old-stopped': return ['disable-old-pull'];
    // WHY disable-old-pull again here: a kill between "old-stopped saved" and its action must not leave old pulling while the Mesh starts
    case 'importing': return ['disable-old-pull', 'start-mesh', 'start-backup-lane', 'run-import'];
    case 'mesh': return ['disable-old-pull', 'start-mesh', 'start-backup-lane'];
    // WHY stop-mesh before the write-back: the store must not change underneath the files being written from it
    case 'rolling-back': return ['stop-mesh', 'stop-backup-lane', 'export-store-to-old'];
    case 'rolled-back': return ['stop-mesh', 'stop-backup-lane', 'enable-old-pull'];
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
 * outcome twice, and a late `import-done` in `rolling-back` must not move anything.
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
    case 'rollback':
      switch (s.phase) {
        case 'old-stopped': return move(s, 'rolled-back');                // nothing is in the Mesh yet; old sync simply comes back
        case 'importing': case 'mesh': return move(s, 'rolling-back');
        // WHY finishing-old goes back to old (not "ignored"): the rolled-back release must not let a half-done last sync carry the device over to the Mesh afterwards
        case 'finishing-old': return move(s, 'old');
        default: return same(s);                                           // old: never switched. rolling-back / rolled-back: already on its way
      }
    case 'export-done': return s.phase === 'rolling-back' ? move(s, 'rolled-back', { stuck: null }) : same(s);
    case 'export-failed': return s.phase === 'rolling-back' && s.stuck !== e.reason ? note(s, { stuck: e.reason }) : same(s);
    case 'rearm': return s.phase === 'rolled-back' ? move(s, 'old', { lastSyncFailure: null, stuck: null }) : same(s);
  }
}
