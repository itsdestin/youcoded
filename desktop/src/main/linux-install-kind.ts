// How this Linux copy was installed, so the updater downloads something that can apply.
// Asks which package manager OWNS process.execPath: /etc/os-release names the distro,
// not how this copy got here.
import { spawn, spawnSync } from 'child_process';
import fs from 'fs';

export type LinuxInstallKind =
  | 'appimage'  // running from an AppImage — can self-replace
  | 'pacman'    // the official Arch package (`youcoded`), installed to /opt
  | 'pacman-other' // pacman owns the binary but it is NOT the official package (e.g. AUR `youcoded-bin`)
  | 'deb'       // Debian/Ubuntu package
  | 'rpm'       // Fedora/openSUSE package
  | 'unknown';  // dev checkout, tarball, Nix, a container… treat as portable

/** The package managers we can ask "do you own this file?", in query order. */
const OWNERS: ReadonlyArray<{ kind: LinuxInstallKind; cmd: string; args: (p: string) => string[] }> = [
  { kind: 'pacman', cmd: 'pacman', args: (p) => ['-Qoq', p] },
  { kind: 'deb', cmd: 'dpkg', args: (p) => ['-S', p] },
  { kind: 'rpm', cmd: 'rpm', args: (p) => ['-qf', p] },
];

export interface LinuxInstallKindDeps {
  platform?: NodeJS.Platform;
  execPath?: string;
  envAppImage?: string;
  exists?: (p: string) => boolean;
  /** Returns the child's exit status; null/non-zero both mean "not this one". A package manager
   *  may instead answer `{ status, stdout }` so the owning package's name can be read. */
  run?: (cmd: string, args: string[]) => RunResult | number | null;
}

/** What a package-manager query reports: exit status plus what it printed. */
export interface RunResult { status: number | null; stdout: string }
const asResult = (r: RunResult | number | null): RunResult =>
  r !== null && typeof r === 'object' ? r : { status: r, stdout: '' };

/** The name separates `youcoded` from `youcoded-bin` (AUR), which the official .pacman cannot
 *  update. `-q` prints only the name, so no translated text to parse. Unreadable → 'pacman'. */
function classify(kind: LinuxInstallKind, out: RunResult): LinuxInstallKind {
  if (kind !== 'pacman') return kind;
  const name = out.stdout.trim().split(/\r?\n/)[0]?.trim().split(/\s+/)[0] ?? '';
  return name && name !== 'youcoded' ? 'pacman-other' : 'pacman';
}

function defaultRun(cmd: string, args: string[]): RunResult | null {
  // A missing package manager reports `error`, not a status; both mean "not the owner".
  const res = spawnSync(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000, encoding: 'utf8' });
  if (res.error) return null;
  return { status: res.status, stdout: res.stdout ?? '' };
}

export function detectLinuxInstallKind(deps: LinuxInstallKindDeps = {}): LinuxInstallKind {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'linux') return 'unknown';

  const exists = deps.exists ?? ((p: string) => fs.existsSync(p));
  // Checked first: the only case that can update in place.
  const appImage = deps.envAppImage ?? process.env.APPIMAGE;
  if (appImage && exists(appImage)) return 'appimage';

  const run = deps.run ?? defaultRun;
  const execPath = deps.execPath ?? process.execPath;
  for (const owner of OWNERS) {
    const out = asResult(run(owner.cmd, owner.args(execPath)));
    if (out.status === 0) return classify(owner.kind, out);
  }
  return 'unknown';
}

// Async so detection does not freeze the main process (spawnSync: ~170 ms, up to 2 s per
// manager). The update check awaits primeLinuxInstallKind(); the sync path is a fallback.
function defaultRunAsync(cmd: string, args: string[]): Promise<RunResult | null> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try { child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'] }); } catch { resolve(null); return; }
    let stdout = '';
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (d: string) => { if (stdout.length < 4096) stdout += d; });
    // Same 2 s budget as defaultRun; a killed child's null status means "not the owner".
    const timer = setTimeout(() => child.kill(), 2000);
    child.on('error', () => { clearTimeout(timer); resolve(null); });
    // 'close' (not 'exit'): stdout is fully read by then.
    child.on('close', (code) => { clearTimeout(timer); resolve({ status: code, stdout }); });
  });
}

export async function detectLinuxInstallKindAsync(
  deps: Omit<LinuxInstallKindDeps, 'run' | 'exists'> & {
    exists?: (p: string) => boolean | Promise<boolean>;
    run?: (cmd: string, args: string[]) => Promise<RunResult | number | null>;
  } = {},
): Promise<LinuxInstallKind> {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'linux') return 'unknown';
  const exists = deps.exists ?? ((p: string) => fs.promises.access(p).then(() => true, () => false));
  const appImage = deps.envAppImage ?? process.env.APPIMAGE;
  if (appImage && (await exists(appImage))) return 'appimage';
  const run = deps.run ?? defaultRunAsync;
  const execPath = deps.execPath ?? process.execPath;
  // In order, one at a time — same precedence as the sync version.
  for (const owner of OWNERS) {
    const out = asResult(await run(owner.cmd, owner.args(execPath)));
    if (out.status === 0) return classify(owner.kind, out);
  }
  return 'unknown';
}

let cached: LinuxInstallKind | undefined;
let priming: Promise<LinuxInstallKind> | undefined;

/** Works the answer out without blocking and caches it; safe to call repeatedly. */
export function primeLinuxInstallKind(): Promise<LinuxInstallKind> {
  priming ??= detectLinuxInstallKindAsync().then((k) => (cached ??= k), () => (cached ??= 'unknown'));
  return priming;
}

/** Cached: cannot change while the app runs. */
export function linuxInstallKind(): LinuxInstallKind {
  cached ??= detectLinuxInstallKind();
  return cached;
}
