// The move of marketplace plugins into the app's own folder. Throwaway homes only.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';

let home: string; let origHome: string | undefined; let origProfile: string | undefined; let origUserProfile: string | undefined;
const claude = () => path.join(home, '.claude');
const oldRoot = () => path.join(claude(), 'plugins', 'marketplaces', 'youcoded');
const newRoot = () => path.join(home, '.youcoded', 'marketplace', 'claude-code');
const w = (p: string, s: string) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const json = (p: string) => JSON.parse(fs.readFileSync(p, 'utf8'));
const read = (p: string) => fs.readFileSync(p, 'utf8');
const isLink = (p: string) => fs.lstatSync(p).isSymbolicLink();
const registry = () => import('../src/main/claude-code-registry');
const known = () => json(path.join(claude(), 'plugins', 'known_marketplaces.json')).youcoded;
const installed = () => json(path.join(claude(), 'plugins', 'installed_plugins.json')).plugins;

/** A home as YouCoded 1.3.6 leaves it: a hand edit and a hook script that is called by its old address. */
function seedOldHome() {
  const dir = path.join(oldRoot(), 'plugins', 'demo');
  w(path.join(dir, '.claude-plugin', 'plugin.json'), '{"name":"demo","version":"1.0.0"}');
  w(path.join(dir, 'MINE.txt'), 'my edit');
  w(path.join(dir, 'hooks', 'run.sh'), 'echo hi');
  w(path.join(oldRoot(), '.claude-plugin', 'marketplace.json'), JSON.stringify({ name: 'youcoded', owner: { name: 'YouCoded' }, plugins: [{ name: 'demo', source: './plugins/demo' }] }));
  w(path.join(claude(), 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: {
    'demo@youcoded': [{ scope: 'user', installPath: dir }],
    'cached@youcoded': [{ scope: 'user', installPath: path.join(claude(), 'plugins', 'cache', 'x') }],
    'other@elsewhere': [{ scope: 'user', installPath: '/x' }],
  } }));
  w(path.join(claude(), 'plugins', 'known_marketplaces.json'), JSON.stringify({ youcoded: { source: { source: 'github', repo: 'itsdestin/wecoded-marketplace' }, installLocation: oldRoot(), autoUpdate: false } }));
  return dir;
}

/** The files a plugin holds, whichever address is asked. */
const intact = (dir: string) => { expect(read(path.join(dir, 'MINE.txt'))).toBe('my edit'); expect(read(path.join(dir, 'hooks', 'run.sh'))).toBe('echo hi'); };

function failing(name: 'renameSync' | 'symlinkSync' | 'cpSync', when: (a: string, b: string) => boolean, code: string) {
  const real = fs[name] as (...a: any[]) => any;
  return vi.spyOn(fs, name).mockImplementation(((a: any, b: any, c: any) => {
    if (when(String(a), String(b))) throw Object.assign(new Error(code), { code });
    return real(a, b, c);
  }) as any);
}

beforeEach(() => {
  // A space and non-English letters: the path every registry and link has to carry.
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yc hôme ñ-')));
  origHome = process.env.HOME; origProfile = process.env.YOUCODED_PROFILE; origUserProfile = process.env.USERPROFILE;
  process.env.HOME = home; process.env.USERPROFILE = home; delete process.env.YOUCODED_PROFILE;
  vi.resetModules();
});
afterEach(() => {
  vi.restoreAllMocks();
  process.env.HOME = origHome;
  // Windows reads the home folder from USERPROFILE: put it back, never drop it.
  if (origUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = origUserProfile;
  if (origProfile === undefined) delete process.env.YOUCODED_PROFILE; else process.env.YOUCODED_PROFILE = origProfile;
  fs.rmSync(home, { recursive: true, force: true });
});

describe('moving plugins into the app folder', () => {
  it('moves the whole folder, leaves one link at the old address and points Claude Code at it', async () => {
    const old = seedOldHome();
    const reg = await registry();
    reg.moveToAppHome();

    const moved = path.join(newRoot(), 'plugins', 'demo');
    expect(isLink(oldRoot())).toBe(true);
    // Claude Code refuses a plugin folder that is itself a link, so each one must stay a real folder.
    expect(isLink(moved)).toBe(false);
    expect(fs.lstatSync(old).isDirectory()).toBe(true);
    intact(moved); intact(old);
    expect(json(path.join(newRoot(), '.claude-plugin', 'marketplace.json')).plugins.map((p: any) => p.name)).toEqual(['demo']);
    expect(known()).toMatchObject({ source: { source: 'directory', path: newRoot() }, installLocation: newRoot() });
    expect(installed()['demo@youcoded'][0].installPath).toBe(moved);
    expect(installed()['cached@youcoded'][0].installPath).toBe(path.join(claude(), 'plugins', 'cache', 'x'));
    expect(installed()['other@elsewhere'][0].installPath).toBe('/x');
    expect(reg.listInstalledPluginDirs()).toEqual([moved]);
    expect(reg.pluginInstallDir('demo')).toBe(moved);
  });

  it('works as 1.3.6 after moving back, and is taken up again', async () => {
    const old = seedOldHome();
    const reg = await registry();
    reg.moveToAppHome();
    // What 1.3.6 does: lists real folders under the old address, installs there, repoints the marketplace.
    expect(fs.readdirSync(path.join(oldRoot(), 'plugins'), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)).toEqual(['demo']);
    w(path.join(oldRoot(), 'plugins', 'later', 'plugin.json'), '{"name":"later"}');
    w(path.join(claude(), 'plugins', 'known_marketplaces.json'), JSON.stringify({ youcoded: { source: { source: 'github', repo: 'r' }, installLocation: oldRoot() } }));
    reg.moveToAppHome();
    expect(known()).toMatchObject({ source: { source: 'directory' }, installLocation: newRoot() });
    expect(reg.listInstalledPluginDirs().map((d) => path.basename(d)).sort()).toEqual(['demo', 'later']);
    intact(old);
  });

  it('a kill between the move and the link is finished next launch', async () => {
    const old = seedOldHome();
    const reg = await registry();
    fs.mkdirSync(path.dirname(newRoot()), { recursive: true });
    fs.renameSync(oldRoot(), newRoot()); // killed here
    reg.moveToAppHome();
    expect(isLink(oldRoot())).toBe(true);
    intact(old);
    expect(reg.listInstalledPluginDirs()).toHaveLength(1);
  });

  it('puts the folder straight back when the link cannot be made', async () => {
    const old = seedOldHome();
    failing('symlinkSync', () => true, 'EPERM');
    const reg = await registry();
    reg.moveToAppHome();
    expect(isLink(oldRoot())).toBe(false);
    intact(old);
    expect(fs.existsSync(newRoot())).toBe(false);
    expect(known().installLocation).toBe(oldRoot());
    expect(reg.pluginInstallDir('demo')).toBe(old);
  });

  it('leaves everything where it is when the folder is in use or read-only', async () => {
    const old = seedOldHome();
    failing('renameSync', (a) => a === oldRoot(), 'EBUSY');
    (await registry()).moveToAppHome();
    intact(old);
    expect(fs.existsSync(newRoot())).toBe(false);
    expect(installed()['demo@youcoded'][0].installPath).toBe(old);
  });

  it('copies across disks, and leaves no copy behind', async () => {
    const old = seedOldHome();
    failing('renameSync', (a, b) => a === oldRoot() && b === newRoot(), 'EXDEV');
    const copy = vi.spyOn(fs, 'cpSync');
    (await registry()).moveToAppHome();
    // Without a filter Node copies natively, which crashes on Windows for this home's "ñ".
    expect(copy.mock.calls.map((c) => typeof c[2]?.filter)).toEqual(['function']);
    expect(isLink(oldRoot())).toBe(true);
    intact(old);
    expect(fs.readdirSync(path.dirname(oldRoot()))).toEqual(['youcoded']);
    expect(fs.readdirSync(path.dirname(newRoot()))).toEqual(['claude-code']);
  });

  it('a disk that fills during the copy changes nothing and keeps no half copy', async () => {
    const old = seedOldHome();
    failing('renameSync', (a, b) => a === oldRoot() && b === newRoot(), 'EXDEV');
    vi.spyOn(fs, 'cpSync').mockImplementation(((_from: any, to: any) => {
      w(path.join(String(to), 'half'), 'x');
      throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    }) as any);
    (await registry()).moveToAppHome();
    expect(isLink(oldRoot())).toBe(false);
    intact(old);
    expect(fs.readdirSync(path.dirname(newRoot()))).toEqual([]);
  });

  it('keeps a hand-made shortcut that leaves the folder pointing at the same place', async () => {
    const old = seedOldHome();
    w(path.join(home, 'my notes', 'n.txt'), 'note');
    fs.symlinkSync(path.relative(old, path.join(home, 'my notes', 'n.txt')), path.join(old, 'out'));
    fs.symlinkSync('MINE.txt', path.join(old, 'in'));
    (await registry()).moveToAppHome();
    expect(read(path.join(newRoot(), 'plugins', 'demo', 'out'))).toBe('note');
    expect(fs.readlinkSync(path.join(newRoot(), 'plugins', 'demo', 'in'))).toBe('MINE.txt');
  });

  it('leaves a folder someone else made into a link alone', async () => {
    const old = seedOldHome();
    const theirs = path.join(home, 'dotfiles', 'youcoded');
    fs.mkdirSync(path.dirname(theirs), { recursive: true });
    fs.renameSync(oldRoot(), theirs);
    fs.symlinkSync(theirs, oldRoot(), 'junction');
    (await registry()).moveToAppHome();
    expect(fs.realpathSync(oldRoot())).toBe(theirs);
    expect(fs.existsSync(newRoot())).toBe(false);
    intact(old);
  });

  it('relinks a dead link of ours left by another home (a ~/.claude copied from another computer)', async () => {
    fs.mkdirSync(path.dirname(oldRoot()), { recursive: true });
    fs.symlinkSync(path.join(home, 'someone-else', '.youcoded', 'marketplace', 'claude-code'), oldRoot(), 'junction');
    const reg = await registry();
    reg.moveToAppHome();
    expect(fs.realpathSync(oldRoot())).toBe(newRoot());
    // Installs have somewhere to go again.
    fs.mkdirSync(path.join(reg.pluginInstallDir('demo')), { recursive: true });
  });

  it('leaves a dead link somewhere else alone (an unplugged drive)', async () => {
    fs.mkdirSync(path.dirname(oldRoot()), { recursive: true });
    fs.symlinkSync(path.join(home, 'usb', 'plugins-here'), oldRoot(), 'junction');
    (await registry()).moveToAppHome();
    expect(fs.readlinkSync(oldRoot())).toBe(path.join(home, 'usb', 'plugins-here'));
    expect(fs.existsSync(newRoot())).toBe(false);
  });

  it('takes in what appeared in a new real folder at the old address, and keeps the whole folder', async () => {
    seedOldHome();
    const reg = await registry();
    reg.moveToAppHome();
    fs.rmSync(oldRoot()); // Claude Code's "marketplace remove" takes the link
    const again = path.join(oldRoot(), 'plugins');
    w(path.join(again, 'demo', 'plugin.json'), '{"name":"demo","version":"2.0.0"}');
    w(path.join(again, 'extra', 'plugin.json'), '{"name":"extra"}');
    w(path.join(oldRoot(), '.claude-plugin', 'marketplace.json'), JSON.stringify({ name: 'youcoded', plugins: [{ name: 'extra', source: './plugins/extra' }] }));
    fs.utimesSync(path.join(again, 'demo'), new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));
    reg.moveToAppHome();

    expect(isLink(oldRoot())).toBe(true);
    expect(reg.listInstalledPluginDirs().map((d) => path.basename(d)).sort()).toEqual(['demo', 'extra']);
    expect(json(path.join(newRoot(), 'plugins', 'demo', 'plugin.json')).version).toBe('2.0.0');
    expect(json(path.join(newRoot(), '.claude-plugin', 'marketplace.json')).plugins.map((p: any) => p.name)).toEqual(['demo', 'extra']);
    const previous = path.join(home, '.youcoded', 'marketplace', 'previous');
    const edited = fs.readdirSync(previous).find((n) => n.startsWith('demo-'))!;
    expect(read(path.join(previous, edited, 'MINE.txt'))).toBe('my edit');
    expect(fs.readdirSync(previous).some((n) => n.startsWith('old-marketplace-folder-'))).toBe(true);
  });

  it('a disk that fills while taking in a newer copy leaves the plugin that was there', async () => {
    seedOldHome();
    const reg = await registry();
    reg.moveToAppHome();
    fs.rmSync(oldRoot()); // the link
    const newer = path.join(oldRoot(), 'plugins', 'demo');
    w(path.join(newer, 'plugin.json'), '{"name":"demo"}');
    fs.utimesSync(newer, new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));
    failing('cpSync', (from) => from === newer, 'ENOSPC');
    reg.moveToAppHome();
    intact(path.join(newRoot(), 'plugins', 'demo'));
  });

  it('a fresh download Claude Code put at the old address never replaces the person\'s own copy', async () => {
    seedOldHome();
    const reg = await registry();
    reg.moveToAppHome();
    // Claude Code 2.1.250 and older, after 1.3.6 pointed it back: "marketplace update" swaps the link
    // for a clone of the whole public marketplace, every file newer than the person's.
    fs.rmSync(oldRoot());
    w(path.join(oldRoot(), '.git', 'HEAD'), 'ref: refs/heads/master');
    w(path.join(oldRoot(), 'plugins', 'demo', 'MINE.txt'), 'as published');
    w(path.join(oldRoot(), 'plugins', 'never-installed', 'plugin.json'), '{"name":"never-installed"}');
    w(path.join(oldRoot(), '.claude-plugin', 'marketplace.json'), JSON.stringify({ name: 'youcoded', plugins: [{ name: 'demo', source: './plugins/demo' }, { name: 'never-installed', source: './plugins/never-installed' }] }));
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(path.join(oldRoot(), 'plugins', 'demo'), later, later);
    reg.moveToAppHome();

    expect(isLink(oldRoot())).toBe(true);
    intact(path.join(newRoot(), 'plugins', 'demo'));
    expect(reg.listInstalledPluginDirs().map((d) => path.basename(d))).toEqual(['demo']);
    expect(json(path.join(newRoot(), '.claude-plugin', 'marketplace.json')).plugins.map((p: any) => p.name)).toEqual(['demo']);
  });

  it('a fresh computer gets the folder and the link, and tells Claude Code nothing yet', async () => {
    const reg = await registry();
    reg.moveToAppHome();
    expect(isLink(oldRoot())).toBe(true);
    expect(reg.pluginInstallDir('demo')).toBe(path.join(newRoot(), 'plugins', 'demo'));
    expect(fs.existsSync(path.join(claude(), 'plugins', 'known_marketplaces.json'))).toBe(false);
  });

  it('a dev copy never moves the real install', async () => {
    seedOldHome();
    process.env.YOUCODED_PROFILE = 'dev';
    (await registry()).moveToAppHome();
    expect(isLink(oldRoot())).toBe(false);
    expect(fs.existsSync(path.join(home, '.youcoded'))).toBe(false);
  });

  it('hooks and tools written with the old address are still removed with the plugin', async () => {
    const old = seedOldHome();
    const reg = await registry();
    reg.moveToAppHome();
    const { removePluginHooksInto } = await import('../src/main/hook-reconciler');
    // Quoted because of the space in the home folder, and the ~ form the marketplace's own texts use.
    const tilde = '~/.claude/plugins/marketplaces/youcoded/plugins/demo/hooks/run.sh';
    const settings: any = { hooks: { Stop: [{ hooks: [{ type: 'command', command: `bash "${old}/hooks/run.sh"` }, { type: 'command', command: `bash ${tilde}` }, { type: 'command', command: `bash "${home}/mine.sh"` }] }] } };
    expect(removePluginHooksInto(settings, reg.pluginInstallDir('demo'), null)).toBe(2);
  });

  it('uninstalling takes the files from both addresses', async () => {
    const old = seedOldHome();
    const reg = await registry();
    reg.moveToAppHome();
    const { uninstallPlugin } = await import('../src/main/plugin-installer');
    expect(await uninstallPlugin('demo')).toEqual({ ok: true });
    expect(fs.existsSync(path.join(newRoot(), 'plugins', 'demo'))).toBe(false);
    expect(fs.existsSync(old)).toBe(false);
  });
});
