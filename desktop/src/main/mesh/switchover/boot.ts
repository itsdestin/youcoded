// THE BOOT OF THE SWITCH (owner's hard rule: OLD AND NEW SYNC NEVER RUN SIDE BY SIDE). The two start-ups of the app (main.ts, headless-boot.ts) used to start the old GitHub sync and the new Mesh
// without asking each other; this file is the one place that asks the saved phase (machine.ts `flagsFor`) first.
//
//   1. `decideSwitchover` runs BEFORE the old sync starts (one awaited line in each start-up). With the Mesh switch OFF it reads one optional file and answers "old sync, as today": no folder, no
//      file written, no flag set. With the switch ON it loads the phase and:
//        - an unreadable phase: NEITHER side runs, and the person-facing state says so (`switchBlocked: 'phase-unreadable'`);
//        - a device that has GitHub sync turned on, while the policy below says "refuse": it stays on old sync, the Mesh does not start, and the state says why (`'github-sync-on'`);
//        - otherwise the switch begins (`update-arrived` is saved; the Mesh is never started directly) and the saved phase decides which side may run.
//      When old sync may not run, its pull is switched off right here (before it could start), through the same port the effects use.
//   2. `runSwitchover` runs from the Mesh start (boot-hook.ts): it runs the actions of the saved phase in order (last sync, old sync off, Mesh on, import) and hands back the running Mesh, or null.
//
// Everything the app's old sync needs to be told goes through `OldSyncPort` (old-effects.ts); the Mesh is started by the closure boot-hook.ts passes in.
import * as path from 'node:path';
import { meshSwitch } from '../config';
import { reportFailure } from '../../report-failure';
import { log } from '../../logger';
import { FileSwitchStorage, SwitchDriver, type Outcome, type SwitchEffects } from './driver';
import { oldSyncEffects, type OldSyncPort } from './old-effects';
import { setSwitchBlocked } from '../active';
import type { Action, Phase } from './machine';
import type { MeshHandle } from '../boot-hook';

/** POLICY, PENDING THE OWNER'S DECISION: what happens on a device that has GitHub sync turned on. false = the switch is REFUSED (the device stays on old sync, the Mesh does not start, the reason is
 *  reported as `github-sync-on`). true = it switches (old sync stops; GitHub backup lane is a later stage). A device that never set up GitHub sync switches either way. Flip this one constant. */
const SWITCH_WHEN_GITHUB_SYNC_ON = false;
/** How often an import that is waiting is run again. */
const IMPORT_RETRY_MS = 10 * 60_000;

export type SwitchBlock = 'phase-unreadable' | 'github-sync-on' | 'last-sync-failed';
export interface SwitchDecision { gate: boolean; phase: Phase | null; oldTwoWay: boolean; mesh: boolean; block: SwitchBlock | null }

export interface SwitchBootInput {
  userData: string; packaged?: boolean; env?: NodeJS.ProcessEnv;
  /** tests: the old sync's port (default: the app's real sync-spaces) and the policy above */
  port?: OldSyncPort; switchWithGithubOn?: boolean;
}
interface Hooks { startMesh?: () => Promise<void>; stopMesh?: () => Promise<void>; runImport?: () => Promise<Outcome> }
interface Ctx { decision: SwitchDecision; driver: SwitchDriver | null; hooks: Hooks; /** the phase is `old` and may begin the switch: `update-arrived` is saved when the Mesh start runs (never before: a device that cannot start the Mesh writes nothing) */ begin?: boolean; /** asked again right before the first step is saved (GitHub sync may have been turned on since the decision) */ refuse?: () => boolean; retryMs?: number }
const decided = new Map<string, Promise<Ctx>>();

async function realPort(): Promise<OldSyncPort> {
  const s = await import('../../sync-spaces/service');
  return { githubSyncOn: () => s.githubSyncConfigured(), lastSync: () => s.syncSpacesLastSync(), setPullOff: (off) => s.setOldSyncPullOff(off) };
}

async function decide(i: SwitchBootInput): Promise<Ctx> {
  const hooks: Hooks = {};
  const sw = await meshSwitch({ userData: i.userData, packaged: i.packaged, env: i.env });
  if (!sw.on) return { decision: { gate: false, phase: null, oldTwoWay: true, mesh: false, block: null }, driver: null, hooks };   // as today: nothing read but the one file, nothing written
  const port = i.port ?? await realPort();
  const old = oldSyncEffects(port);
  const effects: SwitchEffects = {
    async run(action: Action): Promise<Outcome | void> {
      switch (action) {
        case 'run-last-sync': return old.runLastSync();
        case 'disable-old-pull': return old.disableOldPull();
        case 'enable-old-pull': return old.enableOldPull();
        case 'start-mesh': return hooks.startMesh?.();
        case 'stop-mesh': return hooks.stopMesh?.();
        case 'run-import': return hooks.runImport ? hooks.runImport() : { ok: false, reason: 'the Mesh has not started' };
        case 'start-backup-lane': case 'stop-backup-lane': return;                        // stage A: there is no GitHub backup lane yet
        case 'export-store-to-old': return { ok: false, reason: 'writing the chats back to the old folders is not connected yet' };
      }
    },
  };
  const driver = new SwitchDriver(new FileSwitchStorage(path.join(i.userData, 'mesh', 'switchover')), effects);
  await driver.load();
  // WHY three reads (review): a read that fails once (a busy disk, a moment of EIO) must not strand a session with neither sync running; only a read that fails three times blocks
  for (const wait of [60, 250]) { if (!driver.unreadable()) break; await new Promise<void>((r) => { const t = setTimeout(r, wait); t.unref?.(); }); await driver.load(); }
  if (driver.unreadable()) { setSwitchBlocked('phase-unreadable'); await port.setPullOff(true); return { decision: { gate: true, phase: null, oldTwoWay: false, mesh: false, block: 'phase-unreadable' }, driver, hooks }; }
  let block: SwitchBlock | null = null; let begin = false;
  if (driver.state().phase === 'old') {
    if (old.githubSyncOn() && !(i.switchWithGithubOn ?? SWITCH_WHEN_GITHUB_SYNC_ON)) block = 'github-sync-on';
    else begin = true;                                           // "gate turned on": the phase moves (saved by `runSwitchover`); the Mesh is only ever started by the phase
  }
  const flags = driver.flags();
  // WHY now: old sync starts right after this returns; when the phase does not let it run, its pull is off before it could start
  if (!flags.oldTwoWay) await port.setPullOff(true);
  if (!block && driver.state().lastSyncFailure) block = 'last-sync-failed';
  setSwitchBlocked(block);
  return { decision: { gate: true, phase: driver.state().phase, oldTwoWay: flags.oldTwoWay, mesh: flags.mesh, block }, driver, hooks, begin, refuse: () => old.githubSyncOn() && !(i.switchWithGithubOn ?? SWITCH_WHEN_GITHUB_SYNC_ON) };
}

/** Called once by each start-up BEFORE the old sync starts. Safe to call again (the same answer). */
export function decideSwitchover(i: SwitchBootInput): Promise<SwitchDecision> {
  let p = decided.get(i.userData);
  // WHY a failure here means NEITHER side runs and is reported: guessing a side could run both
  if (!p) { p = decide(i).catch(async (cause): Promise<Ctx> => { reportFailure({ what: 'read the saved switch-over phase (neither sync runs until it can be read)', cause, where: 'mesh.switchover.boot' }); setSwitchBlocked('phase-unreadable'); try { await (i.port ?? await realPort()).setPullOff(true); } catch { /* benign: nothing was started yet, so there is nothing to stop */ } return { decision: { gate: true, phase: null, oldTwoWay: false, mesh: false, block: 'phase-unreadable' }, driver: null, hooks: {} }; }); decided.set(i.userData, p); }
  return p.then((c) => c.decision);
}

/** Called by the Mesh start (boot-hook.ts) when the switch is on: runs the saved phase's actions and returns the running Mesh, or null when the phase does not let it run (or it could not start). */
export async function runSwitchover(i: SwitchBootInput, start: (dry?: boolean) => Promise<MeshHandle | null>): Promise<MeshHandle | null> {
  await decideSwitchover(i);
  const ctx = await decided.get(i.userData)!;
  const driver = ctx.driver;
  if (!driver || !ctx.decision.gate || driver.unreadable()) return null;
  let started: MeshHandle | null = null;
  ctx.hooks.startMesh = async () => { if (!started) started = await start(); if (!started) throw new Error('the Mesh did not start'); };
  ctx.hooks.stopMesh = async () => { const s = started; started = null; await s?.stop(); };
  ctx.hooks.runImport = async () => {
    if (!started) return { ok: false, reason: 'the Mesh has not started' };
    const { meshSwitchEffects } = await import('./mesh-effects');
    const m = await (await import('../boot-hook')).runningMeshForImport();
    if (!m) return { ok: false, reason: 'the Mesh has not started' };
    return meshSwitchEffects(m.svc, { chatRoots: m.chatRoots, oldSyncConversationsDir: m.oldSyncConversationsDir, folder: path.join(i.userData, 'mesh', 'switchover') }).runImport();
  };
  try {
    if (ctx.begin) { ctx.begin = false; if (ctx.refuse?.()) { setSwitchBlocked('github-sync-on'); return null; } 
      // WHY a trial start first (review): no phase that turns old sync off is saved until the new sync has really started once. If it cannot start, nothing is saved, old sync keeps running and the state says startFailed.
      // WHY a DRY start (review S4): old sync is still running here, and the two must never run side by side, not even briefly. The trial opens the key store and reads the device list and nothing else: no chat feed, no relay connection, no project files, no placement.
      const trial = await start(true);
      if (!trial) return null;
      await trial.stop();
      await driver.begin({ type: 'update-arrived' });
    }
    await driver.resume();
  }
  catch (cause) { reportFailure({ what: 'run the switch-over steps (the saved phase is kept; the next start continues)', cause, where: 'mesh.switchover.boot' }); }
  const phaseNow = driver.state().phase; setSwitchBlocked(driver.state().lastSyncFailure ? 'last-sync-failed' : ctx.decision.block);
  if (!driver.flags().mesh || !started || (phaseNow !== 'importing' && phaseNow !== 'mesh')) { const s = started as MeshHandle | null; if (s && !driver.flags().mesh) await s.stop(); return null; }
  const h = started as MeshHandle;
  // WHY retried by itself while importing (live run 10): an import that is waiting on a chat was only looked at again at the next start. Every ten minutes it runs again, until the phase is `mesh` or the Mesh stops.
  if (phaseNow !== 'importing') return h;
  let stopped = false; let timer: ReturnType<typeof setTimeout> | null = null;
  // WHY a growing wait (review M1): a chat that failed once is tried again after a minute, then 2, 4 ... up to the ten-minute ceiling; a chat the import must bring over is never let go, so it must not wait ten minutes for its first retry
  const ceiling = ctx.retryMs ?? IMPORT_RETRY_MS; let wait = Math.min(60_000, ceiling);
  const again = (): void => {
    timer = setTimeout(() => { void (async () => {
      try { await driver.resume(); } catch (cause) { reportFailure({ what: 'run the switch-over steps again (the saved phase is kept)', cause, where: 'mesh.switchover.boot' }); }
      // WHY one quiet line per run (live run 11: twenty minutes passed and nothing showed the retry was running): the phase and the stuck text after this run, never chat text
      const st = driver.state(); log('INFO', 'Mesh', 'switchover-import-retry', { phase: st.phase, stuck: typeof st.stuck === 'string' ? st.stuck.slice(0, 120) : '' });
      if (!stopped && driver.state().phase === 'importing') again();
    })(); }, wait);
    wait = Math.min(wait * 2, ceiling);
    timer.unref?.();
  };
  again();
  return { stop: async () => { stopped = true; if (timer) clearTimeout(timer); await h.stop(); } };
}

/** Tests only: forget the answer given for a profile folder, so a second start-up of the same folder is read fresh (a restart). */
export function forgetSwitchoverDecisions(): void { decided.clear(); }
