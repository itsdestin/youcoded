// The instant steps that install an update as the app exits, the Mac swap helper, and the attempt record. The exit
// hook runs from will-quit and the watchdog right before app.exit(), so only instant work goes here; a test scans
// `runExitPlan` for anything async.
import fs from 'fs';
import path from 'path';
import { spawn as nodeSpawn } from 'child_process';

/** What the prepare step leaves behind for the exit hook. Names only the paths the hook needs. */
export type ExitPlan =
  | { kind: 'win-nsis'; version: string; installer: string }
  | { kind: 'appimage'; version: string; staged: string; target: string }
  | { kind: 'mac-go'; version: string; goFile: string };

export interface ExitDeps {
  spawn?: typeof nodeSpawn;
  /** update-cache/attempt.json */
  attemptPath: string;
  /** Failed attempts already recorded for this version (carried forward into the new record). */
  failures: number;
  now?: () => number;
  /** app.relaunch(), for the AppImage that has just replaced itself. */
  relaunch: () => void;
  warn?: (msg: string, detail?: unknown) => void;
}

/** Windows NSIS: silent, marked as an update; `--force-run` makes NSIS start the app again (Restart). */
export function nsisArgs(relaunch: boolean): string[] {
  return relaunch ? ['/S', '--updated', '--force-run'] : ['/S', '--updated'];
}

/**
 * SYNCHRONOUS ON PURPOSE: the process is ending (allowlisted in main-blocking-calls). Returns
 * whether the install was handed off.
 */
export function runExitPlan(plan: ExitPlan, relaunch: boolean, deps: ExitDeps): boolean {
  const warn = deps.warn ?? (() => {});
  try {
    // Before the step: the next launch judges success from this file alone.
    fs.writeFileSync(deps.attemptPath, JSON.stringify({ version: plan.version, at: (deps.now ?? Date.now)(), failures: deps.failures }));
  } catch (e) { warn('could not write attempt.json', e); }
  try {
    if (plan.kind === 'win-nsis') {
      const child = (deps.spawn ?? nodeSpawn)(plan.installer, nsisArgs(relaunch), { detached: true, stdio: 'ignore', windowsHide: false });
      // Restart was pressed: if the installer never ran, reopen rather than vanish.
      child.on?.('error', (e: Error) => { warn('installer did not start', e); if (relaunch) deps.relaunch(); });
      child.unref();
      return true;
    }
    if (plan.kind === 'appimage') {
      // Same folder, so one atomic rename; the running process keeps its open file.
      fs.renameSync(plan.staged, plan.target);
      if (relaunch) deps.relaunch();
      return true;
    }
    // The helper (already waiting for our pid) reads this file: its presence is the "go", its text says
    // whether to reopen the app afterwards.
    fs.writeFileSync(plan.goFile, relaunch ? 'relaunch\n' : 'install\n');
    return true;
  } catch (e) {
    warn('exit install step failed', e);
    // Nothing was installed: reopen.
    if (relaunch) { try { deps.relaunch(); } catch { /* the process is exiting anyway */ } }
    return false;
  }
}

// ─── Attempt record (async; startup only) ───────────────────────────────────

/** `seen`: the launch after the attempt already counted its failure (not written by the exit hook). */
export interface AttemptRecord { version: string; at: number; failures: number; seen?: boolean }

export async function readAttempt(attemptPath: string): Promise<AttemptRecord | null> {
  try {
    const raw = JSON.parse(await fs.promises.readFile(attemptPath, 'utf8')) as Record<string, unknown>;
    if (typeof raw.version !== 'string' || !/^[0-9A-Za-z.+-]+$/.test(raw.version)) return null;
    const failures = typeof raw.failures === 'number' && Number.isInteger(raw.failures) && raw.failures >= 0 ? raw.failures : 0;
    return { version: raw.version, at: typeof raw.at === 'number' ? raw.at : 0, failures, seen: raw.seen === true };
  } catch { return null; }
}

// ─── macOS swap helper ──────────────────────────────────────────────────────

/**
 * FIXED script text: paths arrive only as arguments, never built into it. Run as the user or as root (osascript).
 *   $1 app pid  $2 installed bundle  $3 staged bundle  $4 go file  $5 delete when done
 *   $6 'user'|'root'  $7 designated requirement  $8 user's uid
 * Waits for exit; swaps only if the go file exists. Restores old.bak if a swap was interrupted.
 * Security: root mode copies the staged app into its own folder and verifies and installs THAT copy,
 * never a user-writable path. YC_* are test seams (osascript's root shell has a clean environment).
 */
export const MAC_HELPER_SCRIPT = `
pid="$1"; old="$2"; staged="$3"; go="$4"; cleanup="$5"; mode="$6"; req="$7"; uid="$8"
tick="\${YC_SLEEP:-1}"; limit="\${YC_MAX_WAIT:-86400}"
if [ ! -e "$old" ] && [ -d "$old.bak" ]; then
  if [ "$mode" != root ] || \${YC_CODESIGN:-codesign} --verify --deep --strict -R="$req" "$old.bak"; then mv "$old.bak" "$old"; fi
fi
n=0
while kill -0 "$pid" 2>/dev/null; do
  n=$((n + 1))
  # 24 h and the app is still running: give up, and do not leave 180 MB of staging behind (review F10)
  if [ "$n" -gt "$limit" ]; then rm -rf "$cleanup"; rm -f "$go"; exit 0; fi
  sleep "$tick"
done
if [ ! -f "$go" ]; then rm -rf "$cleanup"; exit 0; fi
action=$(head -n 1 "$go")
rm -f "$go"
bak="$old.bak"
work=""
fail() { rm -rf "$cleanup"; if [ -n "$work" ]; then rm -rf "$work"; fi; exit 1; }
[ -d "$staged" ] && [ -d "$old" ] || fail
if [ "$mode" = root ]; then
  if [ -L "$cleanup" ] || [ -L "$staged" ]; then exit 1; fi
  [ "$(ls -dn "$cleanup" | awk '{print $3}')" = "$uid" ] || exit 1
  owner=$(ls -dn "$old" | awk '{print $3":"$4}')
  work=$(mktemp -d "\${YC_ROOT_TMP:-/var/root}/.youcoded-update.XXXXXX") || fail
  chmod 700 "$work" || fail
  \${YC_COPY:-ditto} "$staged" "$work/YouCoded.app" || fail
  staged="$work/YouCoded.app"
  if [ -L "$staged" ] || [ ! -d "$staged" ]; then fail; fi
  \${YC_CHOWN:-chown} -R -h root:wheel "$staged" || fail
  \${YC_CODESIGN:-codesign} --verify --deep --strict -R="$req" "$staged" || fail
fi
rm -rf "$bak"
\${YC_MV:-mv} "$old" "$bak" || fail
if \${YC_MV:-mv} "$staged" "$old"; then
  if [ "$mode" = root ]; then \${YC_CHOWN:-chown} -R -h "$owner" "$old" || true; fi
  rm -rf "$bak"
else
  rm -rf "$old"
  mv "$bak" "$old"
  fail
fi
rm -rf "$cleanup"
if [ -n "$work" ]; then rm -rf "$work"; fi
if [ "$action" = relaunch ]; then
  if [ "$mode" = root ]; then \${YC_LAUNCHCTL:-launchctl} asuser "$uid" \${YC_SUDO:-sudo} -u "#$uid" \${YC_OPEN:-open} "$old"; else \${YC_OPEN:-open} "$old"; fi
fi
exit 0
`;

export interface MacHelperInput {
  pid: number;
  oldBundle: string;
  staged: string;
  mode: 'user' | 'root';
  /** The running app's `designated =>` requirement (root mode checks the staged app against it). */
  requirement?: string;
  uid: number;
}

/** Where the go file lives and what the helper deletes, by where the staged app sits. */
// path.posix: these are macOS paths even when tests run on Windows.
export function macGoPaths(staged: string): { goFile: string; cleanup: string; mode: 'user' | 'root' } {
  // Password case: `<tmp>/youcoded-update-<v>/YouCoded.app` in a mode-700 folder that holds the go file too.
  if (path.posix.basename(staged) === 'YouCoded.app' && path.posix.basename(path.posix.dirname(staged)).startsWith('youcoded-update-')) {
    const folder = path.posix.dirname(staged);
    return { goFile: path.posix.join(folder, 'go'), cleanup: folder, mode: 'root' };
  }
  // Writable case: the go file is a sibling, never INSIDE the bundle (that breaks its seal).
  return { goFile: staged + '.go', cleanup: staged, mode: 'user' };
}

/** `sh -c <script> sh <args…>`: the argv for /bin/sh. */
export function macHelperArgv(i: MacHelperInput): string[] {
  const g = macGoPaths(i.staged);
  return ['-c', MAC_HELPER_SCRIPT, 'sh', String(i.pid), i.oldBundle, i.staged, g.goFile, g.cleanup, i.mode, i.requirement ?? 'none', String(i.uid)];
}

/**
 * One osascript call: the Mac's password box, then the helper as root in the background. Fixed
 * AppleScript; everything else is an argument quoted by `quoted form of`. No argument may be empty
 * or start with "-".
 */
export function macRootStartArgs(i: MacHelperInput): string[] {
  const argv = macHelperArgv({ ...i, mode: 'root' }).slice(1); // [script, 'sh', pid, …]
  const [script, , ...rest] = argv;
  return [
    '-e', 'on run argv',
    // env -i: nothing of this user's environment (PATH above all) reaches the administrator's shell.
    '-e', 'set cmd to "/usr/bin/env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin /bin/sh -c " & quoted form of (item 1 of argv) & " sh"',
    '-e', 'repeat with i from 2 to (count of argv)',
    '-e', 'set cmd to cmd & " " & quoted form of (item i of argv)',
    '-e', 'end repeat',
    '-e', 'do shell script (cmd & " >/dev/null 2>&1 &") with administrator privileges',
    '-e', 'end run',
    script, ...rest,
  ];
}
