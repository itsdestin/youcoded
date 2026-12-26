// The Linux window helper: the little script that runs inside the KDE window manager so the floating buddy can be
// moved on Wayland, and the installer that puts it there, updates it, and takes it away. The script is the REAL shipped
// file run in a sandbox with fake windows; the installer is the real class with every desktop call faked.
import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { isKdeDesktop, KwinHelper, type KwinHelperIo } from '../src/main/kwin-helper';
import type { KdeSession } from '../src/main/kde-dbus';

const HELPER_MAIN = path.resolve(__dirname, '../assets/kwin-helper/contents/code/main.js');
const BUNDLED_DIR = path.resolve(__dirname, '../assets/kwin-helper');

// ---------------------------------------------------------------------------
// The script that runs inside the window manager
// ---------------------------------------------------------------------------
type Handler = (...args: unknown[]) => void;
function signal() {
  const handlers: Handler[] = [];
  return {
    handlers,
    connect(fn: Handler) { handlers.push(fn); },
    disconnect(fn: Handler) { const i = handlers.indexOf(fn); if (i >= 0) handlers.splice(i, 1); },
    emit() { for (const fn of handlers.slice()) fn(); },
  };
}
class FakeWindow {
  frameGeometry = { x: 0, y: 0, width: 112, height: 112 };
  keepAbove = false; skipTaskbar = false; skipSwitcher = false; skipPager = false; minimized = false;
  captionChanged = signal(); minimizedChanged = signal();
  constructor(public caption: string, public resourceClass = 'youcoded', public pid = 4242) {}
  rename(caption: string) { this.caption = caption; this.captionChanged.emit(); }
  get position() { return `${this.frameGeometry.x},${this.frameGeometry.y}`; }
  get flagged() { return [this.keepAbove, this.skipTaskbar, this.skipSwitcher, this.skipPager].every(Boolean); }
}
function bootHelper() {
  const workspace = { windowList: () => [] as FakeWindow[], windowAdded: signal(), windowRemoved: signal() };
  vm.runInContext(fs.readFileSync(HELPER_MAIN, 'utf8'), vm.createContext({ workspace, print: () => {} }));
  return {
    add(w: FakeWindow) { (workspace.windowAdded as any).handlers.forEach((h: any) => h(w)); return w; },
    remove(w: FakeWindow) { (workspace.windowRemoved as any).handlers.forEach((h: any) => h(w)); },
  };
}

describe('the script inside the window manager only obeys our own buddy windows', () => {
  it('moves and pins a window that is ours; renaming it is the only way to ask for another move', () => {
    const kwin = bootHelper();
    const w = kwin.add(new FakeWindow('YC:mascot@300,200'));
    expect(w.position).toBe('300,200');
    expect(w.flagged).toBe(true);
    w.rename('YC:mascot@301,205');
    expect(w.position).toBe('301,205');
  });

  it('refuses a web page that names itself correctly, and never even listens to it', () => {
    // A browser puts the PAGE's title in its caption, but a page cannot change the browser's window class.
    const kwin = bootHelper();
    const hostile = kwin.add(new FakeWindow('YC:mascot@300,200', 'firefox'));
    expect(hostile.position).toBe('0,0');
    expect(hostile.keepAbove).toBe(false);
    expect(hostile.captionChanged.handlers).toHaveLength(0);
    hostile.rename('YC:mascot@500,500');
    expect(hostile.position).toBe('0,0');
  });

  it.each([
    'Some Document — YC:mascot@300,200', 'YC:mascot@300,200 — Untitled', 'YC:evil@300,200', 'YC:mascot@300,200#tokenguess',
    'YC:mascot@abc,200', 'YC:mascot@1234567,200', 'YC:mascot@99999999,200', 'YC:mascot@300, 200', 'yc:mascot@300,200',
    'YC:mascot@300,200\nYC:bar@1,1', '',
  ])('refuses the hostile caption %j', (caption) => {
    const w = bootHelper().add(new FakeWindow(caption));
    expect(w.position).toBe('0,0');
    expect(w.keepAbove).toBe(false);
  });

  it('listens to the app main window but never pins or moves it', () => {
    const main = bootHelper().add(new FakeWindow('YouCoded'));
    expect(main.captionChanged.handlers).toHaveLength(1);
    expect(main.keepAbove).toBe(false);
    expect(main.position).toBe('0,0');
  });

  it('keeps a dev build and the installed app apart, and a reopened window replaces its stale twin', () => {
    const kwin = bootHelper();
    const live = kwin.add(new FakeWindow('YC:mascot@100,100', 'youcoded', 111));
    const dev = kwin.add(new FakeWindow('YC:mascot@900,900', 'youcoded', 222));
    live.rename('YC:mascot@105,105');
    expect([live.position, dev.position]).toEqual(['105,105', '900,900']);
    // The chat window is closed and reopened: the old record must not leave the new one unmovable.
    const first = kwin.add(new FakeWindow('YC:chat@10,10', 'youcoded', 111));
    const second = kwin.add(new FakeWindow('YC:chat@20,20', 'youcoded', 111));
    expect(second.position).toBe('20,20');
    expect([first.captionChanged.handlers.length, second.captionChanged.handlers.length]).toEqual([0, 1]);
    const other = kwin.add(new FakeWindow('YC:chat@30,30', 'youcoded', 222));
    expect([other.captionChanged.handlers.length, second.captionChanged.handlers.length]).toEqual([1, 1]);
  });

  it('lets go of a closed window, and puts a restored window back where it belongs', () => {
    const kwin = bootHelper();
    const gone = kwin.add(new FakeWindow('YC:bar@5,5'));
    kwin.remove(gone);
    expect(gone.captionChanged.handlers).toHaveLength(0);
    expect(gone.minimizedChanged.handlers).toHaveLength(0);
    // Wayland gives a restored window a fresh surface, so nothing set earlier can be assumed to survive.
    const w = kwin.add(new FakeWindow('YC:mascot@300,200'));
    w.keepAbove = false; w.skipTaskbar = false; w.frameGeometry = { x: 0, y: 0, width: 112, height: 112 };
    w.minimizedChanged.emit();
    expect(w.flagged).toBe(true);
    expect(w.position).toBe('300,200');
  });

  it('ships a valid package in the old-script dialect the window manager accepts', async () => {
    const metadata = JSON.parse(fs.readFileSync(path.join(BUNDLED_DIR, 'metadata.json'), 'utf8'));
    expect(metadata.KPackageStructure).toBe('KWin/Script');
    expect(metadata['X-Plasma-API']).toBe('javascript');
    expect(metadata['X-Plasma-MainScript']).toBe('code/main.js');
    expect(typeof metadata.KPlugin.Version).toBe('string');
    // WHY: KWin silently never loads a script with syntax it dislikes; the Node-based tests above accept newer syntax.
    const { parse } = await import('acorn');
    expect(() => parse(fs.readFileSync(HELPER_MAIN, 'utf8'), { ecmaVersion: 5 })).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// The installer
// ---------------------------------------------------------------------------
type LoggedCall = { kind: 'dbus' | 'void' | 'bin'; args: string[]; dirsPresent: string[] };
const KDE6_WAYLAND: KdeSession = { kwinMajor: 6, wayland: true, screens: [] };
const kde = (kwinMajor: number, wayland: boolean): KdeSession => ({ kwinMajor, wayland, screens: [] });
const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function rig(overrides: Partial<KwinHelperIo> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kwin-helper-test-'));
  roots.push(root);
  const userDataDir = path.join(root, 'profile');
  const scriptsDir = path.join(root, 'kwin-scripts');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(scriptsDir, { recursive: true });
  const calls: LoggedCall[] = [];
  const slept: number[] = [];
  let clock = 0;
  const cost = { dbusMs: 0 };
  const present = () => { try { return fs.readdirSync(scriptsDir).sort(); } catch { return []; } };
  const replies = {
    isScriptLoaded: 'true',
    loadedSequence: null as string[] | null,
    unloadScript: { ok: true as const, stdout: 'false\n' } as { ok: true; stdout: string } | { ok: false; reason: string },
    reconfigure: { ok: true } as { ok: boolean; error?: string },
    kwriteconfigError: null as string | null,
  };
  const io: KwinHelperIo = {
    platform: 'linux', ozonePlatform: 'wayland', userDataDir, bundledDir: BUNDLED_DIR, scriptsDir,
    kdeCall: (args) => {
      calls.push({ kind: 'dbus', args, dirsPresent: present() });
      clock += cost.dbusMs;
      if (args.some((a) => a.endsWith('isScriptLoaded'))) {
        return Promise.resolve({ ok: true as const, stdout: replies.loadedSequence?.shift() ?? replies.isScriptLoaded });
      }
      return Promise.resolve(replies.unloadScript);
    },
    kdeVoidCall: (args) => { calls.push({ kind: 'void', args, dirsPresent: present() }); return Promise.resolve(replies.reconfigure); },
    readKdeSession: () => Promise.resolve(KDE6_WAYLAND),
    kdeDesktop: true,
    qdbusPath: () => Promise.resolve('qdbus6'),
    runBinary: (bin, args) => {
      calls.push({ kind: 'bin', args: [bin, ...args], dirsPresent: present() });
      return replies.kwriteconfigError ? Promise.reject(new Error(replies.kwriteconfigError)) : Promise.resolve('');
    },
    sleep: (ms) => { slept.push(ms); clock += ms; return Promise.resolve(); },
    now: () => clock,
    ...overrides,
  };
  const helper = new KwinHelper(io);
  const trace = () => calls.map((c) => c.args.find((a) => a.includes('Scripting.') || a.includes('KWin.reconfigure')) ?? c.args.join(' '));
  const at = (needle: string) => trace().findIndex((t) => t.includes(needle));
  return {
    root, scriptsDir, userDataDir, calls, slept, cost, replies, io, helper, trace, at,
    pkg: (id = helper.pluginId()) => path.join(scriptsDir, id),
    settings: (): Record<string, unknown> => { try { return JSON.parse(fs.readFileSync(path.join(userDataDir, 'kwin-helper.json'), 'utf8')); } catch { return {}; } },
    plant(id: string, owner?: string | null) {
      const dir = path.join(scriptsDir, id);
      fs.mkdirSync(path.join(dir, 'contents', 'code'), { recursive: true });
      const meta: Record<string, unknown> = { KPlugin: { Id: id } };
      if (owner) meta['X-YouCoded-Profile'] = owner;
      fs.writeFileSync(path.join(dir, 'metadata.json'), JSON.stringify(meta));
    },
  };
}

describe('deciding whether this computer needs and can use the helper', () => {
  it.each([
    ['not Linux', { platform: 'darwin' }, { needed: false, supported: false, installed: false }],
    ['XWayland (windows can already be moved)', { ozonePlatform: 'x11' }, { needed: false, supported: true, installed: true }],
    ['an unreadable display setting', { ozonePlatform: '' }, { needed: false, supported: true, installed: true }],
    ['a KDE X11 session, with a helper left over from Wayland (so Remove stays visible)',
      { ozonePlatform: 'x11', readKdeSession: () => Promise.resolve(kde(6, false)) }, { needed: false, supported: false, installed: true }],
  ] as const)('status when the desktop is %s', async (_n, overrides, expected) => {
    const r = rig(overrides as Partial<KwinHelperIo>);
    expect(await r.helper.status()).toEqual(expected);
    if ('platform' in overrides) expect(r.calls).toHaveLength(0);
  });

  it('can still remove a helper on a desktop that no longer needs one', async () => {
    const r = rig({ ozonePlatform: 'x11' });
    fs.mkdirSync(r.pkg(), { recursive: true });
    expect((await r.helper.remove()).ok).toBe(true);
  });

  it.each([
    ['Plasma 5', kde(5, true), /5/],
    ['a KDE X11 session', kde(6, false), /./],
    ['KDE not answering', null, /./],
  ])('says why it is unsupported on %s, and refuses to install', async (_n, session, reason) => {
    const r = rig({ readKdeSession: () => Promise.resolve(session) });
    const status = await r.helper.status();
    expect(status).toMatchObject({ needed: true, supported: false });
    // KDE not answering must never claim a helper is installed
    if (session === null) expect(status.installed).toBe(false);
    expect(status.reason).toMatch(reason);
    const res = await r.helper.install();
    expect(res.ok).toBe(false);
    expect(res.error).toBe(status.reason); // the person sees KWin's own reason, not a generic one
    expect(fs.readdirSync(r.scriptsDir)).toEqual([]);
  });

  it('says KDE did not answer, which is neither "unsupported" nor "not installed"', async () => {
    const silent = rig({ readKdeSession: () => Promise.resolve(null) });
    expect((await silent.helper.status()).unanswered).toBe(true);
    const r = rig({ kdeCall: () => Promise.resolve({ ok: false as const, reason: 'timed out' }) });
    expect(await r.helper.status()).toMatchObject({ installed: false, unanswered: true });
    expect((await rig().helper.status()).unanswered).toBeUndefined();
  });

  it('a desktop with no KWin at all is unsupported, not unanswered, though it has qdbus', async () => {
    const status = await rig({ readKdeSession: () => Promise.resolve(null), kdeDesktop: false }).helper.status();
    expect(status).toMatchObject({ needed: true, supported: false, installed: false });
    expect(status.unanswered).toBeUndefined();
  });

  it('knows a KDE desktop from its environment, even after Electron renames it', () => {
    expect(isKdeDesktop({ XDG_CURRENT_DESKTOP: 'KDE' })).toBe(true);
    expect(isKdeDesktop({ KDE_FULL_SESSION: 'true' })).toBe(true);
    expect(isKdeDesktop({ XDG_CURRENT_DESKTOP: 'Unity', ORIGINAL_XDG_CURRENT_DESKTOP: 'KDE' })).toBe(true);
    expect(isKdeDesktop({ XDG_CURRENT_DESKTOP: 'ubuntu:GNOME' })).toBe(false);
    expect(isKdeDesktop({ XDG_CURRENT_DESKTOP: 'sway' })).toBe(false);
    expect(isKdeDesktop({})).toBe(false);
  });

  it('refuses to install where no helper is needed, writing nothing', async () => {
    const r = rig({ ozonePlatform: 'x11' });
    const res = await r.helper.install();
    expect(res.ok).toBe(false);
    expect(fs.readdirSync(r.scriptsDir)).toEqual([]);
  });

  it('keeps a stable per-profile name that never travels in a window title', async () => {
    const a = rig(); const b = rig();
    expect(a.helper.pluginId()).toMatch(/^youcodedbuddyhelper-[a-z0-9]{12}$/);
    expect(a.helper.pluginId()).toBe(new KwinHelper(a.io).pluginId());
    expect(a.helper.pluginId()).not.toBe(b.helper.pluginId());
    // A stored token wins even if the profile path changed, or the install would orphan its own package.
    fs.writeFileSync(path.join(b.userDataDir, 'kwin-helper.json'), JSON.stringify({ token: 'deadbeef' }));
    expect(b.helper.pluginId()).toBe('youcodedbuddyhelper-deadbeef');
    // And the caption grammar has no room for it.
    expect(bootHelper().add(new FakeWindow('YC:mascot@3,4@youcodedbuddyhelper-deadbeef')).position).toBe('0,0');
  });
});

describe('turning the helper on', () => {
  it('copies the package under this install’s name, enables it, unloads before reloading, and notes the version', async () => {
    const r = rig();
    expect(await r.helper.install()).toEqual({ ok: true });
    const id = r.helper.pluginId();
    expect(fs.existsSync(path.join(r.pkg(), 'contents', 'code', 'main.js'))).toBe(true);
    const meta = JSON.parse(fs.readFileSync(path.join(r.pkg(), 'metadata.json'), 'utf8'));
    expect(meta.KPlugin.Id).toBe(id);
    expect(meta.KPlugin.Id).not.toBe('youcodedbuddyhelper'); // the shipped placeholder must not survive
    expect(meta['X-YouCoded-Profile']).toBe(r.userDataDir);
    expect(r.calls.find((c) => c.kind === 'bin')?.args).toEqual(
      ['kwriteconfig6', '--file', 'kwinrc', '--group', 'Plugins', '--key', `${id}Enabled`, 'true']);
    // WHY: reconfigure alone does not reload a loaded script; KWin keeps the copy it parsed.
    expect(r.at('unloadScript')).toBeGreaterThanOrEqual(0);
    expect(r.at('reconfigure')).toBeGreaterThan(r.at('unloadScript'));
    expect(r.settings().helperLoadedVersion).toBe(r.helper.bundledVersion());
  });

  it('reads "installed" from what KWin says is running, not from files on disk', async () => {
    const r = rig();
    await r.helper.install();
    r.replies.isScriptLoaded = 'false\n';
    expect((await r.helper.status()).installed).toBe(false);
    r.replies.isScriptLoaded = 'true\n';
    expect((await r.helper.status()).installed).toBe(true);
  });

  it('waits for KWin to really start the script before saying it worked', async () => {
    // WHY: measured: reconfigure returns at once but the script shows as loaded ~200ms later.
    const r = rig();
    r.replies.loadedSequence = ['false', 'false', 'false', 'true']; // first answer is install's own status check
    expect(await r.helper.install()).toEqual({ ok: true });
    const trace = r.trace();
    expect(trace.slice(r.at('reconfigure')).filter((t) => t.includes('isScriptLoaded'))).toHaveLength(3);
    expect(r.slept).toEqual([50, 50]);
  });

  it('gives up on a script that never starts: bounded by the clock, package kept, no version recorded', async () => {
    const r = rig();
    r.replies.isScriptLoaded = 'false';
    expect((await r.helper.install()).ok).toBe(false);
    expect(r.settings().helperLoadedVersion).toBeUndefined(); // so the next launch repairs it
    expect(r.slept.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(5000);
    // A KWin that has not got to it yet is not a failed install: do not throw the files away.
    expect(fs.existsSync(path.join(r.pkg(), 'metadata.json'))).toBe(true);
    // Slow answers count against the clock, not a number of tries.
    const slow = rig();
    slow.replies.isScriptLoaded = 'false'; slow.cost.dbusMs = 4000;
    await slow.helper.install();
    expect(slow.slept.length).toBeLessThanOrEqual(2);
  });

  it.each([
    ['kwriteconfig6 fails', { kwriteconfigError: 'kwriteconfig6: command not found' }, 'command not found'],
    ['the reload fails on a fresh install', { reconfigure: { ok: false, error: 'Error: org.freedesktop.DBus.Error.ServiceUnknown' } }, 'ServiceUnknown'],
  ])('removes what it wrote and reports the real error when %s', async (_n, replies, expected) => {
    const r = rig();
    Object.assign(r.replies, replies);
    const res = await r.helper.install();
    expect(res.ok).toBe(false);
    expect(res.error).toContain(expected);
    expect(fs.readdirSync(r.scriptsDir)).toEqual([]); // never leave files with installed:false
    expect(r.settings().helperLoadedVersion).toBeUndefined();
  });
});

describe('keeping the helper up to date at launch', () => {
  async function installedThenOutdated() {
    const r = rig();
    await r.helper.install();
    const file = path.join(r.userDataDir, 'kwin-helper.json');
    fs.writeFileSync(file, JSON.stringify({ ...r.settings(), helperLoadedVersion: '0.9' }));
    r.calls.length = 0;
    return r;
  }

  it('re-installs when the bundled version is newer, and does nothing when it matches or was never asked for', async () => {
    const r = await installedThenOutdated();
    await r.helper.syncOnLaunch();
    expect(r.at('unloadScript')).toBeLessThan(r.at('reconfigure'));
    expect(r.settings().helperLoadedVersion).toBe(r.helper.bundledVersion());
    r.calls.length = 0;
    await r.helper.syncOnLaunch(); // versions now match
    expect(r.at('reconfigure')).toBe(-1);
    const fresh = rig(); // the person never turned it on
    await fresh.helper.syncOnLaunch();
    expect(fs.readdirSync(fresh.scriptsDir)).toEqual([]);
    expect(fresh.at('reconfigure')).toBe(-1);
  });

  it.each([
    ['the unload', { unloadScript: { ok: false, reason: 'Error: NoReply' } }, { unloadScript: { ok: true, stdout: 'true\n' } }],
    ['the reload', { reconfigure: { ok: false, error: 'Error: NoReply' } }, { reconfigure: { ok: true } }],
  ])('a failed update at %s keeps the old marker and files, and the next launch tries again', async (_n, failing, healed) => {
    const r = await installedThenOutdated();
    Object.assign(r.replies, failing);
    await r.helper.syncOnLaunch();
    expect(r.settings().helperLoadedVersion).toBe('0.9');
    expect(fs.existsSync(r.pkg())).toBe(true); // nothing to roll back to on an update
    Object.assign(r.replies, healed);
    r.calls.length = 0;
    await r.helper.syncOnLaunch();
    expect(r.at('reconfigure')).toBeGreaterThanOrEqual(0);
    expect(r.settings().helperLoadedVersion).toBe(r.helper.bundledVersion());
  });
});

describe('sweeping helpers left behind by other profiles', () => {
  const A = 'youcodedbuddyhelper-aaaa1111';
  const B = 'youcodedbuddyhelper-bbbb2222';

  it('unloads each orphan while its files still exist, deletes its config key, and reloads once at the end', async () => {
    const r = rig();
    r.plant(A); r.plant(B); r.plant('youcodedbuddyhelper');
    await r.helper.cleanOrphans();
    for (const id of [A, B]) {
      const unload = r.calls.find((c) => c.args.includes(id) && c.args.some((a) => a.endsWith('unloadScript')));
      expect(unload?.dirsPresent).toContain(id); // deleting first would leave KWin running the parsed copy
      expect(fs.existsSync(path.join(r.scriptsDir, id))).toBe(false);
    }
    // deleted, not set false, or a dead entry accrues per token forever
    expect(r.calls.find((c) => c.kind === 'bin' && c.args.includes(`${A}Enabled`))?.args.slice(-1)).toEqual(['--delete']);
    expect(r.calls.filter((c) => c.kind === 'void')).toHaveLength(1);
    expect(r.calls[r.calls.length - 1].kind).toBe('void');
  });

  it('leaves this install, other people’s scripts, and packages whose profile still exists alone', async () => {
    const r = rig();
    await r.helper.install();
    const liveProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-live-profile-'));
    roots.push(liveProfile);
    r.plant('tp-edges'); r.plant(A, liveProfile); // a dev instance's helper looks like an orphan but is running
    r.calls.length = 0;
    await r.helper.cleanOrphans();
    for (const keep of [r.helper.pluginId(), 'tp-edges', A]) expect(fs.existsSync(path.join(r.scriptsDir, keep))).toBe(true);
    expect(r.calls).toEqual([]);
  });

  it.each([['gone', path.join(os.tmpdir(), 'yc-profile-that-was-deleted')], ['not recorded', null]])(
    'sweeps a package whose profile is %s', async (_n, owner) => {
      const r = rig();
      r.plant(B, owner);
      await r.helper.cleanOrphans();
      expect(fs.existsSync(path.join(r.scriptsDir, B))).toBe(false);
    });

  it('does this at launch even where no helper is needed', async () => {
    const r = rig({ ozonePlatform: 'x11' });
    r.plant(A);
    await r.helper.syncOnLaunch();
    expect(fs.existsSync(path.join(r.scriptsDir, A))).toBe(false);
  });
});

describe('turning the helper off', () => {
  it('unloads, disables, reloads, deletes only this install’s files, and clears the version marker', async () => {
    const r = rig();
    await r.helper.install();
    r.plant('youcodedbuddyhelper-cccc3333', r.userDataDir);
    r.calls.length = 0;
    expect(await r.helper.remove()).toEqual({ ok: true });
    const id = r.helper.pluginId();
    const t = r.calls.map((c) => `${c.kind}:${c.args.join(' ')}`);
    const unload = t.findIndex((x) => x.includes('unloadScript'));
    const disable = t.findIndex((x) => x.includes(`${id}Enabled false`));
    const reconfigure = t.findIndex((x) => x.includes('reconfigure'));
    expect(unload).toBeGreaterThanOrEqual(0);
    expect(disable).toBeGreaterThan(unload);
    expect(reconfigure).toBeGreaterThan(disable);
    expect(r.calls[reconfigure].dirsPresent).toContain(id);
    expect(fs.existsSync(r.pkg())).toBe(false);
    expect(fs.existsSync(path.join(r.scriptsDir, 'youcodedbuddyhelper-cccc3333'))).toBe(true);
    expect(r.settings().helperLoadedVersion).toBeUndefined();
  });

  it.each([
    ['the script cannot be unloaded', { unloadScript: { ok: false, reason: 'Error: NoReply' } }, 'NoReply'],
    ['the reload fails', { reconfigure: { ok: false, error: 'Error: ServiceUnknown' } }, 'ServiceUnknown'],
  ])('keeps the files and reports the real error when %s', async (_n, failing, expected) => {
    const r = rig();
    await r.helper.install();
    Object.assign(r.replies, failing);
    const res = await r.helper.remove();
    expect(res.ok).toBe(false);
    expect(res.error).toContain(expected);
    expect(fs.existsSync(r.pkg())).toBe(true); // deleting would claim success while KWin kept running it
  });
});
