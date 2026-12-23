import fs from 'fs';
import { access, realpath, stat } from 'fs/promises';
import path from 'path';
import bcrypt from 'bcryptjs';
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import { REMOTE_SERVER_DEFAULT_PORT } from '../shared/ports';
import { remoteConfigPath } from './remote-paths';
import { atomicWriteSync } from './atomic-write';
import { readStoreFile } from './store-file';

const execFileAsync = promisify(execFile);

const BCRYPT_ROUNDS = 10;

// Minimum length for a NEW remote-access password.
export const MIN_REMOTE_PASSWORD_LENGTH = 8;

// Per-profile (remote-paths.ts, shared with the device store), so a dev instance never touches the built app's
// port, password or pairings. The port offset is applied in shared/ports.ts.
const CONFIG_PATH = () => remoteConfigPath();

/** What Tailscale is doing here. `state` says WHICH problem it is, so the banner offers the matching step. */
export interface TailscaleDetection {
  installed: boolean;
  connected: boolean;
  state: 'not-installed' | 'signed-out' | 'stopped' | 'running' | 'unknown';
  ip: string | null;
  hostname: string | null;
  url: string | null;
  /** Sent while not installed: whether the app has an installer to run here (not on Linux, or a Mac without Homebrew). */
  canInstall?: boolean;
}

/** `tailscale up` run once: what it printed, and the sign-in link if it gave one. */
function runSignIn(cmd: string, args: string[], waitMs: number): Promise<{ url: string | null; code: number | null; output: string }> {
  return new Promise((resolve) => {
    let output = '';
    let settled = false;
    const done = (url: string | null, code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ url, code, output });
    };
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const onData = (data: Buffer) => {
      output += data.toString();
      const match = output.match(/https:\/\/[^\s]+(?=\s)/);
      if (match) done(match[0], null);
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('error', (err: Error) => { output += String(err); done(null, -1); });
    child.on('close', (code: number) => done(null, code));
    // No link and still running: it may already be signed in.
    const timer = setTimeout(() => done(null, 0), waitMs);
  });
}

// What may be run as administrator is looked for only here, never on PATH: the app puts the person's own writable
// folders (~/.local/bin and others) ahead of /usr/bin, and anything there could pose as Tailscale.
const ADMIN_TAILSCALE_PATHS = ['/usr/bin/tailscale', '/usr/sbin/tailscale', '/usr/local/bin/tailscale', '/snap/bin/tailscale'];
const PKEXEC = '/usr/bin/pkexec';

/** True when only the administrator can change `file`: it and every folder above it. */
async function onlyAdminCanChange(file: string): Promise<boolean> {
  for (let p = file; ; p = path.posix.dirname(p)) {
    const st = await stat(p);
    if (st.uid !== 0 || (st.mode & 0o022) !== 0) return false;
    if (path.posix.dirname(p) === p) return true;
  }
}

/** pkexec's arguments for `tailscale up`, or null when no installed copy is safe to run that way. */
async function adminTailscaleUp(): Promise<string[] | null> {
  for (const found of ADMIN_TAILSCALE_PATHS) {
    try {
      const target = await realpath(found);
      // The folder it was found in (who can repoint it) and the file it leads to, which is what runs.
      if (!(await onlyAdminCanChange(path.posix.dirname(found))) || !(await onlyAdminCanChange(target))) continue;
      // A snap's command is a link to snap itself, which has to be told which program.
      return path.posix.basename(target) === 'snap' ? [target, 'run', 'tailscale', 'up'] : [target, 'up'];
    } catch { /* benign: not installed there */ }
  }
  return null;
}

/** Tailscale's own BackendState values, mapped to the three states a user can act on. */
const TAILSCALE_BACKEND_STATE: Record<string, TailscaleDetection['state']> = {
  Running: 'running',
  NeedsLogin: 'signed-out',
  NeedsMachineAuth: 'signed-out',
  Stopped: 'stopped',
  // Starting/NoState are transitional, so they stay 'unknown' rather than "switched off".
};

interface ConfigData {
  enabled: boolean;
  port: number;
  passwordHash: string | null;
  keepAwakeHours: number; // 0 = off
  keepAwakeUntil?: number; // when the chosen hours end (epoch ms)
  everPaired: boolean;
  weakPassword?: boolean;
}

export class RemoteConfig {
  enabled: boolean;
  port: number;
  passwordHash: string | null;
  keepAwakeHours: number;
  keepAwakeUntil = 0;
  everPaired: boolean;
  // Drives a "short password" note in Settings; never forces a change. Persisted because
  // the hash does not reveal the length.
  weakPassword = false;

  private unreadable: unknown;

  constructor() {
    const defaults: ConfigData = {
      enabled: false,
      // Includes the dev-profile port offset.
      port: REMOTE_SERVER_DEFAULT_PORT,
      passwordHash: null,
      keepAwakeHours: 0,
      everPaired: false,
    };

    try {
      const data = fs.existsSync(CONFIG_PATH()) ? readStoreFile(CONFIG_PATH()) : undefined;
      if (data) {
        this.enabled = data.enabled ?? defaults.enabled;
        // Never add the dev offset here: the stored port already includes it and would drift.
        this.port = data.port ?? defaults.port;
        this.passwordHash = data.passwordHash ?? defaults.passwordHash;
        this.keepAwakeHours = data.keepAwakeHours ?? defaults.keepAwakeHours;
        this.keepAwakeUntil = data.keepAwakeUntil ?? 0;
        this.everPaired = data.everPaired ?? defaults.everPaired;
        this.weakPassword = data.weakPassword === true;
        return;
      }
    } catch (err) {
      // Not read, so save() must not replace it with these defaults.
      this.unreadable = err;
    }

    this.enabled = defaults.enabled;
    this.port = defaults.port;
    this.passwordHash = defaults.passwordHash;
    this.keepAwakeHours = defaults.keepAwakeHours;
    this.everPaired = defaults.everPaired;
  }

  async setPassword(plaintext: string): Promise<void> {
    const before = { hash: this.passwordHash, weak: this.weakPassword };
    this.passwordHash = await bcrypt.hash(plaintext, BCRYPT_ROUNDS);
    this.weakPassword = plaintext.length < MIN_REMOTE_PASSWORD_LENGTH;
    try { this.save(); }
    catch (err) {
      // A failed save must not leave the server on a password the file lacks. Never log the password.
      this.passwordHash = before.hash; this.weakPassword = before.weak;
      throw err;
    }
  }

  async verifyPassword(plaintext: string): Promise<boolean> {
    if (!this.passwordHash) return false;
    const ok = await bcrypt.compare(plaintext, this.passwordHash);
    // Only a correct password reveals the real length.
    if (ok) {
      const weak = plaintext.length < MIN_REMOTE_PASSWORD_LENGTH;
      if (weak !== this.weakPassword) { this.weakPassword = weak; this.save(); }
    }
    return ok;
  }

  save(): void {
    if (this.unreadable) {
      throw new Error(`The remote access settings could not be read, so they were not changed: ${String(this.unreadable)}`);
    }
    // Security: restrict file permissions to owner-only (contains password hash)
    atomicWriteSync(CONFIG_PATH(), JSON.stringify({
      enabled: this.enabled,
      port: this.port,
      passwordHash: this.passwordHash,
      keepAwakeHours: this.keepAwakeHours,
      keepAwakeUntil: this.keepAwakeUntil,
      everPaired: this.everPaired,
      weakPassword: this.weakPassword,
    }, null, 2), { mode: 0o600 });
  }

  /** Return config data safe for the renderer (no password hash, no plaintext password). */
  toSafeObject(): { enabled: boolean; port: number; hasPassword: boolean; password: null; keepAwakeHours: number; everPaired: boolean; weakPassword: boolean } {
    return {
      enabled: this.enabled,
      port: this.port,
      hasPassword: !!this.passwordHash,
      password: null, // Security: never expose plaintext password over IPC or WebSocket
      keepAwakeHours: this.keepAwakeHours,
      everPaired: this.everPaired,
      weakPassword: this.weakPassword,
    };
  }

  /** Mark that at least one device has paired. */
  markPaired(): void {
    if (this.everPaired) return;
    this.everPaired = true;
    this.save();
  }

  /** Homebrew's `brew`, or null: a stock Mac has none. */
  private static async findBrew(): Promise<string | null> {
    for (const p of ['/opt/homebrew/bin/brew', '/usr/local/bin/brew']) {
      try { await access(p); return p; } catch { /* benign: not there */ }
    }
    return null;
  }

  /** Whether installTailscale() has anything to run here. */
  private static async canInstallTailscale(): Promise<boolean> {
    return process.platform === 'win32' || (process.platform === 'darwin' && (await RemoteConfig.findBrew()) !== null);
  }

  /** Resolve the Tailscale CLI binary path across platforms. */
  static resolveTailscalePath(): string {
    let tsPath = 'tailscale';
    try { const w = require('which'); tsPath = w.sync('tailscale'); } catch {}
    if (tsPath === 'tailscale') {
      const candidates = process.platform === 'win32'
        ? ['C:\\Program Files\\Tailscale\\tailscale.exe', `${process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'}\\Tailscale\\tailscale.exe`]
        : process.platform === 'darwin'
          ? ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', '/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale']
          // Linux: `which` above already covers anything on PATH. These are
          // common install locations that a GUI-launched app's stripped PATH
          // often misses — notably /snap/bin (snap) and linuxbrew.
          : ['/usr/bin/tailscale', '/usr/local/bin/tailscale', '/snap/bin/tailscale', '/home/linuxbrew/.linuxbrew/bin/tailscale'];
      for (const p of candidates) {
        try { fs.accessSync(p); tsPath = p; break; } catch {}
      }
    }
    return tsPath;
  }

  /**
   * Installation is probed separately from the daemon (binary on disk, or `tailscale version`):
   * `tailscale ip` fails while the VPN is off and would read as "uninstalled".
   */
  static async detectTailscale(port: number): Promise<TailscaleDetection> {
    const notInstalled = { installed: false, connected: false, state: 'not-installed' as const, ip: null, hostname: null, url: null };

    const tsPath = RemoteConfig.resolveTailscalePath();

    // Step 1: does the binary exist? The bare-'tailscale' fallback is checked via PATH.
    let installed = false;
    if (tsPath !== 'tailscale') {
      try { fs.accessSync(tsPath); installed = true; } catch {}
    } else {
      try { await execFileAsync(tsPath, ['version']); installed = true; } catch {}
    }
    if (!installed) return { ...notInstalled, canInstall: await RemoteConfig.canInstallTailscale() };

    // Step 2: connection state. `status --json` fails while the service is stopped.
    let connected = false;
    let hostname: string | null = null;
    let tailscaleIp: string | null = null;
    // Read from BackendState; an unrecognised one stays 'unknown', never guessed.
    let state: TailscaleDetection['state'] = 'unknown';
    try {
      const { stdout: statusJson } = await execFileAsync(tsPath, ['status', '--json']);
      const status = JSON.parse(statusJson);
      hostname = status.Self?.HostName || null;
      connected = status.BackendState === 'Running';
      state = TAILSCALE_BACKEND_STATE[status.BackendState] ?? 'unknown';
      if (connected) {
        const ips: string[] = status.Self?.TailscaleIPs ?? [];
        tailscaleIp = ips.find((ip) => ip.includes('.')) ?? null;
        if (!tailscaleIp) {
          try {
            const { stdout: ipOut } = await execFileAsync(tsPath, ['ip', '-4']);
            tailscaleIp = ipOut.trim() || null;
          } catch {}
        }
      }
    } catch {}

    return {
      installed: true,
      connected,
      state,
      ip: tailscaleIp,
      hostname,
      url: tailscaleIp ? `http://${tailscaleIp}:${port}` : null,
    };
  }

  /** Install Tailscale silently: Windows by winget, a Mac by Homebrew. Elsewhere the screen sends people to the download page. */
  static async installTailscale(): Promise<{ success: boolean; error?: string; details?: string }> {
    const unable = { success: false, error: "YouCoded can't install Tailscale on this computer." };

    try {
      if (process.platform === 'win32') {
        // winget is not guaranteed to exist: probe first for an actionable error, not ENOENT.
        const { detectWinget } = await import('./prerequisite-installer');
        const wingetCheck = await detectWinget();
        if (!wingetCheck.installed) {
          return { success: false, error: wingetCheck.error };
        }
        await execFileAsync(
          'winget',
          ['install', 'Tailscale.Tailscale', '--silent', '--accept-package-agreements', '--accept-source-agreements'],
          { timeout: 300000 },
        );
      } else {
        const brew = process.platform === 'darwin' ? await RemoteConfig.findBrew() : null;
        if (!brew) return unable;
        await execFileAsync(brew, ['install', '--cask', 'tailscale'], { timeout: 300000 });
      }

      // Verify installation
      const check = await RemoteConfig.detectTailscale(REMOTE_SERVER_DEFAULT_PORT);
      if (!check.installed) {
        return { success: false, error: 'Tailscale not found after install. You may need to restart the app.' };
      }
      return { success: true };
    } catch (err: any) {
      return { success: false, error: "Tailscale couldn't be installed.", details: String(err?.stderr || err) };
    }
  }

  /** Start Tailscale authentication by running `tailscale up`. Returns the auth URL if found. */
  static async startTailscaleAuth(): Promise<{ url: string | null; error?: string; details?: string }> {
    const tsPath = RemoteConfig.resolveTailscalePath();
    let result = await runSignIn(tsPath, ['up'], 10_000);
    // Linux lets only root (or a named operator) run `up`. pkexec shows the system's own password box for this
    // one run; nothing about the computer's permissions is changed.
    const refused = process.platform === 'linux' && result.code !== 0 && !result.url
      && /access denied|use 'sudo|must be (run as )?root/i.test(result.output);
    // Not tsPath: see ADMIN_TAILSCALE_PATHS.
    const admin = refused ? await adminTailscaleUp() : null;
    // Long enough to type a password.
    if (admin) result = await runSignIn(PKEXEC, admin, 120_000);

    if (result.url || result.code === 0) return { url: result.url };
    // 126 and 127 are pkexec's "dismissed" and "not authorised"; -1 is pkexec missing.
    const noPermission = refused && (!admin || result.code === 126 || result.code === 127 || result.code === -1);
    return {
      url: null,
      error: noPermission ? 'Tailscale needs an administrator password to sign in on this computer.' : "Tailscale couldn't sign in.",
      details: result.output,
    };
  }
}
