// One running copy per profile. bootstrap.ts asks BEFORE main.ts loads, so a second copy builds nothing: it used to
// offer to reopen chats that were still running and then save over the first copy's files.
import { app, dialog } from 'electron';
import fs from 'fs';
import path from 'path';
import { bringForward } from './live-window';
import { isTestCopy, TEST_COPY_TITLE } from './test-copy';

let builtUserData: string | null = null;

/** True when this is the only copy for its profile and should start the app. */
export function claimInstance(): boolean {
  // Read before the override: the built app's folder holds the machine identity, which a dev profile reads.
  builtUserData = app.getPath('userData');
  // A set YOUCODED_PROFILE (any value, so a typo cannot install hooks) marks a dev instance with its own folder.
  // The lock is per folder, so it must move first.
  const profile = process.env.YOUCODED_PROFILE;
  if (profile) {
    app.setPath('userData', path.join(app.getPath('appData'), `youcoded-${profile}`));
    app.setName(isTestCopy() ? TEST_COPY_TITLE : profile === 'dev' ? 'YouCoded Dev' : `YouCoded Dev (${profile})`);
  }
  // The installer launch check runs a throwaway copy that must start whatever else is open.
  if (process.env.YOUCODED_SMOKE_TEST === '1') return true;
  return app.requestSingleInstanceLock();
}

export function builtAppUserData(): string {
  return builtUserData ?? app.getPath('userData');
}

/** The refused copy. A folder that cannot be written also refuses the lock, and must not look like a dead click. */
export async function quitSecondCopy(): Promise<void> {
  console.warn('[single-instance] a copy with this data folder is already running; this one is quitting');
  await app.whenReady();
  const probe = path.join(app.getPath('userData'), `.write-check-${process.pid}`);
  try {
    await fs.promises.writeFile(probe, 'ok');
    await fs.promises.rm(probe, { force: true });
  } catch (e) {
    dialog.showErrorBox("YouCoded couldn't start", e instanceof Error ? e.message : String(e));
  }
  app.quit();
}

interface SecondLaunchDeps {
  closing(): boolean;
  reopenAfterExit(): void;
  window(): Parameters<typeof bringForward>[0] | null;
  /** Opens a window when there is none because the app is running without one; does nothing otherwise. */
  openIfRunningWithoutWindow?(): void;
}

/** Someone started the app again while this copy runs. */
export function handleSecondLaunch(d: SecondLaunchDeps): void {
  // Teardown takes seconds; without this the click does nothing and the app is then gone.
  if (d.closing()) { d.reopenAfterExit(); return; }
  const win = d.window();
  if (win) bringForward(win);
  else d.openIfRunningWithoutWindow?.(); // else still starting: the window is on its way
}
