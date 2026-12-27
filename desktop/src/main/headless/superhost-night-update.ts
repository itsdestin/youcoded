// The windowless super-host updates itself at night (owner, 2026-12-19): the SAME update service the app uses (update-service.ts: release check, signed download, verified
// staging) and the same night rules as the windowed super-host (super-host-update.ts: 3 to 5 am local, never mid-reply or mid-move, two tries a night).
// Only the last step differs, because there is no window to quit: the staged AppImage is renamed over ~/.local/bin/YouCoded.AppImage (the update code's own exit step),
// then this process stops cleanly and the start-at-login unit (Restart=always) starts the NEW file, after re-extracting it (superhost-appimage.ts pre-start).
import fs from 'fs';
import { fileNightState, startQuietUpdate, type Plan } from '../super-host-update';
import { meshMoveInProgress } from '../mesh/super-host-role';
import { moveHost } from '../mesh/move-bridge';
import { readSkippedChecksum, readSkippedVersion } from './superhost-appimage';
import { compareVersions, hashFileSha256 } from '../update-manifest-verify';

const mtimeOf = async (f: string | undefined): Promise<number | null> => (f ? fs.promises.stat(f).then((s) => s.mtimeMs, () => null /* benign: no such file */) : null);

/** True when this release is one the start script already gave up on: by its version (it or anything older), or, when the failed build could not say its
 *  version, by the checksum of the downloaded file. A later, fixed release is a newer version and a different file, so it installs. */
export async function skippedRelease(userData: string, latest: string, downloaded: () => Promise<string>): Promise<boolean> {
  const bad = await readSkippedVersion(userData);
  if (bad && compareVersions(latest, bad) <= 0) return true;
  const sum = await readSkippedChecksum(userData);
  // a file that cannot be read is not installed tonight either: better a night late than the same failure again
  return !!sum && (await downloaded().then(hashFileSha256).then((h) => h === sum, () => true));
}

/** Starts the night job; returns its stop. `log` receives short event words. */
export async function startNightUpdate(userData: string, log: (what: string, f?: Record<string, string | number | boolean>) => void): Promise<() => void> {
  const { getUpdateService } = await import('../update-service');
  const svc = getUpdateService();
  // WHY: this arms the service's background check and download (it is what a first window does in the app); a box with no window needs the same push
  svc.onFirstWindowReady();
  const stop = startQuietUpdate({
    // WHY always true: this computer exists to be a super-host, and a box that stopped being the holder (the role moved to another device) must still keep itself current
    roleOn: () => true,
    now: Date.now,
    anyReplyRunning: () => moveHost()?.anyReplyRunning?.() ?? false,
    moveInProgress: meshMoveInProgress,
    plan: async (): Promise<Plan> => {
      const st = svc.getUpdateStatus();
      if (!st.update_available || !st.downloaded) return 'nothing';
      // WHY (review follow-up): after the start script put the previous version back because this one kept failing, the same version (or an older one) is not installed again; a newer release is
      // (download() hands back the file already on disk)
      if (await skippedRelease(userData, st.latest, async () => (await svc.download()).filePath)) { log('night-update-skips-failed-version', { version: st.latest }); return 'nothing'; }
      const p = await svc.planRestart();
      if (p.kind === 'none') return 'nothing';
      return p.kind === 'exit-install' && !p.macPassword ? 'install' : 'needs-password';
    },
    restart: async () => {
      const file = process.env.APPIMAGE;
      const before = await mtimeOf(file);
      await svc.confirmInstallReady();
      await svc.prepareExit('install-relaunch');
      svc.runExitInstall(true, () => undefined /* the unit starts the new file */, false);
      // WHY the file is looked at: runExitInstall says nothing when it had no plan; a restart into the SAME file would only repeat the night's try
      if ((await mtimeOf(file)) === before) return { restarting: false };
      log('night-update-restarting');
      // WHY a short delay and SIGTERM on our own pid: headless-main.ts turns it into a clean stop of the Mesh and the backend, then the process ends and systemd starts the new version
      const t = setTimeout(() => process.kill(process.pid, 'SIGTERM'), 1_000); t.unref?.();
      return { restarting: true };
    },
    ...fileNightState(userData),
    log,
  });
  return stop;
}
