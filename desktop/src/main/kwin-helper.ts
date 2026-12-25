/**
 * Installs, updates and removes the bundled KWin script that lets the buddy move itself on Wayland.
 *
 * On native Wayland an app may not position its own windows and setPosition() fails SILENTLY, so a script
 * inside KWin (assets/kwin-helper/) moves the window when the app renames it. This file manages that script.
 *
 * The KWin runtime claims below were measured on a real compositor.
 * Everything the compositor touches is injected (KwinHelperIo) so tests need no KDE.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { app } from 'electron';
import {
  execQdbus,
  kdeCall,
  qdbusPath,
  qdbusStdoutFailure,
  readKdeSession,
  type KdeCallResult,
  type KdeSession,
} from './kde-dbus';
import { atomicWriteSync } from './atomic-write';

export type HelperStatus = {
  /**
   * The app cannot position its own windows here. Read from Electron's resolved ozone platform only:
   * env vars and KWin's "Operation Mode" are identical on XWayland, where setPosition works.
   * false ⇒ no helper UI, except Remove when `installed` is true.
   */
  needed: boolean;
  /** A helper can work here: KWin >= 6 AND a Wayland session. */
  supported: boolean;
  /** isScriptLoaded over DBus, never files-plus-config. */
  installed: boolean;
  /** Why unsupported; for the honest disabled state. */
  reason?: string;
  /** KDE did not answer, so `supported`/`installed` are unknown rather than "no". */
  unanswered?: boolean;
};

export type HelperResult = { ok: boolean; error?: string };

/** Everything that touches the compositor, the user's config or the clock. */
export type KwinHelperIo = {
  /** process.platform. */
  platform: string;
  /** Electron's RESOLVED ozone platform — `app.commandLine.getSwitchValue('ozone-platform')`. */
  ozonePlatform: string;
  /** This install's profile directory. The per-install token is derived from it. */
  userDataDir: string;
  /** Where the bundled package lives inside the app (desktop/assets/kwin-helper). */
  bundledDir: string;
  /** ~/.local/share/kwin/scripts */
  scriptsDir: string;
  /** A DBus call that RETURNS something (isScriptLoaded, unloadScript). */
  kdeCall: (args: string[]) => Promise<KdeCallResult>;
  /** A DBus call that returns VOID (reconfigure) — see kdeVoidCall below. */
  kdeVoidCall: (args: string[]) => Promise<HelperResult>;
  /** org.kde.KWin.supportInformation(), parsed. null = KWin not reachable. */
  readKdeSession: () => Promise<KdeSession | null>;
  /** The environment says this desktop is KDE (isKdeDesktop). */
  kdeDesktop: boolean;
  /** qdbus6 or qdbus on PATH; null = neither. */
  qdbusPath: () => Promise<string | null>;
  /** Runs a plain binary (kwriteconfig6). Rejects on failure. */
  runBinary: (bin: string, args: string[]) => Promise<string>;
  /** Waits. Injected so the load wait below runs instantly in tests. */
  sleep: (ms: number) => Promise<void>;
  /** Date.now. Injected with sleep, so the wait's budget is drivable too. */
  now: () => number;
};

// The package name, and the prefix every install of it shares. The full plugin
// id is `<PLUGIN_ID_BASE>-<token>`: see pluginId().
const PLUGIN_ID_BASE = 'youcodedbuddyhelper';

// "Ours" when sweeping orphans; the un-suffixed form may linger on developer machines.
const OURS = /^youcodedbuddyhelper(-[a-z0-9]+)?$/;

// KWin reads enabled scripts from kwinrc's [Plugins] group, one `<pluginId>Enabled` key each.
const KWINRC = 'kwinrc';
const PLUGINS_GROUP = 'Plugins';

// No kwriteconfig5 fallback: the helper needs KWin 6.
const KWRITECONFIG = 'kwriteconfig6';

// Same budget kde-dbus.ts uses for its own reads. A wedged compositor must not
// hang launch.
const CALL_TIMEOUT_MS = 4000;

const RECONFIGURE = ['org.kde.KWin', '/KWin', 'org.kde.KWin.reconfigure'];

// `reconfigure` returns before the script starts (~200 ms measured), so wait, or install reports success
// while the buddy says the helper is not running.
const LOAD_WAIT_MS = 5000;
const LOAD_POLL_MS = 50;
const scriptingCall = (method: string, id: string): string[] => [
  'org.kde.KWin',
  '/Scripting',
  `org.kde.kwin.Scripting.${method}`,
  id,
];

type HelperSettings = { token?: string; helperLoadedVersion?: string };

/** Electron can rewrite XDG_CURRENT_DESKTOP (for tray icons) and keeps the real one in ORIGINAL_*. */
export function isKdeDesktop(env: NodeJS.ProcessEnv): boolean {
  return !!env.KDE_FULL_SESSION
    || /kde/i.test(`${env.XDG_CURRENT_DESKTOP ?? ''}:${env.ORIGINAL_XDG_CURRENT_DESKTOP ?? ''}`);
}

/** Turns a rejected exec into a reason that reports what actually happened.
 *  Never substitutes a guessed cause for the real one. */
function describeError(err: unknown, fallback: string): string {
  const e = err as { stderr?: unknown; message?: unknown };
  if (typeof e?.stderr === 'string' && e.stderr.trim()) return e.stderr.trim().split('\n')[0];
  if (typeof e?.message === 'string' && e.message.trim()) return e.message.trim();
  return fallback;
}

/**
 * A DBus call to a method that returns VOID.
 *
 * Not kde-dbus.ts's kdeCall, which treats empty stdout as failure: for a void method it is success.
 */
async function kdeVoidCall(args: string[]): Promise<HelperResult> {
  const bin = await qdbusPath();
  if (!bin) return { ok: false, error: 'no qdbus6 or qdbus binary was found on PATH' };
  let stdout: string;
  try {
    stdout = await execQdbus(bin, args, { timeoutMs: CALL_TIMEOUT_MS });
  } catch (err) {
    return { ok: false, error: describeError(err, `${bin} failed with no output`) };
  }
  const failure = stdout.trim() ? qdbusStdoutFailure(stdout) : null;
  return failure ? { ok: false, error: failure } : { ok: true };
}

/** Every file under `dir`, as paths relative to it. */
function listFiles(dir: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFiles(path.join(dir, entry.name), rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

export class KwinHelper {
  constructor(private readonly io: KwinHelperIo) {}

  private settingsPath(): string {
    return path.join(this.io.userDataDir, 'kwin-helper.json');
  }

  private readSettings(): HelperSettings {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(this.settingsPath(), 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed as HelperSettings;
    } catch { /* absent or corrupt — treated as empty */ }
    return {};
  }

  private writeSettings(next: HelperSettings): void {
    try {
      atomicWriteSync(this.settingsPath(), JSON.stringify(next));
    } catch { /* read-only profile: the token is derived, so it still resolves */ }
  }

  /**
   * Per-install token, so two profiles (built app, dev instance) do not overwrite one KWin package.
   * Remembered, not only derived: a moved profile folder would otherwise orphan its own package.
   */
  private token(): string {
    const settings = this.readSettings();
    if (settings.token && /^[a-z0-9]{4,32}$/.test(settings.token)) return settings.token;
    const token = createHash('sha256').update(this.io.userDataDir).digest('hex').slice(0, 12);
    this.writeSettings({ ...settings, token });
    return token;
  }

  pluginId(): string {
    return `${PLUGIN_ID_BASE}-${this.token()}`;
  }

  private packageDir(): string {
    return path.join(this.io.scriptsDir, this.pluginId());
  }

  /** The Version of the package shipped inside this build. null = unreadable. */
  bundledVersion(): string | null {
    const version = this.bundledMetadata()?.KPlugin?.Version;
    return typeof version === 'string' && version ? version : null;
  }

  private bundledMetadata(): { KPlugin?: Record<string, unknown> & { Version?: unknown } } | null {
    try {
      // readFileSync is asar-aware, fs.cpSync is not: this file copies one file at a time.
      const parsed: unknown = JSON.parse(
        fs.readFileSync(path.join(this.io.bundledDir, 'metadata.json'), 'utf8'),
      );
      if (parsed && typeof parsed === 'object') {
        return parsed as { KPlugin?: Record<string, unknown> & { Version?: unknown } };
      }
      return null;
    } catch {
      return null;
    }
  }

  /** Anything but confirmed native Wayland answers no: a wrong yes would take a working buddy from X11 users. */
  private isNeeded(): boolean {
    return this.io.platform === 'linux' && this.io.ozonePlatform === 'wayland';
  }

  /** `kdeAnswered` is separate from `supported`: on X11 or KWin 5 our script can still be loaded (status()).
   *  Reasons are shown in buddy settings: plain words, no guessed cause. */
  private async supportGate(): Promise<{ supported: boolean; reason?: string; kdeAnswered: boolean; unanswered?: boolean }> {
    const session = await this.io.readKdeSession();
    if (!session) {
      // Missing tool and unanswered KDE are different failures.
      const bin = await this.io.qdbusPath();
      return {
        supported: false,
        kdeAnswered: false,
        // No qdbus, or a desktop that is not KDE (GNOME has qdbus too and no KWin to ask), is a definite
        // "can't". Only a KDE that stayed silent is unknown.
        ...(bin && this.io.kdeDesktop ? { unanswered: true } : {}),
        reason: bin
          ? "KDE didn't answer, so this desktop couldn't be checked. Restarting YouCoded usually clears it."
          : "A KDE command-line tool the helper needs (qdbus) isn't installed on this system.",
      };
    }
    if (session.kwinMajor < 6) {
      return { supported: false, kdeAnswered: true, reason: `This is KDE Plasma ${session.kwinMajor}; the helper needs Plasma 6 or newer.` };
    }
    if (!session.wayland) {
      return { supported: false, kdeAnswered: true, reason: 'This KDE session does not need the helper — the buddy can already be moved here.' };
    }
    return { supported: true, kdeAnswered: true };
  }

  /** Files-plus-config would read true when KWin has not reconfigured or the script threw on load. */
  /** null = the question itself got no answer. */
  private async isLoaded(): Promise<boolean | null> {
    const res = await this.io.kdeCall(scriptingCall('isScriptLoaded', this.pluginId()));
    return res.ok ? res.stdout.trim() === 'true' : null;
  }

  /** Poll until KWin reports the script running. Never throws: a DBus failure is just "not yet". */
  private async waitForLoad(pluginId: string): Promise<boolean> {
    // Wall-clock budget, not a poll count: each call can take 4 s, and this runs on the launch path.
    const deadline = this.io.now() + LOAD_WAIT_MS;
    for (;;) {
      const res = await this.io.kdeCall(scriptingCall('isScriptLoaded', pluginId));
      if (res.ok && res.stdout.trim() === 'true') return true;
      // Ask first, sleep second: never pay a wait for an answer nobody reads.
      if (this.io.now() >= deadline) return false;
      await this.io.sleep(LOAD_POLL_MS);
    }
  }

  async status(): Promise<HelperStatus> {
    if (this.io.platform !== 'linux') {
      return { needed: false, supported: false, installed: false };
    }

    const needed = this.isNeeded();
    const gate = await this.supportGate();

    // Ask whenever KDE answered, not only when supported: a helper installed on Wayland stays loaded after
    // switching to X11, and Remove must still be offered.
    const loaded = gate.kdeAnswered ? await this.isLoaded() : false;
    const installed = loaded === true;

    if (!needed) return { needed: false, supported: gate.supported, installed };
    const unanswered = gate.unanswered || loaded === null ? { unanswered: true as const } : {};
    if (!gate.supported) {
      return { needed: true, supported: false, installed, reason: gate.reason, ...unanswered };
    }
    return {
      needed: true, supported: true, installed, ...unanswered,
      ...(loaded === null ? { reason: "KDE didn't answer, so the helper couldn't be checked." } : {}),
    };
  }

  private writeConfigKey(value: 'true' | 'false' | null, pluginId: string): Promise<string> {
    const key = `${pluginId}Enabled`;
    const args = ['--file', KWINRC, '--group', PLUGINS_GROUP, '--key', key];
    // Removal deletes the key, or [Plugins] gains a dead entry per token.
    return this.io.runBinary(KWRITECONFIG, value === null ? [...args, '--delete'] : [...args, value]);
  }

  /** Copies the bundled package to `dest`, stamping in THIS install's plugin id. */
  private copyPackage(dest: string): void {
    const pluginId = this.pluginId();
    const metadata = this.bundledMetadata();
    if (!metadata) throw new Error(`the bundled helper package could not be read from ${this.io.bundledDir}`);
    for (const rel of listFiles(this.io.bundledDir)) {
      const target = path.join(dest, ...rel.split('/'));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (rel === 'metadata.json') {
        // KWin keys the package by Id, so stamp the per-install one. X-YouCoded-Profile lets the orphan sweep
        // tell a dead profile from a live one: without it a dev instance deletes the real app's helper.
        const stamped = {
          ...metadata,
          KPlugin: { ...metadata.KPlugin, Id: pluginId },
          'X-YouCoded-Profile': this.io.userDataDir,
        };
        fs.writeFileSync(target, `${JSON.stringify(stamped, null, 4)}\n`, 'utf8');
      } else {
        fs.writeFileSync(target, fs.readFileSync(path.join(this.io.bundledDir, ...rel.split('/'))));
      }
    }
  }

  /**
   * Install and update: copy files, enable, UNLOAD, reconfigure, then record the version.
   * The unload is required: reconfigure alone keeps running the old parsed script.
   * `rollback` only for a fresh install; a failed update stays and reruns next launch (no version recorded).
   */
  private async applyPackage(opts: { rollback: boolean }): Promise<HelperResult> {
    const pluginId = this.pluginId();
    const dest = this.packageDir();

    const undo = async (): Promise<void> => {
      if (!opts.rollback) return;
      await this.writeConfigKey(null, pluginId).catch(() => { /* best effort */ });
      try { fs.rmSync(dest, { recursive: true, force: true }); } catch { /* best effort */ }
    };

    try {
      this.copyPackage(dest);
    } catch (err) {
      // On an update, undo() must keep the package: syncOnLaunch skips a missing directory.
      await undo();
      return { ok: false, error: describeError(err, 'the helper files could not be written') };
    }

    try {
      await this.writeConfigKey('true', pluginId);
    } catch (err) {
      await undo();
      return { ok: false, error: describeError(err, `${KWRITECONFIG} could not enable the helper`) };
    }

    const unloaded = await this.io.kdeCall(scriptingCall('unloadScript', pluginId));
    if (!unloaded.ok) {
      await undo();
      // No helperLoadedVersion, so the next launch re-runs instead of trusting a stale helper.
      return { ok: false, error: unloaded.reason };
    }

    const reconfigured = await this.io.kdeVoidCall(RECONFIGURE);
    if (!reconfigured.ok) {
      await undo();
      // Script is now unloaded; with no version recorded the next launch repairs it.
      return { ok: false, error: reconfigured.error };
    }

    // Unloaded above, so isScriptLoaded flipping to true proves KWin started THIS copy.
    if (!(await this.waitForLoad(pluginId))) {
      // Not rolled back: KWin may just be slow; with no version recorded, syncOnLaunch retries.
      return { ok: false, error: 'KDE has not started the helper yet.' };
    }

    // Only now. No loaded script reports its version over DBus, and the installed metadata.json was already
    // overwritten, so this separate marker records what we did.
    const version = this.bundledVersion();
    if (version) this.writeSettings({ ...this.readSettings(), helperLoadedVersion: version });
    return { ok: true };
  }

  async install(): Promise<HelperResult> {
    const status = await this.status();
    if (!status.needed) {
      return { ok: false, error: 'This desktop can position the buddy without a helper, so nothing was installed.' };
    }
    if (!status.supported) {
      return { ok: false, error: status.reason ?? 'The helper is not supported on this desktop.' };
    }
    await this.cleanOrphans();
    // An existing package means repair or re-enable: a failure must not delete working files.
    const fresh = !fs.existsSync(this.packageDir());
    return this.applyPackage({ rollback: fresh });
  }

  /** Unload before deleting: KWin keeps running its parsed copy until logout otherwise. */
  async remove(): Promise<HelperResult> {
    const pluginId = this.pluginId();

    const unloaded = await this.io.kdeCall(scriptingCall('unloadScript', pluginId));
    // Still running: deleting would report success while the buddy kept moving.
    if (!unloaded.ok) return { ok: false, error: unloaded.reason };

    try {
      await this.writeConfigKey('false', pluginId);
    } catch (err) {
      return { ok: false, error: describeError(err, `${KWRITECONFIG} could not disable the helper`) };
    }

    const reconfigured = await this.io.kdeVoidCall(RECONFIGURE);
    if (!reconfigured.ok) return { ok: false, error: reconfigured.error };

    try {
      fs.rmSync(this.packageDir(), { recursive: true, force: true });
    } catch (err) {
      return { ok: false, error: describeError(err, 'the helper files could not be removed') };
    }

    // Drop the config key too; KWin already reads it as disabled, so a failure here is cosmetic.
    await this.writeConfigKey(null, pluginId).catch(() => { /* cosmetic */ });

    // So a later re-install runs the full sequence.
    const settings = this.readSettings();
    delete settings.helperLoadedVersion;
    this.writeSettings(settings);
    return { ok: true };
  }

  /**
   * Is this package owned by a profile that still exists? Such a sibling install may be running now, so
   * its helper must be left alone. A package with no recorded profile is sweepable.
   */
  private ownedByLiveProfile(id: string): boolean {
    try {
      const parsed: unknown = JSON.parse(
        fs.readFileSync(path.join(this.io.scriptsDir, id, 'metadata.json'), 'utf8'),
      );
      const owner = (parsed as { 'X-YouCoded-Profile'?: unknown } | null)?.['X-YouCoded-Profile'];
      if (typeof owner !== 'string' || !owner) return false;
      return fs.existsSync(owner);
    } catch {
      // Unreadable: leave it. A stale package is harmless next to deleting a live one.
      return true;
    }
  }

  /** Removes orphaned helper packages. Unload first: a parsed orphan keeps handling our windows. */
  async cleanOrphans(): Promise<void> {
    const mine = this.pluginId();
    let orphans: string[];
    try {
      orphans = fs
        .readdirSync(this.io.scriptsDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && e.name !== mine && OURS.test(e.name))
        .map((e) => e.name)
        .filter((id) => !this.ownedByLiveProfile(id));
    } catch {
      return; // no KWin scripts directory on this machine: nothing to sweep
    }
    if (orphans.length === 0) return;

    for (const id of orphans) {
      await this.io.kdeCall(scriptingCall('unloadScript', id));
      await this.writeConfigKey(null, id).catch(() => { /* best effort */ });
      try {
        fs.rmSync(path.join(this.io.scriptsDir, id), { recursive: true, force: true });
      } catch { /* best effort — a leftover directory is inert once unloaded */ }
    }
    // One reconfigure for the whole batch, not one per orphan.
    await this.io.kdeVoidCall(RECONFIGURE);
  }

  /**
   * Launch-time housekeeping. Never installs without consent (updates need an existing package).
   * The orphan sweep runs even when no helper is needed: orphans keep running in KWin.
   */
  async syncOnLaunch(): Promise<void> {
    if (this.io.platform !== 'linux') return;
    await this.cleanOrphans();
    if (!this.isNeeded()) return;
    if (!fs.existsSync(this.packageDir())) return;

    const bundled = this.bundledVersion();
    if (!bundled) return; // cannot read our own asset — do not churn the user's config
    if (this.readSettings().helperLoadedVersion === bundled) return;

    const res = await this.applyPackage({ rollback: false });
    if (!res.ok) {
      // Log only; the next launch retries.
      console.warn(`[kwin-helper] update to ${bundled} did not complete: ${res.error ?? 'unknown'}`);
    }
  }
}

let instance: KwinHelper | null = null;

function readOzonePlatform(): string {
  // The only in-process signal separating native Wayland from XWayland. Optional shape: the test stub of
  // `electron` has no commandLine.
  const cli = (app as { commandLine?: { getSwitchValue?: (name: string) => string } }).commandLine;
  try {
    return typeof cli?.getSwitchValue === 'function' ? cli.getSwitchValue('ozone-platform') : '';
  } catch {
    return '';
  }
}

function helper(): KwinHelper {
  if (instance) return instance;
  instance = new KwinHelper({
    platform: process.platform,
    ozonePlatform: readOzonePlatform(),
    userDataDir: app.getPath('userData'),
    // Compiled main is in dist/main; assets/ is two levels up.
    bundledDir: path.join(__dirname, '../../assets/kwin-helper'),
    scriptsDir: path.join(os.homedir(), '.local', 'share', 'kwin', 'scripts'),
    kdeCall,
    kdeVoidCall,
    readKdeSession,
    kdeDesktop: isKdeDesktop(process.env),
    qdbusPath,
    runBinary: (bin, args) => execQdbus(bin, args, { timeoutMs: CALL_TIMEOUT_MS }),
    sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
    now: () => Date.now(),
  });
  return instance;
}

export function helperStatus(): Promise<HelperStatus> {
  return helper().status();
}

export function installHelper(): Promise<HelperResult> {
  return helper().install();
}

export function removeHelper(): Promise<HelperResult> {
  return helper().remove();
}

/** Orphan sweep and version check. Runs at launch, before the buddy. */
export function syncHelperOnLaunch(): Promise<void> {
  return helper().syncOnLaunch();
}
