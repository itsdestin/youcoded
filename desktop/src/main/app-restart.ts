// "Restart the app" (a setting that needs a restart to apply) and the one quit path.
//
// A restart is an ordinary quit, never exit(): exit() skips before-quit and drops unsaved edits.
// relaunch() waits for will-quit: called earlier, a vetoed quit leaves a restart armed for a later one.
// After teardown a watchdog force-exits hung windows, but never a responsive one with unsaved edits.
import { app, BrowserWindow } from 'electron';
import { log } from './logger';
import { relaunchApp } from './linux-relaunch';
import { internalAppQuit, takeInternalQuit } from './internal-quit';
import { refuseQuitForUnsaved } from './unsaved-quit';

// What the process does as it exits: 'install' is a person's quit that also installs a downloaded
// update; 'install-relaunch' is Restart to update.
export type ExitAction = 'none' | 'relaunch' | 'install' | 'install-relaunch';
let restartRequested = false;
let exitAction: ExitAction = 'none';
// Restart to update asked (consumed by the next gatedQuit), with the sessions to untrack once the
// unsaved-files gate has passed (a held restart must leave them tracked).
let installRestartRequested = false;
let installRestartInstalls = true; // false = the update was already installed (Linux package, interactive installer)
let untrackAfterGate: string[] | null = null;
let untrackForTeardown: string[] = [];
let restartDropped = false; // a restart that became a quit after teardown (for the prompt's wording)
let watchdog: ReturnType<typeof setTimeout> | null = null;

/** How long after teardown a window may still hold the quit open. */
export const QUIT_WATCHDOG_MS = 10_000;

/** A restart was asked for: quit through the normal path (before-quit → the quit gate). */
export function requestRestart(quit: () => void, untrack: string[] = []): void {
  restartRequested = true;
  untrackAfterGate = untrack;
  internalAppQuit(quit);
}

/** Restart to update: quit through the normal path and install + reopen at exit. `untrack` is
 *  applied only when the unsaved-files gate lets the quit go on, so a held quit keeps sessions tracked. */
export function requestInstallRestart(quit: () => void, untrack: string[], installsAtExit = true): void {
  installRestartRequested = true;
  installRestartInstalls = installsAtExit;
  untrackAfterGate = untrack;
  internalAppQuit(quit);
}

/** Sessions to untrack at the start of teardown (set only after the gate passed); read once. */
export function takeUntrackForTeardown(): string[] {
  const ids = untrackForTeardown;
  untrackForTeardown = [];
  return ids;
}

/** A second launch arrived while this copy was closing. An install at exit is left alone: it must not be raced. */
export function reopenAfterExit(): void {
  if (exitAction === 'none') exitAction = 'relaunch';
}

/** What this quit will do on exit; the prepare step reads it. */
export function currentExitAction(): ExitAction { return exitAction; }

// The install step itself lives in update-service.ts; main.ts registers it here so the two exit
// routes (will-quit and the watchdog) share one hook without this file importing the service.
type InstallExit = (relaunch: boolean, appRelaunch: () => void) => void;
let installExit: InstallExit | null = null;
export function registerInstallExit(fn: InstallExit | null): void { installExit = fn; }

/**
 * Electron's will-quit — and the watchdog's exit, which skips will-quit: the quit is happening. Runs the
 * exit action: relaunch, or the instant install step (update-exit.ts), optionally with a relaunch.
 */
export function onWillQuit(relaunch: () => void): void {
  const action = exitAction;
  exitAction = 'none';
  if (action === 'relaunch') { relaunch(); return; }
  if (action === 'install' || action === 'install-relaunch') {
    try { installExit?.(action === 'install-relaunch', relaunch); } catch (e) { log('WARN', 'quit', 'update install step failed', { error: String(e) }); }
  }
}

interface GatedQuitDeps {
  /** The quit gate: false while a window has unsaved files (it is shown their list). `goOn` is what to do once
   *  they are saved or discarded; absent for a plain quit. */
  gate(goOn?: () => void): boolean | Promise<boolean>;
  /** Tear everything down (shutdownApp). */
  shutdown(): Promise<void>;
  // Electron by default (main.ts passes only the two above); tests pass fakes.
  relaunch?(): void;
  quit?(): void;
  /** How many windows are still open. */
  openWindows?(): number;
  exit?(): void;
  /** Refuse for unsaved edits in a responsive window (it is shown the list); true if so. */
  refuseForUnsaved?(o: { afterTeardown: boolean; restartDropped: boolean }): boolean;
  setTimer?(fn: () => void, ms: number): ReturnType<typeof setTimeout> | null;
  clearTimer?(t: ReturnType<typeof setTimeout>): void;
  /** A second quit must not mistake an in-progress teardown for a completed one. */
  teardownComplete?(): boolean;
  /** True when a person's plain quit may also install a downloaded update (switch on, ready, no system shutdown …). */
  quitInstallAllowed?(): boolean;
}
type Deps = Required<Omit<GatedQuitDeps, 'gate' | 'shutdown'>>;

function electronDefaults(): Deps {
  return {
    relaunch: () => relaunchApp(),
    quit: () => app.quit(),
    openWindows: () => BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed()).length,
    exit: () => app.exit(0),
    refuseForUnsaved: (o) => refuseQuitForUnsaved(undefined, undefined, o),
    setTimer: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
    clearTimer: (t) => clearTimeout(t),
    teardownComplete: () => true,
    quitInstallAllowed: () => false,
  };
}

/**
 * before-quit's first pass: the quit gate decides; on go, mark a restart (if one was asked for),
 * tear down, and quit again (that quit comes back through quitAfterTeardown). A held quit
 * forgets the restart request.
 */
export async function gatedQuit(deps: GatedQuitDeps): Promise<void> {
  const d = { ...electronDefaults(), ...deps };
  const restart = restartRequested;
  const installRestart = installRestartRequested;
  const untrack = untrackAfterGate;
  const installsAtExit = installRestartInstalls;
  const internal = takeInternalQuit();
  restartRequested = false; installRestartRequested = false; untrackAfterGate = null;
  // WHY: a held restart must still be a restart once the files are dealt with; a bare quit closed the app for good.
  const goOn = restart || installRestart ? () => {
    restartRequested = restart; installRestartRequested = installRestart; installRestartInstalls = installsAtExit; untrackAfterGate = untrack;
    internalAppQuit(d.quit);
  } : undefined;
  if (!(await d.gate(goOn))) return; // held: every request above is forgotten until then, sessions stay tracked
  if (installRestart) { exitAction = installsAtExit ? 'install-relaunch' : 'none'; untrackForTeardown = untrack ?? []; }
  else if (restart) { exitAction = 'relaunch'; untrackForTeardown = untrack ?? []; }
  // Decided AFTER the gate: the person may have spent a while on the unsaved list. A stop signal never
  // comes through here (signal-quit.ts), so it can never install.
  // WHY only from 'none': a second quit while an earlier one already set 'relaunch' or
  // 'install-relaunch' must not downgrade it into a plain install.
  else if (!internal && exitAction === 'none' && d.quitInstallAllowed()) exitAction = 'install';
  await d.shutdown().finally(() => d.quit());
}

/** A refusal after teardown: the restart (if any) becomes a quit, and the prompt says so. */
function refusedAfterTeardown(d: Deps): boolean {
  const relaunching = exitAction === 'relaunch' || exitAction === 'install-relaunch';
  const refused = d.refuseForUnsaved({ afterTeardown: true, restartDropped: restartDropped || relaunching });
  if (!refused) return false;
  // The update still installs, the app just does not reopen.
  if (exitAction === 'relaunch') { exitAction = 'none'; restartDropped = true; }
  else if (exitAction === 'install-relaunch') { exitAction = 'install'; restartDropped = true; }
  return true;
}

/**
 * before-quit once teardown has run (main.ts's `shuttingDown` pass-through): false = refuse this
 * quit (a responsive window has unsaved edits and was just told so); true = let it go
 * on, with the watchdog (re-)armed.
 */
export function quitAfterTeardown(deps: Partial<Deps> = {}): boolean {
  const d = { ...electronDefaults(), ...deps };
  if (!d.teardownComplete()) return false;
  if (refusedAfterTeardown(d)) return false;
  if (watchdog) d.clearTimer(watchdog);
  watchdog = d.setTimer(() => {
    watchdog = null;
    const open = d.openWindows();
    if (open === 0) return;
    // Edited after this quit began (typing during teardown): never forced — told, not exited.
    if (refusedAfterTeardown(d)) {
      log('WARN', 'quit', 'quit held after teardown by a window with unsaved edits', { windows: open });
      return;
    }
    log('WARN', 'quit', 'windows still open 10 s after teardown; exiting', { windows: open });
    onWillQuit(d.relaunch); // exit() skips will-quit, so a restart relaunches (and an install runs) here
    d.exit();
  }, QUIT_WATCHDOG_MS);
  return true;
}

/** WHY: one failing cleanup must not skip the other services or their pending saves. */
export async function shutdownStep(name: string, stop: () => unknown): Promise<void> {
  try { await stop(); }
  catch (error) { log('WARN', 'quit', 'cleanup failed', { step: name, error: String(error) }); }
}

/** Tests only. */
export function resetRestartForTests(): void {
  restartRequested = false;
  exitAction = 'none';
  installRestartRequested = false;
  installRestartInstalls = true;
  untrackAfterGate = null;
  untrackForTeardown = [];
  takeInternalQuit();
  installExit = null;
  restartDropped = false;
  watchdog = null;
}
