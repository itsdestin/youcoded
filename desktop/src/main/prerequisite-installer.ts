import { claudeBox } from './claude-box';
import { isTestCopy, REFUSED_INSTALL } from './test-copy';
import { execFile, execSync, spawn, ExecFileOptions, type ChildProcess } from 'child_process';
import { promisify } from 'util';
import os from 'os';
import path from 'path';
import fs from 'fs';
import https from 'https';
import { log } from './logger';
import { withoutInheritedSession } from './inherited-session-env';
import { sha256Hex } from './file-digest';
import { gitWouldOpenInstallWindow, noGitError } from './git/mac-git-stub';
import { findAdminProgram, PKEXEC } from './admin-program';
import { checkInternet } from './network-check';

// Strips ANSI escapes so the login URL regex survives the CLI's styled PTY output.
function stripAnsi(s: string): string {
  return s
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '');
}

const execFileAsync = promisify(execFile);

// `which` is optional; fall back to the bare command name.
let whichSync: ((cmd: string) => string) | null = null;
try { const w = require('which'); whichSync = w.sync; } catch { /* noop */ }

/** WHY: Windows refuses to spawn `.cmd`/`.bat` without `shell: true` ("spawn EINVAL"). Shell only for those;
 * everything else keeps the no-injection guarantee. Args must hold no cmd.exe metacharacters (& | > < ^ %). */
export function shouldUseShell(cmd: string, platform: NodeJS.Platform): boolean {
  return platform === 'win32' && /\.(cmd|bat)$/i.test(cmd);
}

/** cmd.exe splits an unquoted path at its spaces, so a shelled command is quoted. */
export function commandForExec(cmd: string, platform: NodeJS.Platform): { file: string; shell: boolean } {
  const shell = shouldUseShell(cmd, platform);
  return { file: shell ? `"${cmd}"` : cmd, shell };
}

export function runCommand(
  cmd: string,
  args: string[] = [],
  opts: ExecFileOptions = {},
): Promise<{ stdout: string; stderr: string }> {
  const { file, shell } = commandForExec(cmd, process.platform);
  // We never pass `encoding: 'buffer'`, so stdout/stderr are strings.
  return execFileAsync(file, args, { ...opts, shell }) as Promise<{
    stdout: string;
    stderr: string;
  }>;
}


export interface DetectionResult {
  installed: boolean;
  version?: string;
  path?: string;
  error?: string;
}

// Node and gh are unpacked into a user-writable folder (macOS + Linux): Node's macOS .pkg and Linux
// package managers need admin, so this way there is no password prompt and no package manager.

// WHY 22: it still runs on macOS 11+ (Node 24 needs macOS 13.5, which would strand older Macs).
const NODE_VERSION = 'v22.24.0';
// From https://nodejs.org/dist/<NODE_VERSION>/SHASUMS256.txt — bump together.
const NODE_WIN_SHA256 = {
  x64: '4263b6f719b291ceec663d4416100e745429f3981e76eb97d362409e635e3366',
  arm64: '05f458a6f16a9f035b1ee8e007416892b081fc3e3ce89f8f60feba99a8efae61',
} as const;
// Checked before unpacking: this becomes the Node every Claude Code session runs.
const NODE_TARBALL_SHA256: Record<string, string> = {
  'darwin-arm64': '3c50870c74752340f1413be9b5005f1b1d71dbbe8e1a890a9425568614a75b5b',
  'darwin-x64': 'c31d8e8e0312aa534472f9bbc08745cc00df11ec32038a29a52c34a486478741',
  'linux-arm64': 'c43161714546e5d65752727747aa2cec49248b03429bc26d406a8c1b097cee85',
  'linux-x64': '041b90ba23e6cdf953295aa9eb437e4eba1e161eb492d52b63c1860ae428a463',
};
// Pinned, not "latest": the version is part of the asset filename, and resolving it at runtime
// would depend on the GitHub API. The release must publish macOS .zip and Linux .tar.gz assets.
const GH_VERSION = '2.103.3';
// Checked before unpacking. From gh_<ver>_checksums.txt on the release; bump with GH_VERSION.
// Archives must keep the gh_<ver>_<plat>_<arch>/bin/gh layout.
export const GH_ARCHIVE_SHA256: Record<string, string> = {
  'gh_2.103.3_linux_amd64.tar.gz': '4c806978ffce1cec70853302a56d70ac6da4f19bae7adca4e1a8ab00633dd91d',
  'gh_2.103.3_linux_arm64.tar.gz': 'ee32df2323c8847f5fac6cb6b4b69ca75828e9329a8f22f677021f7b3306ce63',
  'gh_2.103.3_macOS_amd64.zip': 'a2f86418f4350ae6e9ec60d5000bdf7665728436946a97fc27fe50e6ae752682',
  'gh_2.103.3_macOS_arm64.zip': 'd700207eae9ae98fe2b89535c2c087c07823d4628c56364695a5a07ef311c062',
};
// rclone (Google Drive backup) on Mac and Linux. Checked before unpacking; bump both together, from the
// release's SHA256SUMS. scripts/security-watch.mjs reads RCLONE_VERSION.
export const RCLONE_VERSION = '1.76.1';
export const RCLONE_ARCHIVE_SHA256: Record<string, string> = {
  'rclone-v1.76.1-linux-amd64.zip': '76e009a1d5d9325eeec3f9e0f6140c48f7b06a8cc66cec4d8ce8f1024ffa6c31',
  'rclone-v1.76.1-linux-arm64.zip': '3eef4b7ed3f71f9d8c37ab63939caafb35f61441819bb91c53b4ce5c1181c698',
  'rclone-v1.76.1-osx-amd64.zip': 'e87e6578a46f1f4fc6c47f06cc998b738c6ef4499ead8409f1a85fef63386213',
  'rclone-v1.76.1-osx-arm64.zip': 'f8a11796fca19cf93e8f2ea9975c63ce976b48975af3f3ccf734441479eac292',
};
const PATH_MARKER = '# Added by YouCoded first-run installer';

/** Root for user-local tools (macOS: ~/Library/..., otherwise ~/.youcoded). */
function youcodedDataDir(): string {
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'YouCoded');
  }
  return path.join(os.homedir(), '.youcoded');
}

function userLocalNodeDir(): string {
  return path.join(youcodedDataDir(), 'node');
}

/** Bin dir for single-binary tools (`gh`). NOT the Node bin dir: a Node reinstall unpacks
 *  over that folder and would clobber anything else there. */
export function userLocalToolsBinDir(): string {
  return path.join(youcodedDataDir(), 'bin');
}

// Portable Git (Windows): winget's install raises UAC prompts and fails without App Installer.
// PortableGit, not MinGit: MinGit has no bin\bash.exe, which Claude Code and our command tool need.
// Version, tag and both SHA-256s come from the same git-for-windows release.

// The fourth version number is Git for Windows' respin (tag .windows.N), part of the file name.
// Keep `version` on the line right after the brace: scripts/security-watch.mjs reads it there.
const PORTABLE_GIT = {
  version: '2.56.1.2',
  tag: 'v2.56.1.windows.2',
  sha256: {
    x64: '61c3b2828a05e801c8b0f70abfd6df3d8af8c25dfd117d96aadb28f6f326f391',
    arm64: '6f417e0941afd7fb2db81ffea2984bb77b8df23e595cb183bc38fb3b6d43e30e',
  },
} as const;

/** NOT under %LOCALAPPDATA%\youcoded: that is the app's install folder, wiped on reinstall. */
function portableGitDir(): string {
  return path.join(os.homedir(), '.youcoded', 'git');
}

/** Puts unpacked portable Git and Node on PATH and points Claude Code at Git's bash.exe.
 *  Runs at launch and after every registry PATH rebuild (refreshPath), which would drop them. */
export function applyWindowsUserToolsToEnv(): void {
  if (process.platform !== 'win32') return;
  if (fs.existsSync(path.join(userLocalNodeDir(), 'node.exe'))) {
    prependToProcessPath(userLocalNodeDir());
  }
  const dir = portableGitDir();
  if (!fs.existsSync(path.join(dir, 'cmd', 'git.exe'))) return;
  prependToProcessPath(path.join(dir, 'cmd'));
  const bash = path.join(dir, 'bin', 'bash.exe');
  // Claude Code's setting for where Git Bash is. Never override the user's own value.
  if (!process.env.CLAUDE_CODE_GIT_BASH_PATH && fs.existsSync(bash)) {
    process.env.CLAUDE_CODE_GIT_BASH_PATH = bash;
  }
}

/** Async: the install paths run while the app is in use. */
async function pathExists(p: string): Promise<boolean> {
  try { await fs.promises.access(p); return true; } catch { return false; }
}

async function installPortableGit(): Promise<void> {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const assetArch = arch === 'arm64' ? 'arm64' : '64-bit';
  const name = `PortableGit-${PORTABLE_GIT.version}-${assetArch}.7z.exe`;
  const tmp = path.join(os.tmpdir(), name);
  await downloadFile(
    `https://github.com/git-for-windows/git/releases/download/${PORTABLE_GIT.tag}/${name}`,
    tmp,
  );
  try {
    // We are about to RUN this file: refuse a swapped or corrupted download.
    const actual = await sha256Hex(tmp);
    if (actual !== PORTABLE_GIT.sha256[arch]) {
      throw new Error('The Git download arrived damaged or changed, so it was not used. Check your connection and try again.');
    }
    const dir = portableGitDir();
    const parent = path.dirname(dir);
    await fs.promises.mkdir(parent, { recursive: true });
    // 7-Zip self-extractor. WHY a relative -ogit with cwd = parent: a home folder with a space
    // would need quoting inside the switch, which its argument parser may not honour.
    await runCommand(tmp, [`-o${path.basename(dir)}`, '-y'], { cwd: parent, timeout: 600_000 });
    // The extractor normally runs post-install.bat, which deletes itself. If it is still there,
    // run it; git works without it.
    if (await pathExists(path.join(dir, 'post-install.bat'))) {
      try {
        await runCommand('cmd.exe', ['/d', '/c', 'post-install.bat'], { cwd: dir, timeout: 300_000 });
      } catch (err) {
        log('WARN', 'prereq', 'Portable Git post-install script failed', { error: String(err) });
      }
    }
  } finally {
    fs.unlink(tmp, () => {});
  }
  applyWindowsUserToolsToEnv();
}

/** First match wins; `test` is the program that picks the row, run by that full path (admin-program.ts). */
const LINUX_GIT_INSTALLERS: ReadonlyArray<{ test: string; args: string[]; manual: string }> = [
  // WHY the lock timeout: a new Ubuntu runs its own updates at first boot and would fail this at once.
  { test: '/usr/bin/apt-get', args: ['apt-get', 'install', '-y', '-o', 'DPkg::Lock::Timeout=120', 'git'], manual: 'sudo apt install git' },
  { test: '/usr/bin/dnf', args: ['dnf', 'install', '-y', 'git'], manual: 'sudo dnf install git' },
  { test: '/usr/bin/pacman', args: ['pacman', '-S', '--noconfirm', '--needed', 'git'], manual: 'sudo pacman -S git' },
  { test: '/usr/bin/zypper', args: ['zypper', '--non-interactive', 'install', 'git'], manual: 'sudo zypper install git' },
];

/** Installs Git through the desktop's password dialog (pkexec), so no terminal is needed.
 *  Returns null on success, otherwise the message to show. */
async function installGitLinux(): Promise<string | null> {
  const manualAll =
    'Install Git with your distribution\'s package manager, then click Try again:\n' +
    '  Debian / Ubuntu:  sudo apt install git\n' +
    '  Fedora / RHEL:    sudo dnf install git\n' +
    '  Arch:             sudo pacman -S git';
  let spec: (typeof LINUX_GIT_INSTALLERS)[number] | undefined;
  let program: string | null = null;
  for (const s of LINUX_GIT_INSTALLERS) {
    program = await findAdminProgram([s.test]);
    if (program) { spec = s; break; }
  }
  if (!spec || !program || !(await pathExists(PKEXEC))) return manualAll;
  try {
    // Ten minutes: a person has to answer the password dialog.
    await runCommand(PKEXEC, [program, ...spec.args.slice(1)], { timeout: 600_000 });
    return null;
  } catch (err) {
    // 126 = dialog dismissed or refused; anything else = the install failed.
    const code = (err as { code?: unknown }).code;
    log('WARN', 'prereq', 'pkexec Git install did not complete', { code, error: String(err) });
    return code === 126
      ? `Git wasn't installed because the password window was closed. Click Try again, or run:\n  ${spec.manual}`
      : `Git couldn't be installed automatically. Run this in a terminal, then click Try again:\n  ${spec.manual}`;
  }
}

/** Holds node, npm, npx. */
function userLocalNodeBinDir(): string {
  return path.join(userLocalNodeDir(), 'bin');
}

/** Puts `dir` FIRST, moving it if it is already listed: a PATH rebuilt from the registry can leave an older
 *  system Node ahead of the one just installed. */
function prependToProcessPath(dir: string): void {
  const sep = process.platform === 'win32' ? ';' : ':';
  const current = process.env.PATH ?? '';
  const rest = current.split(sep).filter((entry) => entry !== dir);
  process.env.PATH = [dir, ...rest].join(sep);
}

/** Idempotently appends a PATH line to shell profiles for future shells. Best-effort per file. */
export function persistPathToShellProfiles(dir: string): void {
  if (process.platform === 'win32') return;
  const home = os.homedir();
  const bashLine = `export PATH="${dir}:$PATH"`;

  // fish does not understand `export PATH=...`. Its config is touched only if fish looks like
  // the user's shell.
  const fishConfig = path.join(home, '.config', 'fish', 'config.fish');
  const usesFish =
    (process.env.SHELL ?? '').endsWith('/fish') || fs.existsSync(fishConfig);

  // WHY: creating ~/.bash_profile or ~/.bash_login makes login bash stop reading ~/.profile, so bash
  // files are appended only if they exist (else ~/.profile). zsh never reads ~/.profile: ~/.zshrc
  // is created for zsh users.
  const h = (n: string) => path.join(home, n);
  const usesZsh = process.platform === 'darwin' || (process.env.SHELL ?? '').endsWith('/zsh');
  const bashLoginFile = ['.bash_profile', '.bash_login', '.profile'].map(h).find((f) => fs.existsSync(f));
  const targets: Array<{ file: string; line: string }> = [];
  if (usesZsh || fs.existsSync(h('.zshrc'))) targets.push({ file: h('.zshrc'), line: bashLine });
  targets.push({ file: bashLoginFile ?? h('.profile'), line: bashLine });
  if (fs.existsSync(h('.bashrc'))) targets.push({ file: h('.bashrc'), line: bashLine });
  if (usesFish) {
    targets.push({ file: fishConfig, line: `set -gx PATH "${dir}" $PATH` });
  }

  for (const { file, line } of targets) {
    try {
      let existing = '';
      try { existing = fs.readFileSync(file, 'utf8'); } catch { /* file doesn't exist — that's fine */ }
      // Skip only if THIS folder's line is there: the marker is shared by every folder we add.
      if (existing.includes(line)) continue;
      // mkdir: a fish user may have no ~/.config/fish/ yet.
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, `\n${PATH_MARKER}\n${line}\n`, 'utf8');
      log('INFO', 'prereq', `Added Node bin to PATH in ${path.basename(file)}`);
    } catch (err) {
      log('WARN', 'prereq', `Could not update ${file}`, { error: String(err) });
    }
  }
}


/** Absolute System32 path: the app's own PATH may be stale or broken. */
// Returned QUOTED (it goes into an execSync string that cmd.exe parses), unlike getPowerShellPath.
export function getRegPath(): string {
  const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const regPath = path.join(systemRoot, 'System32', 'reg.exe');
  return fs.existsSync(regPath) ? `"${regPath}"` : 'reg';
}

/** Absolute path, because the app's PATH may be stale. MUST be UNQUOTED: it goes to execFile,
 *  where quotes become part of the filename (ENOENT). */
export function getPowerShellPath(): string {
  const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const psPath = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return fs.existsSync(psPath) ? psPath : 'powershell';
}

/** Where the native installer puts `claude`. A running app keeps its launch-time PATH, so without
 *  this fallback a fresh install reads as not installed until restart. */
function claudeInstallPath(): string {
  const home = os.homedir();
  return process.platform === 'win32'
    ? path.join(home, '.local', 'bin', 'claude.exe')
    : path.join(home, '.local', 'bin', 'claude');
}

/** `claude` on PATH, else the native install path: Claude Code is installed by this running
 *  process, then spawned at once for the login. */
function resolveClaudeCommand(): string {
  const onPath = resolveCommand('claude');
  if (onPath !== 'claude') return onPath;
  const installed = claudeInstallPath();
  return fs.existsSync(installed) ? installed : onPath;
}

/** A look at PATH and the install folder only, cheap enough for every chat start. With nothing to search PATH with,
 *  it cannot say "missing". */
function claudeCommandPresent(): boolean {
  return !!claudeBox() || !whichSync || resolveClaudeCommand() !== 'claude';
}

/** For a chat about to start: installs Claude Code if it is missing. null, else the sentence to show. */
export async function claudeRefusal(present: () => boolean = claudeCommandPresent, install: typeof installClaude = installClaude, online: () => Promise<boolean> = checkInternet): Promise<string | null> {
  if (present()) return null;
  // Said first: offline, the reason is not something Settings would explain any better.
  if (!(await online())) return "Claude Code isn't installed and there's no internet connection. Connect, then try again.";
  if ((await install()).success) return null;
  return "Claude Code couldn't be installed. Install it from Settings to see why.";
}

/** Where the bootstrap downloads the binary before installing. */
function claudeDownloadsDir(): string {
  return path.join(os.homedir(), '.claude', 'downloads');
}

/** Windows file-in-use errors on the download (second install attempt, leftover partial,
 *  antivirus scan). Usually transient, so installClaude() retries. */
export function isFileLockError(msg: string): boolean {
  return /being used by another process|cannot access the file|sharing violation|lock violation|EBUSY|ERROR_SHARING_VIOLATION/i.test(
    msg,
  );
}

/** Executable not found: Node sets the STRING code 'ENOENT'; a process that ran and failed has a
 *  numeric code. */
export function isSpawnEnoent(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Removes leftover downloads from a failed attempt: the bootstrap overwrites blindly, so a
 *  locked partial would collide. Never throws. */
function cleanStaleClaudeDownloads(): void {
  try {
    const dir = claudeDownloadsDir();
    for (const name of fs.readdirSync(dir)) {
      if (/^claude-.*\.exe$/i.test(name) || /^claude-/i.test(name)) {
        try { fs.rmSync(path.join(dir, name), { force: true }); } catch { /* still locked — let retry handle it */ }
      }
    }
  } catch { /* dir doesn't exist yet — nothing to clean */ }
}

/** The PATH refreshPath() installs. `reg query` leaves %VARS% unexpanded and Windows won't expand
 * them when searching, which drops System32. Current-only entries are kept (ones the registry
 * doesn't list), after the registry's so new tools win. */
export function buildRefreshedPath(
  userPath: string,
  systemPath: string,
  currentPath: string,
  env: NodeJS.ProcessEnv,
): string {
  // Windows variable names are case-insensitive; a plain env object is not.
  const lookup = (name: string): string | undefined => {
    if (env[name] !== undefined) return env[name];
    const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
    return key ? env[key] : undefined;
  };
  // An unknown %NAME% is left as written, which is what Windows itself does.
  const expand = (entry: string) => entry.replace(/%([^%;]+)%/g, (m, name: string) => lookup(name) ?? m);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [userPath, systemPath, currentPath].join(';').split(';')) {
    const entry = expand(raw.trim());
    if (!entry) continue;
    const key = entry.replace(/[\\/]+$/, '').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out.join(';');
}

/** Windows only: rebuild PATH from the registry so fresh installs are visible without a restart.
 *  execSync is safe here: fixed query strings, no user input. */
export function refreshPath(): void {
  if (process.platform !== 'win32') return;

  try {
    const reg = getRegPath();
    const userPath = execSync(
      `${reg} query "HKCU\\Environment" /v Path`,
      { encoding: 'utf8' },
    )
      .split('\n')
      .find((l) => l.includes('REG_'))
      ?.replace(/.*REG_(EXPAND_)?SZ\s+/i, '')
      .trim() ?? '';

    const systemPath = execSync(
      `${reg} query "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment" /v Path`,
      { encoding: 'utf8' },
    )
      .split('\n')
      .find((l) => l.includes('REG_'))
      ?.replace(/.*REG_(EXPAND_)?SZ\s+/i, '')
      .trim() ?? '';

    process.env.PATH = buildRefreshedPath(userPath, systemPath, process.env.PATH ?? '', process.env);
    // The Claude installer does not always register %USERPROFILE%\.local\bin on PATH, so re-add it
    // or detection and session launch cannot find claude.exe.
    prependToProcessPath(path.dirname(claudeInstallPath()));
    applyWindowsUserToolsToEnv();
    log('INFO', 'prereq', 'PATH refreshed from registry');
  } catch (err) {
    log('WARN', 'prereq', 'Failed to refresh PATH from registry', {
      error: String(err),
    });
  }
}

export function resolveCommand(cmd: string): string {
  if (whichSync) {
    try {
      return whichSync(cmd);
    } catch { /* not found */ }
  }
  return cmd;
}

/** A dropped or stalled connection, or a server's passing 5xx, is tried again; a refusal or a full disk is not. */
export async function downloadFile(url: string, dest: string, retryDelaysMs: readonly number[] = [1000, 3000]): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try { return await downloadOnce(url, dest); }
    catch (err) {
      const e = err as NodeJS.ErrnoException;
      const final = /^HTTP [1-4]|Too many redirects/.test(e.message) || ['ENOSPC', 'EACCES', 'EPERM', 'EROFS'].includes(e.code ?? '');
      if (final || attempt >= retryDelaysMs.length) throw err;
      log('WARN', 'prereq', 'Download failed, trying again', { url, attempt: attempt + 1, error: e.message });
      await new Promise((r) => setTimeout(r, retryDelaysMs[attempt]));
    }
  }
}

// Follows redirects.
function downloadOnce(url: string, dest: string): Promise<void> {
  // Give up if the connection goes quiet this long.
  const STALL_MS = 60_000;
  const MAX_REDIRECTS = 5;
  return new Promise((resolve, reject) => {
    let settled = false;
    // Every failure ends here: remove the half-written file, settle exactly once.
    let current: fs.WriteStream | undefined; // the open download file, so a late request error (a stall mid-body) cleans it up the same way
    const fail = (err: Error, file: fs.WriteStream | undefined = current) => {
      if (settled) return;
      settled = true;
      // Unlink only after 'close': a write stream opens asynchronously, so an early unlink can run
      // before the open, which then recreates the half-written file.
      if (file && !file.closed) { file.once('close', () => fs.unlink(dest, () => {})); file.destroy(); }
      else fs.unlink(dest, () => {}); // best-effort cleanup
      reject(err);
    };
    const request = (targetUrl: string, hops: number) => {
      let req: ReturnType<typeof https.get>;
      try {
        req = https.get(targetUrl, { timeout: STALL_MS }, (res) => {
          const code = res.statusCode;
          if ((code === 301 || code === 302 || code === 307 || code === 308) && res.headers.location) {
            res.resume(); // drop the redirect body
            if (hops >= MAX_REDIRECTS) {
              fail(new Error(`Too many redirects downloading ${url}`));
              return;
            }
            let next: string;
            try {
              // A relative Location would make https.get throw inside this callback.
              next = new URL(res.headers.location, targetUrl).toString();
            } catch (err) {
              fail(err as Error);
              return;
            }
            request(next, hops + 1);
            return;
          }

          if (code !== 200) {
            res.resume();
            fail(new Error(`HTTP ${code} downloading ${targetUrl}`));
            return;
          }

          const file = fs.createWriteStream(dest);
          current = file;
          // A mid-download reset is emitted on the response; unhandled, it crashes the main process.
          res.on('error', (err) => fail(err, file));
          res.on('aborted', () => fail(new Error('Download connection was interrupted'), file));
          res.pipe(file);
          file.on('finish', () => {
            file.close(() => {
              if (settled) return;
              settled = true;
              resolve();
            });
          });
          file.on('error', (err) => fail(err));
        });
      } catch (err) {
        fail(err as Error);
        return;
      }
      // Idle timeout covers stalls before and during the body.
      req.on('timeout', () => req.destroy(new Error(`Download stalled: ${targetUrl}`)));
      req.on('error', fail);
    };

    request(url, 0);
  });
}


/** Detect Node.js >= 18. */
export async function detectNode(): Promise<DetectionResult> {
  try {
    const nodePath = resolveCommand('node');
    const { stdout } = await runCommand(nodePath, ['--version']);
    const version = stdout.trim(); // e.g. "v20.19.0"
    const major = parseInt(version.replace(/^v/, ''), 10);

    if (major < 18) {
      return {
        installed: false,
        version,
        path: nodePath,
        error: `Node.js ${version} is too old (need >= 18)`,
      };
    }

    log('INFO', 'prereq', `Node.js detected: ${version}`);
    return { installed: true, version, path: nodePath };
  } catch (err) {
    return { installed: false, error: String(err) };
  }
}

export async function detectGit(): Promise<DetectionResult> {
  try {
    if (await gitWouldOpenInstallWindow()) throw noGitError();
    const gitPath = resolveCommand('git');
    const { stdout } = await runCommand(gitPath, ['--version']);
    const version = stdout.trim();
    log('INFO', 'prereq', `Git detected: ${version}`);
    return { installed: true, version, path: gitPath };
  } catch (err) {
    return { installed: false, error: String(err) };
  }
}

export async function detectClaude(): Promise<DetectionResult> {
  // On an iPhone, Claude Code lives in the box (claude-box.ts): ask it there.
  const box = claudeBox();
  if (box) {
    try {
      const version = (await box.runClaude(['--version'])).stdout.trim();
      return { installed: true, version, path: 'claude' };
    } catch (err) { return { installed: false, error: String(err) }; }
  }
  // PATH first, then the native installer's path (see claudeInstallPath).
  const candidates = [resolveCommand('claude')];
  const absolute = claudeInstallPath();
  if (!candidates.includes(absolute) && fs.existsSync(absolute)) {
    candidates.push(absolute);
  }

  let lastErr = 'claude not found';
  for (const claudePath of candidates) {
    try {
      const { stdout } = await runCommand(claudePath, ['--version']);
      const version = stdout.trim();
      log('INFO', 'prereq', `Claude Code detected: ${version}`, { path: claudePath });
      return { installed: true, version, path: claudePath };
    } catch (err) {
      lastErr = String(err);
    }
  }
  return { installed: false, error: lastErr };
}

export async function detectAuth(): Promise<DetectionResult> {
  try {
    const box = claudeBox();
    const { stdout } = box ? await box.runClaude(['auth', 'status']) : await runCommand(resolveClaudeCommand(), ['auth', 'status']);
    // Prints JSON either way; older CLIs exit 0 when logged out, newer exit 1 (see the catch).
    const parsed = JSON.parse(stdout.trim());
    if (parsed.loggedIn === true) {
      log('INFO', 'prereq', 'Auth status: authenticated', { email: parsed.email });
      return { installed: true, version: parsed.email || 'authenticated' };
    }
    return { installed: false, error: 'Not logged in' };
  } catch (err) {
    // Logged out with exit 1: the JSON rides on the error. Don't surface "Command failed".
    const out = (err as { stdout?: unknown } | null)?.stdout;
    if (typeof out === 'string') {
      try { if (JSON.parse(out.trim()).loggedIn === false) return { installed: false, error: 'Not logged in' }; } catch { /* not JSON: fall through */ }
    }
    return { installed: false, error: String(err) };
  }
}

/** winget is an App Execution Alias that may be missing or disabled by policy; check up front
 *  to give an actionable message instead of "spawn ENOENT". */
export async function detectWinget(): Promise<DetectionResult> {
  if (process.platform !== 'win32') {
    return { installed: true };
  }
  try {
    const wingetPath = resolveCommand('winget');
    // Run it: resolving the name does not prove the alias works.
    const { stdout } = await runCommand(wingetPath, ['--version']);
    const version = stdout.trim();
    log('INFO', 'prereq', `winget detected: ${version}`);
    return { installed: true, version, path: wingetPath };
  } catch (err) {
    log('WARN', 'prereq', 'winget detection failed', { error: String(err) });
    return {
      installed: false,
      error:
        'winget (App Installer) is missing, disabled, or not on your system PATH. ' +
        'Please install App Installer from the Microsoft Store (https://aka.ms/getwinget) ' +
        'or enable it in Windows Settings / Policy, then try again.',
    };
  }
}


/** Alpine etc. The nodejs.org tarballs are glibc-linked and will not run there.
 *  musl ships /lib/ld-musl-<arch>.so.1. */
function isMuslLinux(): boolean {
  if (process.platform !== 'linux') return false;
  try {
    return fs.readdirSync('/lib').some((f) => f.startsWith('ld-musl-'));
  } catch {
    return false;
  }
}

export async function installNode(): Promise<{ success: boolean; error?: string }> {
  if (isTestCopy()) return { success: false, error: REFUSED_INSTALL };
  try {
    log('INFO', 'prereq', 'Installing Node.js...');

    if (process.platform === 'win32') {
      // The official zip, not winget: winget installs system-wide (admin prompts) and fails on PCs
      // without App Installer.
      const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
      const zipName = `node-${NODE_VERSION}-win-${arch}.zip`;
      const tmpZip = path.join(os.tmpdir(), zipName);
      await downloadFile(`https://nodejs.org/dist/${NODE_VERSION}/${zipName}`, tmpZip);
      try {
        if ((await sha256Hex(tmpZip)) !== NODE_WIN_SHA256[arch]) {
          throw new Error('The Node.js download arrived damaged or changed, so it was not used. Check your connection and try again.');
        }
        const installDir = userLocalNodeDir();
        await fs.promises.mkdir(installDir, { recursive: true });
        // Windows 10+ tar.exe reads zips. --strip-components=1 puts node.exe directly in installDir.
        const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
        await runCommand(path.join(systemRoot, 'System32', 'tar.exe'), [
          '-xf', tmpZip, '-C', installDir, '--strip-components=1',
        ], { timeout: 300000 });
      } finally {
        fs.unlink(tmpZip, () => {});
      }
      applyWindowsUserToolsToEnv();
    } else if (process.platform === 'darwin' || process.platform === 'linux') {
      // Check musl up front: the tarball would "install" and then fail with "not found after install".
      if (isMuslLinux()) {
        return {
          success: false,
          error:
            'This looks like a type of Linux (such as Alpine) that the ' +
            'bundled Node.js installer does not support. Install Node with your ' +
            'package manager, then click Try again:\n' +
            '  Alpine:  sudo apk add nodejs npm',
        };
      }

      // User-local tarball: no sudo, no admin prompt. `process.platform` is also Node's token in the
      // tarball name.
      const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
      const tarName = `node-${NODE_VERSION}-${process.platform}-${arch}.tar.gz`;
      const tmpTar = path.join(os.tmpdir(), tarName);
      await downloadFile(
        `https://nodejs.org/dist/${NODE_VERSION}/${tarName}`,
        tmpTar,
      );
      if ((await sha256Hex(tmpTar)) !== NODE_TARBALL_SHA256[`${process.platform}-${arch}`]) {
        fs.unlink(tmpTar, () => {});
        return { success: false, error: 'The Node.js download arrived damaged or changed, so it was not used. Check your connection and try again.' };
      }

      const installDir = userLocalNodeDir();
      fs.mkdirSync(installDir, { recursive: true });
      // Peel the top-level folder so bin/ lib/ land directly in installDir.
      await runCommand('tar', [
        '-xzf', tmpTar,
        '-C', installDir,
        '--strip-components=1',
      ], { timeout: 300000 });
      fs.unlink(tmpTar, () => {});

      // This process and future shells.
      prependToProcessPath(userLocalNodeBinDir());
      persistPathToShellProfiles(userLocalNodeBinDir());
    } else {
      return { success: false, error: `Unsupported platform for Node.js install: ${process.platform}` };
    }

    refreshPath();
    const check = await detectNode();
    if (!check.installed) {
      return { success: false, error: check.error ?? 'Node.js installed, but YouCoded can’t find it.' };
    }

    log('INFO', 'prereq', `Node.js installed: ${check.version}`);
    return { success: true };
  } catch (err) {
    const msg = String(err);
    log('ERROR', 'prereq', 'Node.js install failed', { error: msg });
    return { success: false, error: msg };
  }
}

/** Where Apple's Command Line Tools put git once they finish installing. */
const MAC_CLT_GIT = '/Library/Developer/CommandLineTools/usr/bin/git';
/** The app macOS opens for `xcode-select --install`. */
const MAC_CLT_INSTALLER = 'Install Command Line Developer Tools';
const MAC_CLT_INSTALLER_APP = `/System/Library/CoreServices/${MAC_CLT_INSTALLER}.app`;

/** Waits for Apple's installer: until git exists, the installer is gone 3 checks, or 20 minutes.
 *  Watches the file: running /usr/bin/git (a stub) would reopen the dialog. A wrong process name
 *  in MAC_CLT_INSTALLER ends the wait after ~35 s. */
async function waitForMacCommandLineTools(): Promise<void> {
  const deadline = Date.now() + 20 * 60_000;
  let missingChecks = 0;
  let raised = false;
  const startedAt = Date.now();
  while (Date.now() < deadline) {
    try {
      await fs.promises.access(MAC_CLT_GIT, fs.constants.X_OK);
      return;
    } catch { /* not installed yet */ }
    let installerRunning = false;
    try {
      await runCommand('pgrep', ['-x', MAC_CLT_INSTALLER]);
      installerRunning = true;
    } catch { /* pgrep exits 1 when nothing matches */ }
    // Apple's window opens behind YouCoded, so raise it once. `open -a` only activates it (no
    // permission prompt, unlike AppleScript), and pgrep found it, so this never launches it.
    if (installerRunning && !raised) {
      raised = true;
      await runCommand('open', ['-a', MAC_CLT_INSTALLER_APP]).catch((err: unknown) =>
        log('WARN', 'prereq', "could not bring Apple's installer to the front", { error: String(err) }));
    }
    if (!installerRunning && Date.now() - startedAt > 20_000) {
      if (++missingChecks >= 3) return;
    } else {
      missingChecks = 0;
    }
    // 1 s while the window may still open (raise it promptly), then 5 s; "gone" counts 5 s checks.
    await new Promise((r) => setTimeout(r, raised || Date.now() - startedAt > 20_000 ? 5_000 : 1_000));
  }
}

let nodeInstallInFlight: Promise<{ success: boolean; error?: string }> | null = null;
let nodeFound = false;

/** Node present, or installed now. One install at a time, so two callers never download into the
 *  same folder. On demand: only Claude Code and Terminal sessions need it. */
export async function ensureNode(): Promise<{ success: boolean; error?: string }> {
  // Cached: this runs before every such session start.
  if (nodeFound) return { success: true };
  // With the box (iPhone, claude-box.ts) the worker is a thread of the app and the box has its own
  // Node: nothing to install on the phone.
  if (claudeBox()) return { success: true };
  if ((await detectNode()).installed) { nodeFound = true; return { success: true }; }
  if (!nodeInstallInFlight) {
    nodeInstallInFlight = installNode()
      .then((r) => { if (r.success) nodeFound = true; return r; })
      .finally(() => { nodeInstallInFlight = null; });
  }
  return nodeInstallInFlight;
}

/** ensureNode for a moment that must stop on failure: null, else the sentence to show.
 *  `purpose` finishes "Node.js is needed ...", e.g. "to open a terminal". */
export async function nodeRefusal(purpose: string): Promise<string | null> {
  const node = await ensureNode();
  return node.success ? null : `Node.js is needed ${purpose} and couldn't be installed: ${node.error}`;
}

let gitInstall: Promise<{ success: boolean; error?: string }> | null = null;

// One at a time: setup and an Install press share a running install instead of opening a second window.
export function installGit(): Promise<{ success: boolean; error?: string }> {
  if (isTestCopy()) return Promise.resolve({ success: false, error: REFUSED_INSTALL });
  gitInstall ??= installGitNow().finally(() => { gitInstall = null; });
  return gitInstall;
}

async function installGitNow(): Promise<{ success: boolean; error?: string }> {
  try {
    log('INFO', 'prereq', 'Installing Git...');

    if (process.platform === 'win32') {
      // Portable Git, per user (see PORTABLE_GIT).
      await installPortableGit();
    } else if (process.platform === 'darwin') {
      // Opens a system dialog and returns at once; the install runs while the user clicks through it.
      try {
        await runCommand('xcode-select', ['--install']);
      } catch {
        log('INFO', 'prereq', 'xcode-select --install triggered dialog (or CLT already present)');
      }
      // Wait so setup carries on by itself; the message below is for a cancelled or very slow install.
      await waitForMacCommandLineTools();
      const check = await detectGit();
      if (!check.installed) {
        return {
          success: false,
          error:
            'Git comes with Apple\'s developer tools, which didn\'t finish ' +
            'installing. Click Try again to bring back the macOS window, then ' +
            'click Install in it.',
        };
      }
      log('INFO', 'prereq', `Git installed: ${check.version}`);
      return { success: true };
    } else if (process.platform === 'linux') {
      // Needs root; pkexec raises the desktop's own password window.
      const failure = await installGitLinux();
      if (failure) return { success: false, error: failure };
    } else {
      return { success: false, error: `Unsupported platform for Git install: ${process.platform}` };
    }

    refreshPath();
    const check = await detectGit();
    if (!check.installed) {
      return { success: false, error: check.error ?? 'Git installed, but YouCoded can’t find it.' };
    }

    log('INFO', 'prereq', `Git installed: ${check.version}`);
    return { success: true };
  } catch (err) {
    const msg = String(err);
    log('ERROR', 'prereq', 'Git install failed', { error: msg });
    return { success: false, error: msg };
  }
}

/** macOS + Linux only (Windows uses winget): the app's own copy, so no sudo and no Homebrew. */
export async function installRcloneUserLocal(): Promise<{ success: boolean; error?: string; details?: string }> {
  if (isTestCopy()) return { success: false, error: REFUSED_INSTALL };
  const failed = "Couldn't install the Google Drive tool.";
  const arch = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'amd64' : process.arch;
  const stem = `rclone-v${RCLONE_VERSION}-${process.platform === 'darwin' ? 'osx' : 'linux'}-${arch}`;
  const expected = RCLONE_ARCHIVE_SHA256[`${stem}.zip`];
  if (!expected) return { success: false, error: failed, details: `No download for this computer (${process.platform} ${process.arch}).` };
  let scratch: string | null = null;
  try {
    scratch = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'youcoded-rclone-'));
    const archive = path.join(scratch, `${stem}.zip`);
    await downloadFile(`https://downloads.rclone.org/v${RCLONE_VERSION}/${stem}.zip`, archive);
    if ((await sha256Hex(archive)) !== expected) {
      return { success: false, error: "The download didn't match the expected file, so nothing was installed." };
    }
    // jszip, not `unzip`: not every Linux has it.
    const JSZip = (await import('jszip')).default;
    const entry = (await JSZip.loadAsync(await fs.promises.readFile(archive))).file(`${stem}/rclone`);
    if (!entry) return { success: false, error: failed, details: `The download had no ${stem}/rclone.` };

    const binDir = userLocalToolsBinDir();
    await fs.promises.mkdir(binDir, { recursive: true });
    // Run it under a temporary name first, so a half-written or unrunnable file is never left as `rclone`.
    const partial = path.join(binDir, 'rclone.partial');
    await fs.promises.writeFile(partial, await entry.async('nodebuffer'));
    await fs.promises.chmod(partial, 0o755);
    await runCommand(partial, ['version']);
    await fs.promises.rename(partial, path.join(binDir, 'rclone'));
    prependToProcessPath(binDir);
    log('INFO', 'prereq', `rclone ${RCLONE_VERSION} installed`);
    return { success: true };
  } catch (err) {
    log('ERROR', 'prereq', 'rclone install failed', { error: String(err) });
    return { success: false, error: failed, details: String(err) };
  } finally {
    if (scratch) await fs.promises.rm(scratch, { recursive: true, force: true });
  }
}

/** macOS + Linux only; call through github-auth.installGh(), which owns the Windows branch. No
 *  Homebrew: a stock Mac has none. macOS assets are .zip, Linux .tar.gz. */
export async function installGhUserLocal(): Promise<{ success: boolean; error?: string }> {
  if (isTestCopy()) return { success: false, error: REFUSED_INSTALL };
  try {
    log('INFO', 'prereq', 'Installing GitHub CLI...');

    if (process.platform === 'darwin' || process.platform === 'linux') {
      // gh uses Go's arch names (amd64, not x64).
      const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
      // gh capitalises "macOS" in asset names.
      const platToken = process.platform === 'darwin' ? 'macOS' : 'linux';
      const ext = process.platform === 'darwin' ? 'zip' : 'tar.gz';
      const stem = `gh_${GH_VERSION}_${platToken}_${arch}`;
      const archivePath = path.join(os.tmpdir(), `${stem}.${ext}`);

      await downloadFile(
        `https://github.com/cli/cli/releases/download/v${GH_VERSION}/${stem}.${ext}`,
        archivePath,
      );

      // Check BEFORE anything is unpacked or run.
      const expected = GH_ARCHIVE_SHA256[`${stem}.${ext}`];
      if (!expected || (await sha256Hex(archivePath)) !== expected) {
        fs.unlink(archivePath, () => {});
        return {
          success: false,
          error: 'The GitHub download arrived damaged or changed, so it was not used. Check your connection and try again.',
        };
      }

      // Unpack to scratch and copy only the binary.
      const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'youcoded-gh-'));
      try {
        if (ext === 'zip') {
          // -o overwrites a partial from a retry.
          await runCommand('unzip', ['-q', '-o', archivePath, '-d', scratch], { timeout: 300000 });
        } else {
          await runCommand('tar', ['-xzf', archivePath, '-C', scratch], { timeout: 300000 });
        }

        const extractedBin = path.join(scratch, stem, 'bin', 'gh');
        if (!fs.existsSync(extractedBin)) {
          // Report the real path, not a later generic "not found".
          return {
            success: false,
            error: `GitHub CLI archive did not contain the expected binary at ${stem}/bin/gh`,
          };
        }

        const binDir = userLocalToolsBinDir();
        fs.mkdirSync(binDir, { recursive: true });
        const dest = path.join(binDir, 'gh');
        fs.copyFileSync(extractedBin, dest);
        fs.chmodSync(dest, 0o755);
      } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
        fs.unlink(archivePath, () => {});
      }

      prependToProcessPath(userLocalToolsBinDir());
      persistPathToShellProfiles(userLocalToolsBinDir());
    } else {
      return { success: false, error: `Unsupported platform for GitHub CLI install: ${process.platform}` };
    }

    refreshPath();
    // Run it by absolute path: PATH may not have reached this running process.
    try {
      const { stdout } = await runCommand(path.join(userLocalToolsBinDir(), 'gh'), ['--version']);
      log('INFO', 'prereq', `GitHub CLI installed: ${stdout.trim().split('\n')[0]}`);
    } catch (err) {
      return { success: false, error: `GitHub CLI installed but would not run: ${String(err)}` };
    }
    return { success: true };
  } catch (err) {
    const msg = String(err);
    log('ERROR', 'prereq', 'GitHub CLI install failed', { error: msg });
    return { success: false, error: msg };
  }
}

/** Claude Code comes from Anthropic's native installer, not npm: npm's `.cmd` shims fail to spawn
 *  on Windows (EINVAL). Both bootstraps need no admin and exit non-zero with a message on failure. */
async function runClaudeBootstrap(): Promise<void> {
    if (process.platform === 'win32') {
      // -ExecutionPolicy Bypass is process-scoped: it lets `iex` run under a "Restricted" policy.
      const ps = getPowerShellPath();
      await runCommand(
        ps,
        [
          '-NoProfile',
          '-ExecutionPolicy', 'Bypass',
          '-Command',
          'irm https://claude.ai/install.ps1 | iex',
        ],
        { timeout: 300000 },
      );
    } else if (process.platform === 'darwin' || process.platform === 'linux') {
      // Not every distro has bash or curl: fall back to wget, else say so. `pipefail` stops `bash`
      // exiting 0 on empty stdin from masking a failed download.
      try {
        await runCommand(
          'bash',
          ['-c',
            'set -o pipefail; url=https://claude.ai/install.sh; ' +
            '{ if command -v curl >/dev/null 2>&1; then curl -fsSL "$url"; ' +
            'elif command -v wget >/dev/null 2>&1; then wget -qO- "$url"; ' +
            'else echo "Neither curl nor wget is installed. Install one with ' +
            'your package manager, then click Try again." >&2; exit 1; fi; } | bash'],
          { timeout: 300000 },
        );
      } catch (err) {
        // ENOENT here means bash is not on PATH: say so (docs/error-message-standards.md).
        if (isSpawnEnoent(err)) {
          throw new Error(
            'bash was not found on PATH. Install bash with your package manager ' +
            '(Debian/Ubuntu: sudo apt install bash · Fedora/RHEL: sudo dnf install bash · ' +
            'Arch: sudo pacman -S bash), then click Try again.',
          );
        }
        throw err;
      }
    } else {
      throw new Error(`Unsupported platform: ${process.platform}`);
    }
}

const CLAUDE_INSTALL_LOCK_RETRIES = 3;

let claudeInstallInFlight: Promise<{ success: boolean; error?: string }> | null = null;

/** A second request while one runs gets its answer: two installers collide on the same download file. */
export function installClaude(): Promise<{ success: boolean; error?: string }> {
  if (isTestCopy()) return Promise.resolve({ success: false, error: REFUSED_INSTALL });
  claudeInstallInFlight ??= runClaudeInstall().finally(() => { claudeInstallInFlight = null; });
  return claudeInstallInFlight;
}

async function runClaudeInstall(): Promise<{ success: boolean; error?: string }> {
  // iPhone: the box installs Claude Code as it starts, so installing is starting it.
  const box = claudeBox();
  if (box) {
    try { await box.ensure(); return { success: true }; }
    catch (e) { return { success: false, error: String((e as Error)?.message ?? e) }; }
  }
  try {
    log('INFO', 'prereq', 'Installing Claude Code via native installer...');

    // Retry transient file locks: the bootstrap opens its download exclusively and never retries.
    let lastErr: unknown;
    for (let attempt = 1; attempt <= CLAUDE_INSTALL_LOCK_RETRIES; attempt++) {
      cleanStaleClaudeDownloads();
      try {
        await runClaudeBootstrap();
        lastErr = undefined;
        break;
      } catch (err) {
        lastErr = err;
        if (isFileLockError(String(err)) && attempt < CLAUDE_INSTALL_LOCK_RETRIES) {
          log('WARN', 'prereq', `Claude download locked, retrying (${attempt}/${CLAUDE_INSTALL_LOCK_RETRIES})`, { error: String(err) });
          await delay(2000);
          continue;
        }
        throw err;
      }
    }
    if (lastErr) throw lastErr;

    refreshPath();
    const check = await detectClaude();
    if (!check.installed) {
      // detectClaude already tried the installer's full path, so this is never a PATH problem: the file is missing,
      // or it is there and fails to run (blocked, or built for another processor).
      log('ERROR', 'prereq', 'Claude Code installed but did not run', { error: check.error });
      const there = await fs.promises.access(claudeInstallPath()).then(() => true, () => false);
      return {
        success: false,
        error: there
          ? `Claude Code was installed but would not start: ${check.error}`
          : 'The installer finished, but Claude Code is not there. Click Try again.',
      };
    }

    log('INFO', 'prereq', `Claude Code installed: ${check.version}`);
    return { success: true };
  } catch (err) {
    const msg = String(err);
    log('ERROR', 'prereq', 'Claude Code install failed', { error: msg });
    if (isFileLockError(msg)) {
      return {
        success: false,
        error:
          'Another program (often antivirus, or a second install attempt) is holding the Claude Code download open. Close other YouCoded windows, wait a moment, and click Try again. If it keeps happening, restart your PC and reopen YouCoded.',
      };
    }
    return { success: false, error: msg };
  }
}


/** A running login. `waitForUrl` settles when the link prints, the CLI quits or time runs out
 *  (null when no link). */
export interface OAuthLogin {
  readonly url: string | null;
  kill: () => void;
  onExit: (cb: (code: number | null) => void) => void;
  waitForUrl: (timeoutMs: number) => Promise<string | null>;
}

/** System Node cannot read inside `app.asar`, so use the unpacked copy when it exists. WHY by
 *  looking, not an `isPackaged` flag: no caller can forget it, and no Electron is needed. */
export function resolvePtyWorkerPath(dir: string = __dirname, exists: (p: string) => boolean = fs.existsSync): string {
  const workerPath = path.join(dir, 'pty-worker.js');
  const unpacked = workerPath.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
  return unpacked !== workerPath && exists(unpacked) ? unpacked : workerPath;
}


/**
 /** Runs `claude auth login` in a PTY: without a TTY the CLI may not serve the OAuth callback
  *  ("localhost refused to connect"). It stays alive until the callback; poll with pollAuthStatus(). */
export function startOAuthLogin(): OAuthLogin {
  const claudePath = resolveClaudeCommand();
  const workerPath = resolvePtyWorkerPath();
  let nodePath = 'node';
  try { if (whichSync) nodePath = whichSync('node'); } catch { /* use bare 'node' */ }

  // iPhone: the sign-in runs in the box (claude-box.ts).
  const box = claudeBox();
  const worker = box ? box.startWorker(`sign-in-${Date.now()}`) as ChildProcess : spawn(nodePath, [workerPath], {
    env: withoutInheritedSession(process.env), // WHY: same as session-manager.ts; the worker passes its environment on
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
  });

  let authUrl: string | null = null;
  // An expired login still reads "signed in" to `claude auth status`, so callers need the clean exit.
  const exitListeners: Array<(code: number | null) => void> = [];
  // `link` settles once: the link when printed, or null when the process is gone. Callers must
  // wait on it, not a fixed sleep: a cold CLI start is slow.
  let settleLink: (url: string | null) => void = () => {};
  const link = new Promise<string | null>((r) => { settleLink = r; });
  const gone = () => settleLink(null);
  let buffer = '';                 // accumulated stdout (ANSI-stripped) for regex matches across chunks
  const DIAG_MAX = 2000;           // cap diagnostic log volume
  let diagBuf = '';

  // The link's host differs between CLI versions.
  const URL_RE = /https:\/\/(?:claude\.com|claude\.ai|console\.anthropic\.com)\/[^\s\x1b]+/;

  worker.stderr?.on('data', (chunk: Buffer) => {
    log('WARN', 'prereq', 'OAuth worker stderr', { output: chunk.toString().trim() });
  });

  worker.on('error', (err) => {
    log('ERROR', 'prereq', 'OAuth worker spawn failed', { error: String(err) });
    gone(); // a worker that could not start will never print a link — don't wait out the cap
  });
  // 'close', not 'exit': it fires after output is delivered, so a late-printed link is kept.
  worker.on('close', gone);

  worker.on('message', (msg: any) => {
    if (msg.type === 'data') {
      const clean = stripAnsi(String(msg.data));
      buffer += clean;
      if (diagBuf.length < DIAG_MAX) diagBuf += clean;
      if (!authUrl) {
        const m = buffer.match(URL_RE);
        if (m) {
          authUrl = m[0];
          log('INFO', 'prereq', 'OAuth URL captured', { url: authUrl });
          settleLink(authUrl);
        }
      }
    } else if (msg.type === 'exit') {
      gone(); // the CLI quit (its earlier output arrived first, so a printed link already counted)
      for (const cb of exitListeners) { try { cb(typeof msg.exitCode === 'number' ? msg.exitCode : null); } catch { /* a listener must not break the worker */ } }
      log('WARN', 'prereq', 'OAuth CLI exited', {
        exitCode: msg.exitCode,
        authUrlCaptured: Boolean(authUrl),
        // If the URL was never captured, the tail of output is the best debugging clue.
        stdoutTail: authUrl ? undefined : diagBuf.slice(-DIAG_MAX),
      });
    } else if (msg.type === 'spawned') {
      log('INFO', 'prereq', 'OAuth PTY spawned', { pid: msg.pid });
    }
  });

  try {
    worker.send({
      type: 'spawn',
      command: claudePath,
      args: ['auth', 'login'],
      cols: 120,
      rows: 30,
      cwd: os.homedir(),
    });
  } catch (err) {
    log('ERROR', 'prereq', 'OAuth worker.send failed', { error: String(err) });
  }

  return {
    get url() { return authUrl; },
    onExit: (cb: (code: number | null) => void) => { exitListeners.push(cb); },
    waitForUrl: (timeoutMs: number) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cap = new Promise<null>((r) => { timer = setTimeout(() => r(null), timeoutMs); });
      return Promise.race([link, cap]).finally(() => clearTimeout(timer));
    },
    kill: () => {
      try { worker.send({ type: 'kill' }); } catch {}
      try { worker.kill(); } catch {}
    },
  };
}

/** Polls `claude auth status`; true once authenticated, false on timeout or once `stopped` says so. */
export async function pollAuthStatus(timeoutMs = 120000, intervalMs = 2000, stopped: () => boolean = () => false): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs && !stopped()) {
    const result = await detectAuth();
    if (result.installed) return true;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  return false;
}


export function checkDiskSpace(): { sufficient: boolean; availableMB: number } {
  try {
    const home = os.homedir();
    const stats = fs.statfsSync(home);
    const availableBytes = stats.bavail * stats.bsize;
    const availableMB = Math.floor(availableBytes / (1024 * 1024));
    return { sufficient: availableMB >= 500, availableMB };
  } catch {
    // Can't determine disk space — assume sufficient to avoid blocking install
    return { sufficient: true, availableMB: -1 };
  }
}
