// The move of marketplace plugins into the app's own folder. Throwaway homes only.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';

let home: string; let origHome: string | undefined; let origProfile: string | undefined;
const claude = () => path.join(home, '.claude');
const oldRoot = () => path.join(claude(), 'plugins', 'marketplaces', 'youcoded');
const newRoot = () => path.join(home, '.youcoded', 'marketplace');
const w = (p: string, s: string) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const json = (p: string) => JSON.parse(fs.readFileSync(p, 'utf8'));

/** A home as the current app leaves it, with a hook that hard-codes the old address. */
function seedOldHome() {
  const dir = path.join(oldRoot(), 'plugins', 'demo');
  w(path.join(dir, '.claude-plugin', 'plugin.json'), '{"name":"demo","version":"1.0.0"}');
  w(path.join(dir, 'MINE.txt'), 'my edit');
  w(path.join(dir, 'hooks', 'run.sh'), 'echo hi');
  w(path.join(oldRoot(), '.claude-plugin', 'marketplace.json'), JSON.stringify({ name: 'youcoded', owner: { name: 'YouCoded' }, plugins: [{ name: 'demo', source: './plugins/demo' }] }));
  w(path.join(claude(), 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'demo@youcoded': [{ scope: 'user', installPath: dir }], 'other@elsewhere': [{ scope: 'user', installPath: '/x' }] } }));
  return dir;
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-home-'));
  origHome = process.env.HOME; origProfile = process.env.YOUCODED_PROFILE;
  process.env.HOME = home; process.env.USERPROFILE = home; delete process.env.YOUCODED_PROFILE;
  vi.resetModules();
});
afterEach(() => {
  process.env.HOME = origHome; delete process.env.USERPROFILE;
  if (origProfile === undefined) delete process.env.YOUCODED_PROFILE; else process.env.YOUCODED_PROFILE = origProfile;
  fs.rmSync(home, { recursive: true, force: true });
});

describe('moving plugins into the app folder', () => {
  it('moves the files, points Claude Code at them, and keeps the old address working', async () => {
    const old = seedOldHome();
    const reg = await import('../src/main/claude-code-registry');
    reg.moveToAppHome();

    const moved = path.join(newRoot(), 'plugins', 'demo');
    expect(fs.lstatSync(moved).isDirectory()).toBe(true);
    expect(fs.lstatSync(old).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(old, 'MINE.txt'), 'utf8')).toBe('my edit');
    expect(json(path.join(newRoot(), '.claude-plugin', 'marketplace.json')).plugins.map((p: any) => p.name)).toEqual(['demo']);
    expect(json(path.join(claude(), 'plugins', 'known_marketplaces.json')).youcoded).toMatchObject({ source: { source: 'directory', path: newRoot() }, installLocation: newRoot() });
    const db = json(path.join(claude(), 'plugins', 'installed_plugins.json'));
    expect(db.plugins['demo@youcoded'][0].installPath).toBe(moved);
    expect(db.plugins['other@elsewhere'][0].installPath).toBe('/x');
    expect(reg.listInstalledPluginDirs()).toEqual([moved]);
    expect(reg.pluginInstallDir('demo')).toBe(moved);
  });

  it('survives Claude Code deleting its whole marketplace folder', async () => {
    seedOldHome();
    const reg = await import('../src/main/claude-code-registry');
    reg.moveToAppHome();
    fs.rmSync(oldRoot(), { recursive: true, force: true });
    reg.moveToAppHome();
    expect(fs.existsSync(path.join(newRoot(), 'plugins', 'demo', 'MINE.txt'))).toBe(true);
    expect(fs.existsSync(path.join(oldRoot(), 'plugins', 'demo', 'MINE.txt'))).toBe(true);
  });

  it('adopts what an older app wrote afterwards and keeps the other copy', async () => {
    seedOldHome();
    const reg = await import('../src/main/claude-code-registry');
    reg.moveToAppHome();
    const old = path.join(oldRoot(), 'plugins', 'demo');
    fs.rmSync(old); // an older app's update replaces the link with a real folder
    w(path.join(old, 'plugin.json'), '{"name":"demo","version":"2.0.0"}');
    fs.utimesSync(old, new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));
    reg.moveToAppHome();
    expect(fs.existsSync(path.join(newRoot(), 'plugins', 'demo', 'plugin.json'))).toBe(true);
    const kept = fs.readdirSync(path.join(newRoot(), 'previous'));
    expect(fs.readFileSync(path.join(newRoot(), 'previous', kept[0], 'MINE.txt'), 'utf8')).toBe('my edit');
    expect(fs.lstatSync(old).isSymbolicLink()).toBe(true);
  });

  it('sets aside a plugin an older app removed, instead of bringing it back', async () => {
    const old = seedOldHome();
    w(path.join(claude(), 'youcoded-skills.json'), '{"packages":{}}');
    const reg = await import('../src/main/claude-code-registry');
    reg.moveToAppHome();
    fs.rmSync(old);
    w(path.join(claude(), 'plugins', 'installed_plugins.json'), '{"version":2,"plugins":{}}');
    reg.moveToAppHome();
    expect(reg.listInstalledPluginDirs()).toEqual([]);
    expect(fs.readdirSync(path.join(newRoot(), 'previous'))).toHaveLength(1);
  });

  it('puts everything back when one plugin cannot be moved the first time', async () => {
    const old = seedOldHome();
    w(path.join(oldRoot(), 'plugins', 'stuck', 'plugin.json'), '{"name":"stuck"}');
    const real = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation(((from: any, to: any) => {
      if (String(from).endsWith(`${path.sep}stuck`)) throw Object.assign(new Error('in use'), { code: 'EBUSY' });
      return real(from, to);
    }) as typeof fs.renameSync);
    const reg = await import('../src/main/claude-code-registry');
    reg.moveToAppHome();
    expect(fs.lstatSync(old).isDirectory()).toBe(true);
    expect(fs.existsSync(path.join(oldRoot(), 'plugins', 'stuck', 'plugin.json'))).toBe(true);
    expect(fs.existsSync(path.join(newRoot(), 'home.json'))).toBe(false);
    expect(reg.pluginInstallDir('demo')).toBe(old);
    vi.restoreAllMocks();
  });

  it('a dev copy never moves the real install', async () => {
    const old = seedOldHome();
    process.env.YOUCODED_PROFILE = 'dev';
    const reg = await import('../src/main/claude-code-registry');
    reg.moveToAppHome();
    expect(fs.lstatSync(old).isDirectory()).toBe(true);
    expect(fs.existsSync(newRoot())).toBe(false);
  });

  it('hooks and tools written with the old address are still removed with the plugin', async () => {
    const old = seedOldHome();
    const reg = await import('../src/main/claude-code-registry');
    reg.moveToAppHome();
    const { removePluginHooksInto } = await import('../src/main/hook-reconciler');
    const settings: any = { hooks: { Stop: [{ hooks: [{ type: 'command', command: `bash ${old}/hooks/run.sh` }] }] } };
    expect(removePluginHooksInto(settings, reg.pluginInstallDir('demo'), null)).toBe(1);
  });

  it('uninstalling takes the files and the old-address link', async () => {
    const old = seedOldHome();
    const reg = await import('../src/main/claude-code-registry');
    reg.moveToAppHome();
    const { uninstallPlugin } = await import('../src/main/plugin-installer');
    expect(await uninstallPlugin('demo')).toEqual({ ok: true });
    expect(fs.existsSync(path.join(newRoot(), 'plugins', 'demo'))).toBe(false);
    expect(() => fs.lstatSync(old)).toThrow();
  });
});
