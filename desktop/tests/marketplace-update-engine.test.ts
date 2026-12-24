// Update faults F1-F6 (docs: marketplace update investigation) and the no-lost-work rules of the
// update swap. All on throwaway homes.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { hasUpdate } from '../src/shared/update-available';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
let gitFails = '';
const gitCalls: string[] = [];

vi.mock('child_process', () => ({
  execFile: (file: string, args: string[], _o: unknown, cb: (e: Error | null, so: string, se: string) => void) => {
    if (file !== 'git') { cb(null, '', ''); return; }
    const line = args.join(' ');
    gitCalls.push(line);
    if (gitFails && line.includes(gitFails)) { cb(new Error('git failed'), '', 'no network'); return; }
    if (args[0] === 'clone') {
      const target = args[args.length - 1];
      fs.mkdirSync(path.join(target, '.claude-plugin'), { recursive: true });
      fs.writeFileSync(path.join(target, '.claude-plugin', 'plugin.json'), '{"name":"x","version":"2.0.0"}');
      fs.writeFileSync(path.join(target, 'NEW.txt'), 'new');
    }
    if (args.includes('rev-parse')) { cb(null, `${SHA_B}\n`, ''); return; }
    cb(null, '', '');
  },
}));

let home: string; let origHome: string | undefined;
const claude = () => path.join(home, '.claude');
const plugins = () => path.join(claude(), 'plugins', 'marketplaces', 'youcoded', 'plugins');
const previous = () => path.join(home, '.youcoded', 'marketplace', 'previous');
const listed = (id: string, extra: Record<string, unknown> = {}) => ({
  id, type: 'plugin', displayName: id, description: '', category: 'other', prompt: `/${id}`,
  version: '1.0.0', sourceType: 'url', sourceRef: 'https://github.com/o/r.git', sourceMarketplace: 'anthropic',
  catalog: { sourceCommit: SHA_B }, ...extra,
});

function seed(dir: string, version = '1.0.0') {
  fs.mkdirSync(path.join(dir, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.claude-plugin', 'plugin.json'), `{"name":"x","version":"${version}"}`);
  fs.writeFileSync(path.join(dir, 'OLD.txt'), 'old');
  return dir;
}

async function provider(entries: unknown[]) {
  const cache = path.join(claude(), 'youcoded-marketplace-cache');
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(path.join(cache, 'catalog.json'), JSON.stringify({ fetchedAt: Date.now(), data: entries }));
  const { LocalSkillProvider } = await import('../src/main/skill-provider');
  return new LocalSkillProvider();
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-engine-'));
  origHome = process.env.HOME;
  process.env.HOME = home; process.env.USERPROFILE = home;
  process.env.YOUCODED_BLOCKLIST_URL = '';
  gitFails = ''; gitCalls.length = 0;
  vi.resetModules();
});
afterEach(() => {
  process.env.HOME = origHome; delete process.env.USERPROFILE; delete process.env.YOUCODED_BLOCKLIST_URL;
  fs.rmSync(home, { recursive: true, force: true });
});

describe('the update rule', () => {
  it('F1: never compares the invented counter for another author\'s plugin', () => {
    const l = { version: '1.0.4', sourceType: 'url', sourceMarketplace: 'anthropic', catalog: { sourceCommit: SHA_B } };
    expect(hasUpdate(l, { version: '6.1.1', commit: SHA_A })).toBe(true);
    expect(hasUpdate(l, { version: '1.0.0', commit: SHA_B })).toBe(false);
  });
  it('F2: an install with no recorded commit is offered the listed one', () => {
    expect(hasUpdate({ sourceType: 'git-subdir', catalog: { sourceCommit: SHA_B } }, { version: '1.0.0' })).toBe(true);
    expect(hasUpdate({ sourceType: 'git-subdir' }, { version: '1.0.0' })).toBe(false);
  });
  it('the folder tree hash wins when both sides have it', () => {
    const l = { sourceType: 'local', sourceMarketplace: 'anthropic', catalog: { sourceCommit: SHA_B, sourceTree: 't1' } };
    expect(hasUpdate(l, { commit: SHA_A, tree: 't1' })).toBe(false);
    expect(hasUpdate(l, { commit: SHA_B, tree: 't0' })).toBe(true);
  });
  it('our own plugins still compare real versions', () => {
    const l = { version: '1.1.0', sourceType: 'local', sourceMarketplace: 'youcoded' };
    expect(hasUpdate(l, { version: '1.0.0' })).toBe(true);
    expect(hasUpdate(l, { version: '1.1.0' })).toBe(false);
  });
});

describe('update', () => {
  it('updates another author\'s git plugin at the listed commit and tells Claude Code the new version', async () => {
    seed(path.join(plugins(), 'x'));
    const p = await provider([listed('x')]);
    p.configStore.recordPackageInstall('x', { version: '1.0.0', source: 'marketplace', installedAt: '', removable: true, components: [{ type: 'plugin', path: path.join(plugins(), 'x') }] });
    fs.mkdirSync(path.join(claude(), 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(claude(), 'settings.json'), '{"enabledPlugins":{"x@youcoded":false}}');

    const r = await p.update('x');

    expect(r).toMatchObject({ ok: true, newVersion: '2.0.0' });
    expect(fs.existsSync(path.join(plugins(), 'x', 'NEW.txt'))).toBe(true);
    const reg = JSON.parse(fs.readFileSync(path.join(claude(), 'plugins', 'installed_plugins.json'), 'utf8'));
    expect(reg.plugins['x@youcoded'][0].version).toBe('2.0.0');
    // A plugin the person switched off stays off.
    expect(JSON.parse(fs.readFileSync(path.join(claude(), 'settings.json'), 'utf8')).enabledPlugins['x@youcoded']).toBe(false);
    expect(p.configStore.getPackage('x')?.commit).toBe(SHA_B);
  });

  it('keeps the old folder when the person changed it, and drops it when they did not', async () => {
    const p = await provider([listed('x'), listed('y')]);
    await p.install('x'); await p.install('y');
    fs.writeFileSync(path.join(plugins(), 'x', 'MINE.txt'), 'my edit');

    const changed = await p.update('x', true);
    const untouched = await p.update('y');

    expect(changed.keptCopy).toBeTruthy();
    expect(fs.readFileSync(path.join(changed.keptCopy!, 'MINE.txt'), 'utf8')).toBe('my edit');
    expect(untouched.keptCopy).toBeUndefined();
    expect(fs.readdirSync(previous())).toHaveLength(1);
  });

  it('F3: an update of our own plugin fetches first, and fails out loud when it cannot', async () => {
    seed(path.join(plugins(), 'x'));
    const repo = path.join(claude(), 'youcoded-marketplace-cache', 'wecoded-marketplace');
    seed(path.join(repo, 'plugins', 'x'), '1.0.0');
    fs.mkdirSync(path.join(repo, '.git'));
    const p = await provider([listed('x', { sourceType: 'local', sourceRef: 'plugins/x', sourceMarketplace: 'youcoded', version: '2.0.0', catalog: {} })]);
    p.configStore.recordPackageInstall('x', { version: '1.0.0', source: 'marketplace', installedAt: '', removable: true, components: [{ type: 'plugin', path: path.join(plugins(), 'x') }] });
    gitFails = 'fetch';

    const r = await p.update('x');

    expect(r.ok).toBe(false);
    expect(r.error).toContain('Could not download the new version');
    expect(fs.existsSync(path.join(plugins(), 'x', 'OLD.txt'))).toBe(true);
  });

  it('F2: the launch repair reads a cloned plugin\'s commit from disk', async () => {
    const dir = seed(path.join(plugins(), 'x'));
    fs.mkdirSync(path.join(dir, '.git'));
    fs.writeFileSync(path.join(dir, '.git', 'HEAD'), `${SHA_A}\n`);
    const p = await provider([]);
    p.configStore.recordPackageInstall('x', { version: '1.0.0', source: 'marketplace', installedAt: '', removable: true, components: [{ type: 'plugin', path: dir }] });
    await p.repairPackageVersions();
    expect(p.configStore.getPackage('x')?.commit).toBe(SHA_A);
  });
});

describe('recovery after a kill mid-swap', () => {
  it('puts the only copy back, and clears real leftovers', async () => {
    seed(path.join(plugins(), '.old-x-999999'));
    seed(path.join(plugins(), '.upgrade-x-999999'), '2.0.0');
    seed(path.join(plugins(), 'y'));
    seed(path.join(plugins(), '.old-y-999999'), '0.9.0');
    const { sweepStaleUpgradeDirs } = await import('../src/main/plugin-installer');
    await sweepStaleUpgradeDirs();
    expect(fs.readdirSync(plugins()).sort()).toEqual(['x', 'y']);
    expect(fs.readdirSync(previous())).toHaveLength(1);
    expect(fs.existsSync(path.join(plugins(), 'x', 'OLD.txt'))).toBe(true);
  });

  it('keeps a replaced copy a kill left behind, since it may hold edits', async () => {
    seed(path.join(plugins(), 'y'), '2.0.0');
    seed(path.join(plugins(), '.old-y~5-999999'));
    const { sweepStaleUpgradeDirs } = await import('../src/main/plugin-installer');
    await sweepStaleUpgradeDirs();
    expect(fs.readdirSync(plugins())).toEqual(['y']);
    expect(fs.readdirSync(previous())).toHaveLength(1);
  });

  it('a failed download leaves no half-installed folder', async () => {
    gitFails = 'checkout';
    const p = await provider([listed('x')]);
    const r = await p.install('x');
    expect(r.status).toBe('failed');
    expect(fs.readdirSync(plugins())).toEqual([]);
  });
});

describe('the list of waiting updates', () => {
  it('names what has changed, and marks edits and new abilities', async () => {
    const entry = listed('x', { catalog: { sourceCommit: SHA_B, capabilities: [{ kind: 'network', label: 'Connects to the internet' }, { kind: 'adds', label: 'Adds 1 skill' }] } });
    const p = await provider([entry, listed('y')]);
    await p.install('x'); await p.install('y');
    p.configStore.updatePackageVersion('x', '1.0.0', SHA_A, { abilities: [] });
    fs.writeFileSync(path.join(plugins(), 'x', 'MINE.txt'), 'mine');

    expect(await p.listUpdates()).toEqual([{ id: 'x', name: 'x', kind: 'skill', changed: true, abilities: ['Connects to the internet'] }]);

    // The same question stops the update itself, until it is answered.
    expect(await p.update('x')).toMatchObject({ ok: false, needsOk: { id: 'x', changed: true } });
    expect(fs.existsSync(path.join(plugins(), 'x', 'MINE.txt'))).toBe(true);
  });
});

describe('your own version', () => {
  it('is a separate copy that remembers its origin, and removing it keeps the work', async () => {
    const p = await provider([listed('x')]);
    await p.install('x');
    const made = await p.createOwn('x', 'My X!');
    expect(made).toEqual({ ok: true, id: 'my-x' });
    expect(p.configStore.getPackages()['my-x']).toMatchObject({ name: 'My X!', source: 'user', basedOn: { id: 'x', name: 'x' } });
    expect(await p.createOwn('x', 'My X')).toMatchObject({ ok: false });

    fs.writeFileSync(path.join(plugins(), 'my-x', 'WORK.txt'), 'mine');
    await p.uninstall('my-x');
    expect(fs.existsSync(path.join(plugins(), 'my-x'))).toBe(false);
    const kept = fs.readdirSync(previous()).find((n) => n.startsWith('my-x'))!;
    expect(fs.readFileSync(path.join(previous(), kept, 'WORK.txt'), 'utf8')).toBe('mine');
  });
});
