// The OLD sync's side of the switch-over (machine.ts actions `run-last-sync`, `disable-old-pull`, `enable-old-pull`), built on a narrow port so the rules can be tested without GitHub.
//
// Once the phase leaves `old`, today's sync never PULLS (or merges) again on this device. From `importing` on, the same engine keeps running in PUSH-ONLY mode: it uploads to `mesh-backup/<id>` and never touches `main` (the GitHub backup). A device that NEVER set up GitHub sync has nothing to finish:
// every action here is then a no-op, which is what makes the switch trivially safe for the early-access devices.
//
// WHAT "old sync" IS in the app (found with `rg -n "syncSpaces|reconciler|lease|handoff" src/main`), and what the port stops:
//   STOPPED   the sync engine of sync-spaces/service.ts (git pull/push, folder watchers, the polling timers) and its hub socket, actually stopped (tests/mesh/old-sync-stop.test.ts)
//   STOPPED   the lease and takeover wiring: it rides the hub socket (hubLeaseRequest answers null without it) and the Claude Code SessionStart lease gate asks isSyncSpacesEnabled() (false while the pull is off)
//   STOPPED   the copy OUT of the Personal space (transcript-mirror.ts materializeOut, through conversations/old-sync-flag.ts) and the materialize sweep (it pulls from the space)
//   KEPT      the copy INTO the Personal space (mirrorIn), so the one-way backup keeps receiving new chats
//   REFUSED   turning GitHub sync on in Settings and "Sync now" while the pull is off: the enable is rejected and saves nothing, Sync now answers not ok
//   NOT STOPPED  the conversation reconciler's LOCAL bookkeeping (names, records, list entries for chats on this device); only its copy into the Personal space is off
//   NOT STOPPED  the daily dated backup to Drive / iCloud and the legacy SyncService that makes it (a backup that copies out; its conversations are excluded), the tag registry and the naming store
import type { Outcome } from './driver';

interface SpaceOutcome { spaceId: string; ok: boolean; /** a plain name, never text of a chat */ reason: string | null }
/** The narrow surface of the app's old sync that the switch-over needs. */
export interface OldSyncPort {
  /** True when GitHub sync is set up on this device (the person turned it on). False = never used. */
  githubSyncOn(): boolean;
  /** Run ONE real sync of every space and report each honestly (a cycle that never reached GitHub is a failure, not a success). */
  lastSync(): Promise<SpaceOutcome[]>;
  /** Persisted by the phase itself (the saved phase is what both start-ups read); this makes the running app obey it now and, when `off` is false, put old sync back as it was. */
  setPullOff(off: boolean, backupPush?: boolean): Promise<void>;
}

export function oldSyncEffects(port: OldSyncPort) {
  return {
    /** `run-last-sync`: one real sync per space. A failure keeps the phase at old (the machine does that) and its reason is recorded. Never-used GitHub sync: nothing to do. */
    async runLastSync(): Promise<Outcome> {
      if (!port.githubSyncOn()) return { ok: true };
      let results: SpaceOutcome[];
      try { results = await port.lastSync(); } catch (cause) { return { ok: false, reason: `the last sync could not run (${cause instanceof Error ? cause.message.slice(0, 60) : 'unknown'})` }; }
      const bad = results.filter((r) => !r.ok);
      if (bad.length === 0) return { ok: true };
      return { ok: false, reason: `${bad.length} of ${results.length} spaces did not finish syncing (${bad[0].spaceId}: ${bad[0].reason ?? 'no answer'})` };
    },
    /** `backupPush`: keep the engine running push-only (the phases where the Mesh runs). Old-stopped and unreadable phases keep everything off. */
    disableOldPull: (backupPush = false): Promise<void> => port.setPullOff(true, backupPush),
    enableOldPull: (): Promise<void> => port.setPullOff(false),
    githubSyncOn: (): boolean => port.githubSyncOn(),
  };
}
