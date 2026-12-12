// WHY: a plugin source folder that is itself a symlink out of the marketplace clone must never be
// copied into the plugin folder (audit SC-10) - otherwise ~/.ssh-style files end up where the model reads them.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';

let home: string; let origHome: string | undefined;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-srclink-')); origHome = process.env.HOME;
  process.env.HOME = home; process.env.USERPROFILE = home; vi.resetModules();
});
afterEach(() => { process.env.HOME = origHome; delete process.env.USERPROFILE; fs.rmSync(home, { recursive: true, force: true }); });

describe('symlinked plugin source folder', () => {
  it('upgradePluginFromLocal refuses a sourceRef that is a symlink outside the cache clone', async () => {
    const mod = await import('../src/main/plugin-installer');
    const cache = path.join(home, '.claude', 'youcoded-marketplace-cache', 'wecoded-marketplace');
    const outside = path.join(home, 'outside'); fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'id_rsa'), 'PRIVATE');
    fs.mkdirSync(cache, { recursive: true });
    fs.symlinkSync(outside, path.join(cache, 'evil'), 'dir');
    const r = await mod.upgradePluginFromLocal('evilplug', 'evil', 'youcoded');
    expect(r.status).toBe('failed');
    const dest = path.join(home, '.claude', 'plugins', 'marketplaces', 'youcoded', 'plugins', 'evilplug');
    expect(fs.existsSync(path.join(dest, 'id_rsa'))).toBe(false);
  });
});
