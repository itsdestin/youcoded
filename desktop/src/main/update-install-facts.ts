// update-install-facts.ts — what installing an update on THIS copy of the app would take.
//
// Pure with injected probes, so one test covers all platforms. Computed once at startup, async,
// never on a click or quit path.
import path from 'path';
import type { LinuxInstallKind } from './linux-install-kind';

export interface InstallFacts {
  /** Installing needs an administrator (Linux package; Mac bundle/parent not writable; Windows per-machine). */
  needsPassword: boolean;
  /** No in-app install at all; restart falls back to the interactive installer. */
  installRefused: boolean;
  /** Also stops the BACKGROUND download: nothing could ever replace this copy. */
  noBackgroundDownload: boolean;
  /** pacman owns it, but not as the official package (e.g. AUR `youcoded-bin`). */
  managedByOtherPackage?: boolean;
}

export interface InstallFactsDeps {
  platform: NodeJS.Platform;
  isPackaged: boolean;
  execPath: string;
  env: NodeJS.ProcessEnv;
  linuxKind: LinuxInstallKind;
  /** fs.access(p, W_OK) as a boolean. */
  canWrite: (p: string) => Promise<boolean>;
  /** Create and remove a temp file in `dir` — a real write, not a permission-bit guess. */
  probeFolderWritable: (dir: string) => Promise<boolean>;
}

/** By path, not fs.access: access() ignores Windows ACLs. */
export function isWindowsPerMachinePath(execPath: string, env: NodeJS.ProcessEnv): boolean {
  const norm = (p: string) => path.win32.normalize(p).toLowerCase();
  const exe = norm(execPath);
  for (const root of [env.ProgramFiles, env['ProgramFiles(x86)']]) {
    if (!root) continue;
    const r = norm(root).replace(/[\\/]+$/, '');
    if (exe.startsWith(r + '\\')) return true;
  }
  return false;
}

/** `/Applications/YouCoded.app/Contents/MacOS/YouCoded` -> `/Applications/YouCoded.app`. */
export function macBundleOf(execPath: string): string {
  return path.posix.dirname(path.posix.dirname(path.posix.dirname(execPath)));
}

export async function computeInstallFacts(deps: InstallFactsDeps): Promise<InstallFacts> {
  const facts: InstallFacts = { needsPassword: false, installRefused: !deps.isPackaged, noBackgroundDownload: false };
  if (deps.platform === 'win32') {
    facts.needsPassword = isWindowsPerMachinePath(deps.execPath, deps.env);
  } else if (deps.platform === 'darwin') {
    const bundle = macBundleOf(deps.execPath);
    // The swap helper replaces the bundle by path: refuse a renamed or App Translocation copy.
    if (path.posix.basename(bundle) !== 'YouCoded.app' || bundle.includes('/AppTranslocation/')) facts.installRefused = true;
    facts.needsPassword = !(await deps.canWrite(bundle)) || !(await deps.canWrite(path.posix.dirname(bundle)));
  } else if (deps.platform === 'linux') {
    if (deps.linuxKind === 'pacman-other') {
      // The official .pacman conflicts with `youcoded-bin`, so installing it could only fail.
      facts.installRefused = true;
      facts.noBackgroundDownload = true;
      facts.managedByOtherPackage = true;
    } else if (deps.linuxKind === 'pacman' || deps.linuxKind === 'deb' || deps.linuxKind === 'rpm') {
      facts.needsPassword = true;
    } else if (deps.linuxKind === 'appimage' && deps.env.APPIMAGE) {
      // An AppImage replaces itself with the user's rights, so never needs a password.
      if (!(await deps.probeFolderWritable(path.dirname(deps.env.APPIMAGE)))) {
        facts.installRefused = true;
        facts.noBackgroundDownload = true;
      }
    } else {
      // Tarball or source checkout.
      facts.installRefused = true;
    }
  }
  return facts;
}
