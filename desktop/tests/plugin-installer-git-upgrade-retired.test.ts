// Pins: a failed cleanup of the old plugin folder after a git update must not fail the update,
// and a leftover old folder must not block the next update.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';

const FULL_SHA = 'abc1234ffffffffffffffffffffffffffffffff';
vi.mock('child_process', () => ({
  execFile: (file: string, args: string[], _o: unknown, cb: (e: Error | null, so: string, se: string) => void) => {
    if (file !== 'git') { cb(null, '', ''); return; }
    if (args[0] === 'clone') {
      const target = args[args.length - 1];
      fs.mkdirSync(path.join(target, '.claude-plugin'), { recursive: true });
      fs.writeFileSync(path.join(target, '.claude-plugin', 'plugin.json'), '{"name":"x","version":"2.0.0"}');
      fs.writeFileSync(path.join(target, 'NEW.txt'), 'new');
    }
    if (args.includes('rev-parse')) { cb(null, `${FULL_SHA}\n`, ''); return; }
    cb(null, '', '');
  },
}));

let home: string; let origHome: string | undefined;
const pluginsDir = () => path.join(home, '.claude', 'plugins', 'marketplaces', 'youcoded', 'plugins');
function seed(id: string) {
  const dir = path.join(pluginsDir(), id);
  fs.mkdirSync(path.join(dir, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.claude-plugin', 'plugin.json'), '{"name":"x","version":"1.0.0"}');
  fs.writeFileSync(path.join(dir, 'OLD.txt'), 'old');
  return dir;
}
const entry = { id: 'r1', sourceType: 'url', sourceRef: 'https://github.com/o/r.git', sourceCommit: 'abc1234' } as any;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-gitret-'));
  origHome = process.env.HOME;
  process.env.HOME = home; process.env.USERPROFILE = home;
  vi.resetModules();
});
afterEach(() => {
  vi.restoreAllMocks();
  process.env.HOME = origHome; delete process.env.USERPROFILE;
  fs.rmSync(home, { recursive: true, force: true });
});

describe('upgradePluginFromGit retired folder', () => {
  it('still reports success when deleting the old tree fails', async () => {
    const { upgradePluginFromGit } = await import('../src/main/plugin-installer');
    const dir = seed('r1');
    const real = fs.rmSync;
    vi.spyOn(fs, 'rmSync').mockImplementation(((p: any, o: any) => {
      // Only fail once the swap has put the new files live (the final cleanup).
      if (String(p).includes('.old-r1-') && fs.existsSync(path.join(dir, 'NEW.txt'))) {
        throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      }
      return real(p, o);
    }) as any);
    const r = await upgradePluginFromGit(entry);
    expect(r).toMatchObject({ status: 'installed', commit: FULL_SHA });
  });

  it('is not blocked by a leftover retired folder', async () => {
    const { upgradePluginFromGit } = await import('../src/main/plugin-installer');
    const dir = seed('r1');
    const left = path.join(pluginsDir(), `.old-r1-${process.pid}`);
    fs.mkdirSync(left, { recursive: true });
    fs.writeFileSync(path.join(left, 'stuck.txt'), 'x');
    const r = await upgradePluginFromGit(entry);
    expect(r).toMatchObject({ status: 'installed' });
    expect(fs.existsSync(path.join(dir, 'NEW.txt'))).toBe(true);
  });
});
