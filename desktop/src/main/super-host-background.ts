// The super-host stays in the background (owner, 2026-12-19). While this computer holds the super-host role:
//   * closing the last window does NOT quit the app: it keeps running with a tray icon whose menu has Open and Quit;
//   * the app starts again by itself at login, with no window (a hidden start), and the entry is removed when the role is turned off;
//   * a one-line notice appears the FIRST time a close is turned into "keep running", because close means something different on this computer.
// Every other computer behaves as before: the role module says "off" and window-all-closed quits as it always did.
//
// Everything outside this file that decides things (the tray, the login entry, the clock, the files) comes in through BackgroundDeps, so a test runs it with fakes.
import fs from 'fs';
import path from 'path';

export const BACKGROUND_FLAG = '--background';
export const TRAY_WORDS = { open: 'Open YouCoded', quit: 'Quit YouCoded', tip: 'YouCoded (super-host)' } as const;
export const NOTICE_WORDS = { title: 'YouCoded', body: 'YouCoded keeps running in the background. Quit it from the tray icon.' } as const;

export interface TrayLike { destroy(): void }
export interface BackgroundDeps {
  platform: NodeJS.Platform;
  userData: string;
  /** Make the tray icon. Returns null when it could not be made. */
  makeTray(menu: { open(): void; quit(): void }): TrayLike | null;
  /** Linux only: is there a tray host (StatusNotifier) listening? Without one the icon would be invisible and the app unreachable. */
  trayHostPresent(): Promise<boolean>;
  openWindow(): void;
  quitApp(): void;
  showNotice(title: string, body: string): void;
  /** Where the login entry goes. */
  loginItem: { set(on: boolean): Promise<void> };
  log(what: string, fields?: Record<string, string | number | boolean>): void;
}

const NOTICE_FILE = 'super-host-notice.json';
const RESTART_FILE = 'super-host-restart.json';

export class SuperHostBackground {
  #tray: TrayLike | null = null;
  #trayOk = false;
  #quitting = false;
  #roleOn = false;
  constructor(private readonly d: BackgroundDeps) {}

  /** Synchronous, for the window-all-closed handler: keep running instead of quitting? Only with the role on, a visible way back (the tray), and no quit under way. */
  holdOnClose(): boolean { return this.#roleOn && this.#trayOk && !this.#quitting; }

  /** The handler's whole job: returns true when it kept the app running. Shows the one-time notice. */
  async onAllWindowsClosed(): Promise<boolean> {
    if (!this.holdOnClose()) return false;
    await this.#noticeOnce();
    return true;
  }

  /** The role changed (or was found at start). */
  async roleChanged(on: boolean): Promise<void> {
    this.#roleOn = on;
    if (on) {
      let host = true;
      if (this.d.platform === 'linux') host = await this.d.trayHostPresent().catch(() => true /* benign: could not ask the desktop; assume there is one */);
      if (!host) { this.d.log('no-tray-host'); this.#trayOk = false; }
      else if (!this.#tray) {
        this.#tray = this.d.makeTray({ open: () => this.d.openWindow(), quit: () => { this.#quitting = true; this.d.quitApp(); } });
        this.#trayOk = !!this.#tray;
      } else this.#trayOk = true;
    } else {
      this.#trayOk = false;
      this.#tray?.destroy(); this.#tray = null;
    }
    // the login entry follows the role: made when it turns on, removed when it turns off
    try { await this.d.loginItem.set(on); } catch (cause) { this.d.log('login-item-failed', { why: cause instanceof Error ? cause.message : 'unknown' }); }
  }

  /** At start with the role found on. A start with no window (the login entry or a quiet restart) is only safe when the tray icon really exists: with no icon the app would be running and unreachable, so the window is shown. */
  async roleFoundAtStart(startedHidden: boolean): Promise<void> {
    await this.roleChanged(true);
    if (startedHidden && !this.#trayOk) { this.d.log('hidden-start-without-tray-shows-window'); this.d.openWindow(); }
  }

  /** The app is quitting for another reason (an update, the system): never hold it. */
  quitting(): void { this.#quitting = true; }

  async #noticeOnce(): Promise<void> {
    const file = path.join(this.d.userData, NOTICE_FILE);
    try { await fs.promises.access(file); return; } catch { /* benign: no file yet means the notice has not been shown */ }
    this.d.showNotice(NOTICE_WORDS.title, NOTICE_WORDS.body);
    const tmp = `${file}.${process.pid}.tmp`;
    await fs.promises.writeFile(tmp, JSON.stringify({ shown: true }), { mode: 0o600 }).then(() => fs.promises.rename(tmp, file)).catch(() => undefined /* benign: worst case the notice shows once more */);
  }
}

/** Does this start come up with no window? Yes for the login entry's flag or a quiet-update restart, but ONLY when the role is on (so a stale entry never hides the app of someone who turned the role off). */
export async function startsHidden(o: { argv: string[]; userData: string; roleOn: boolean; now: number }): Promise<boolean> {
  if (!o.roleOn) return false;
  if (o.argv.includes(BACKGROUND_FLAG)) return true;
  const file = path.join(o.userData, RESTART_FILE);
  try {
    const at = (JSON.parse(await fs.promises.readFile(file, 'utf8')) as { at?: unknown }).at;
    await fs.promises.unlink(file).catch(() => undefined /* benign: already removed */);
    return typeof at === 'number' && o.now - at >= 0 && o.now - at < 10 * 60_000;
  } catch { return false; /* benign: no marker means an ordinary start */ }
}
export async function clearQuietRestart(userData: string): Promise<void> {
  await fs.promises.rm(path.join(userData, RESTART_FILE), { force: true });
}
export async function markQuietRestart(userData: string, now: number): Promise<void> {
  await fs.promises.writeFile(path.join(userData, RESTART_FILE), JSON.stringify({ at: now }), { mode: 0o600 });
}

/** One program path as the Desktop Entry spec wants it in Exec: in double quotes, with " ` $ and \ escaped, every backslash doubled again for the file's own string layer, and % written %% (JSON.stringify got none of that right for $ or a backtick). */
export function desktopExecQuote(arg: string): string {
  return `"${arg.replace(/[\\"`$]/g, '\\$&').replace(/\\/g, '\\\\').replace(/%/g, '%%')}"`;
}

/** Text of the Linux autostart entry. WHY a marker line: only an entry carrying it is ever removed, so a file the person made by hand is never touched. */
export function autostartText(execLine: string): string {
  return ['[Desktop Entry]', 'Type=Application', 'Name=YouCoded', `Exec=${execLine} ${BACKGROUND_FLAG}`, 'X-YouCoded-Managed=super-host', 'Terminal=false', ''].join('\n');
}
export const AUTOSTART_FILE = 'youcoded-super-host.desktop';

/** Linux login entry (the XDG autostart folder); the other platforms use app.setLoginItemSettings, passed in. */
export function linuxLoginItem(o: { configDir: string; execLine: string }): { set(on: boolean): Promise<void> } {
  const file = path.join(o.configDir, 'autostart', AUTOSTART_FILE);
  return {
    async set(on) {
      if (on) {
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        await fs.promises.writeFile(tmp, autostartText(o.execLine), { mode: 0o644 });
        await fs.promises.rename(tmp, file);
        return;
      }
      const text = await fs.promises.readFile(file, 'utf8').catch(() => null /* benign: no entry */);
      if (text && text.includes('X-YouCoded-Managed=super-host')) await fs.promises.unlink(file);
    },
  };
}
