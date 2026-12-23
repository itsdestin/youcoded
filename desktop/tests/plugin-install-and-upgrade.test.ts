// Installing and updating marketplace plugins (src/main/plugin-installer.ts), through the real
// installer with only `git` faked. Each test follows one thing a person does: press Install,
// press Update, or have the app refuse something unsafe.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';

const calls: string[][] = [];
const fetchedShas = new Set<string>();
let failWhen: { match: string; output: string } | null = null;
const FULL_SHA = 'e91a6c0ffffffffffffffffffffffffffffffff';

// The installer shells out with execFile('git', argv, opts, cb); replacing child_process is the only seam.
vi.mock('child_process', async (orig) => ({
  ...await orig<typeof import('child_process')>(), // spawnSync stays real
  execFile: (file: string, args: string[], _o: unknown, cb: (e: Error | null, so: string, se: string) => void) => {
    if (file !== 'git') { cb(null, '', ''); return; }
    calls.push(args);
    if (failWhen && args.join(' ').includes(failWhen.match)) {
      cb(Object.assign(new Error('git failed'), { code: 1 }), '', failWhen.output); return;
    }
    if (args[0] === 'clone') { // a clone must produce the folder the installer then inspects
      const target = args[args.length - 1];
      fs.mkdirSync(path.join(target, '.claude-plugin'), { recursive: true });
      fs.writeFileSync(path.join(target, '.claude-plugin', 'plugin.json'), '{"name":"x","version":"2.0.0"}');
      fs.writeFileSync(path.join(target, 'NEW.txt'), 'new');
    }
    if (args[2] === 'sparse-checkout' && args[3] === 'set') {
      const sub = path.join(args[1], args[4]);
      fs.mkdirSync(sub, { recursive: true });
      fs.writeFileSync(path.join(sub, 'plugin.json'), '{"name":"y","version":"2.0.0"}');
      fs.writeFileSync(path.join(sub, 'NEW.txt'), 'new');
    }
    if (args.includes('--verify')) { // only a commit this fake has fetched is "known", like a shallow clone
      const sha = args[args.length - 1].replace('^{commit}', '');
      if (fetchedShas.has(sha)) { cb(null, `${sha}\n`, ''); return; }
      cb(Object.assign(new Error('unknown'), { code: 1 }), '', ''); return;
    }
    if (args.includes('fetch')) fetchedShas.add(args[args.length - 1]);
    if (args.includes('rev-parse')) { cb(null, `${FULL_SHA}\n`, ''); return; }
    if (args.includes('checkout') && args.includes('--')) fs.mkdirSync(path.join(args[1], args[args.length - 1]), { recursive: true });
    cb(null, '', '');
  },
}));

let home: string; let origHome: string | undefined;
const w = (p: string, s: string) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const cacheDir = () => path.join(home, '.claude', 'youcoded-marketplace-cache', 'wecoded-marketplace');
const pluginsDir = () => path.join(home, '.claude', 'plugins', 'marketplaces', 'youcoded', 'plugins');
const flat = () => calls.map((c) => c.join(' '));
const litter = () => fs.readdirSync(pluginsDir()).filter((n) => n.startsWith('.'));
const mod = () => import('../src/main/plugin-installer');
const URL = 'https://github.com/o/r.git';
/** An existing v1 install, as on disk before the person presses Update. */
function seedInstalled(id: string) {
  const dir = path.join(pluginsDir(), id);
  w(path.join(dir, '.claude-plugin', 'plugin.json'), '{"name":"x","version":"1.0.0"}');
  w(path.join(dir, 'OLD.txt'), 'old');
  return dir;
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-pi-'));
  origHome = process.env.HOME; process.env.HOME = home; process.env.USERPROFILE = home;
  calls.length = 0; failWhen = null; fetchedShas.clear(); vi.resetModules();
});
afterEach(() => { vi.doUnmock('../src/main/claude-code-registry'); process.env.HOME = origHome; delete process.env.USERPROFILE; fs.rmSync(home, { recursive: true, force: true }); });

describe('installing a git plugin from the catalog', () => {
  it('installs exactly the commit the catalog listed, and sets sparse paths before pinning a subfolder', async () => {
    const { installPlugin, pinToCommit } = await mod();
    const r = await installPlugin({ id: 'x', sourceType: 'url', sourceRef: URL, sourceCommit: 'e91a6c0' } as any);
    expect(r).toMatchObject({ status: 'installed', commit: FULL_SHA }); // full sha so Update can compare later
    expect(flat().some((c) => c.includes('clone')) && flat().some((c) => c.includes('checkout --detach'))).toBe(true);

    calls.length = 0;
    const s = await installPlugin({ id: 'y', sourceType: 'git-subdir', sourceRef: URL, sourceSubdir: 'plugins/y', sourceCommit: 'e91a6c0' } as any);
    expect(s).toMatchObject({ status: 'installed', commit: FULL_SHA });
    // WHY: pinning first would materialise the whole tree and defeat the sparse clone.
    expect(flat().findIndex((c) => c.includes('sparse-checkout set'))).toBeLessThan(flat().findIndex((c) => c.includes('checkout --detach')));

    calls.length = 0;
    expect(await pinToCommit('/tmp/x', 'e91a6c0')).toMatchObject({ ok: true, commit: FULL_SHA });
    expect(calls.map((c) => c[2])).toEqual(['fetch', 'checkout', 'rev-parse']);
  });

  it('fails with git’s own words when the commit cannot be fetched, never checks it out, and a retry can succeed', async () => {
    const { installPlugin, pinToCommit } = await mod();
    failWhen = { match: 'fetch --depth 1 origin', output: "fatal: couldn't find remote ref e91a6c0" };
    const r = await installPlugin({ id: 'x', sourceType: 'url', sourceRef: URL, sourceCommit: 'e91a6c0' } as any);
    expect(r).toMatchObject({ status: 'failed', error: expect.stringContaining("couldn't find remote ref") });
    expect(flat().some((c) => c.includes('checkout'))).toBe(false);
    expect(fs.existsSync(path.join(pluginsDir(), 'x'))).toBe(false); // half-clone removed, else retry says "already installed"
    expect(await pinToCommit('/tmp/x', 'dead')).toMatchObject({ ok: false, output: expect.stringContaining('remote ref') });
    failWhen = null;
    expect((await installPlugin({ id: 'x', sourceType: 'url', sourceRef: URL, sourceCommit: 'e91a6c0' } as any)).status).toBe('installed');
  });

  it('refuses unverifiable or unsafe installs without running git or touching what is installed', async () => {
    const { installPlugin, upgradePluginFromGit, upgradePluginFromLocal } = await mod();
    const dir = seedInstalled('keep');
    const refused = "Can't verify this plugin right now, try again later.";
    // A stale sourceSha is NOT a pin; every third-party kind without sourceCommit is refused.
    expect(await installPlugin({ id: 'a', sourceType: 'url', sourceRef: URL, sourceSha: 'stale123' } as any)).toEqual({ status: 'failed', error: refused });
    expect((await installPlugin({ id: 'b', sourceType: 'git-subdir', sourceRef: URL, sourceSubdir: 'p' } as any)).status).toBe('failed');
    expect((await installPlugin({ id: 'c', sourceType: 'local', sourceRef: './plugins/c', sourceMarketplace: 'anthropic' } as any)).status).toBe('failed');
    expect((await upgradePluginFromGit({ id: 'keep', sourceType: 'url', sourceRef: URL } as any)).status).toBe('failed');
    expect((await upgradePluginFromLocal('keep', './plugins/keep', 'anthropic')).status).toBe('failed');
    // non-https (could run a command), bad ids, wrong type, in install and update alike
    expect((await upgradePluginFromGit({ id: 'keep', sourceType: 'url', sourceRef: 'ext::sh -c whoami' } as any)).status).toBe('failed');
    expect((await installPlugin({ id: 'd', sourceType: 'url', sourceRef: 'ext::sh -c whoami', sourceMarketplace: 'youcoded' } as any)).status).toBe('failed');
    expect((await installPlugin({ id: 'e', sourceType: 'git-subdir', sourceRef: 'http://x/r.git', sourceSubdir: 'p', sourceMarketplace: 'youcoded' } as any)).status).toBe('failed');
    expect((await installPlugin({ id: '../../.ssh', sourceType: 'url', sourceRef: URL } as any)).status).toBe('failed');
    expect((await upgradePluginFromGit({ id: '../x', sourceType: 'url', sourceRef: URL } as any)).status).toBe('failed');
    expect((await upgradePluginFromLocal('../x', 'x', 'youcoded')).status).toBe('failed');
    expect((await upgradePluginFromGit({ id: 'keep', sourceType: 'local', sourceRef: 'x' } as any)).status).toBe('failed');
    expect((await installPlugin({ id: 'f', sourceType: 'weird', sourceRef: 'x' } as any)).status).toBe('failed');
    expect(calls).toEqual([]);
    expect(fs.readFileSync(path.join(dir, 'OLD.txt'), 'utf8')).toBe('old');
  });

  it('still installs YouCoded’s own git entries without a pin, and says already installed for an existing one', async () => {
    const { installPlugin } = await mod();
    expect((await installPlugin({ id: 'own', sourceType: 'url', sourceRef: URL, sourceMarketplace: 'youcoded' } as any)).status).toBe('installed');
    expect(await installPlugin({ id: 'own', sourceType: 'url', sourceRef: URL, sourceMarketplace: 'youcoded' } as any)).toMatchObject({ status: 'already_installed', via: 'YouCoded' });
  });

  it('installs a third-party marketplace plugin at exactly the scanned commit, and updates only to a scanned commit', async () => {
    const { installPlugin, upgradePluginFromLocal } = await mod();
    const SCANNED = 'a'.repeat(40);
    const official = { id: 'agent-sdk-dev', sourceType: 'local', sourceRef: './plugins/agent-sdk-dev', sourceMarketplace: 'anthropic' };
    const r = await installPlugin({ ...official, sourceCommit: SCANNED } as any);
    expect(r).toMatchObject({ status: 'installed', commit: SCANNED });
    const clone = flat().find((c) => c.startsWith('clone'))!;
    expect(clone).toContain('anthropics/claude-plugins-official');
    expect(clone).not.toContain('--branch'); // their default branch is not `master`
    expect(flat().some((c) => c.endsWith(`fetch --depth 1 origin ${SCANNED}`))).toBe(true);
    expect(flat().some((c) => c.includes(`checkout --force ${SCANNED} -- ./plugins/agent-sdk-dev`))).toBe(true);
    expect(flat().some((c) => c.includes('reset --hard'))).toBe(false); // never moved to the branch head
    expect((await upgradePluginFromLocal('agent-sdk-dev', './plugins/agent-sdk-dev', 'anthropic')).status).toBe('failed');
    expect(await upgradePluginFromLocal('agent-sdk-dev', './plugins/agent-sdk-dev', 'anthropic', SCANNED)).toMatchObject({ status: 'installed', commit: SCANNED });
  });

  it('cleans up after a failed registry write, but never deletes a working install', async () => {
    const entry = { id: 'cleanup-plug', sourceType: 'url', sourceRef: URL, sourceCommit: 'e91a6c0', version: '1.0.0' } as any;
    const mockRegistry = (fail: boolean) => vi.doMock('../src/main/claude-code-registry', async (orig) => {
      const real: any = await orig();
      return { ...real, registerPluginInstall: async () => { if (fail) throw new Error('disk full'); } };
    });
    mockRegistry(true);
    const first = await (await mod()).installPlugin(entry);
    expect(first).toMatchObject({ status: 'failed', error: expect.stringContaining('disk full') });
    const dir = path.join(pluginsDir(), 'cleanup-plug');
    expect(fs.existsSync(dir)).toBe(false);
    vi.resetModules(); vi.doUnmock('../src/main/claude-code-registry'); mockRegistry(false);
    expect((await (await mod()).installPlugin(entry)).status).toBe('installed'); // retry works

    vi.resetModules(); vi.doUnmock('../src/main/claude-code-registry'); mockRegistry(true);
    const kept = seedInstalled('already-there');
    expect((await (await mod()).installPlugin({ ...entry, id: 'already-there' })).status).toBe('already_installed');
    expect(fs.existsSync(path.join(kept, '.claude-plugin', 'plugin.json'))).toBe(true);
  });
});

describe('pressing Update', () => {
  it('replaces a url or git-subdir install with the new tree (not merged), leaves no litter, and install alone would not', async () => {
    const { installPlugin, upgradePluginFromGit } = await mod();
    const dir = seedInstalled('u1');
    const e = { id: 'u1', sourceType: 'url', sourceRef: URL, sourceCommit: 'abc1234' } as any;
    expect((await installPlugin(e)).status).toBe('already_installed'); // the guard Update used to stop at
    expect(fs.existsSync(path.join(dir, 'NEW.txt'))).toBe(false);
    expect(await upgradePluginFromGit(e)).toMatchObject({ status: 'installed', commit: FULL_SHA });
    expect(fs.existsSync(path.join(dir, 'NEW.txt'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'OLD.txt'))).toBe(false);

    const gdir = seedInstalled('g1'); calls.length = 0;
    const g = await upgradePluginFromGit({ id: 'g1', sourceType: 'git-subdir', sourceRef: URL, sourceSubdir: 'plugins/g1', sourceCommit: 'abc1234' } as any);
    expect(g.status).toBe('installed');
    expect(fs.existsSync(path.join(gdir, 'NEW.txt'))).toBe(true);
    expect(fs.existsSync(path.join(gdir, 'OLD.txt'))).toBe(false);
    expect(litter()).toEqual([]);
  });

  it('keeps the working install exactly as it was when the clone or the pin fails', async () => {
    const { upgradePluginFromGit } = await mod();
    for (const [match, output, commit] of [['clone', 'fatal: could not read from remote repository', 'abc1234'], ['fetch --depth 1 origin', "fatal: couldn't find remote ref deadbeef", 'deadbeef']]) {
      const id = 'k' + commit; const dir = seedInstalled(id);
      failWhen = { match, output };
      const r = await upgradePluginFromGit({ id, sourceType: 'url', sourceRef: URL, sourceCommit: commit } as any);
      expect(r).toMatchObject({ status: 'failed', error: expect.stringContaining(output.slice(-20)) }); // git's words, not a guess
      expect(fs.readFileSync(path.join(dir, 'OLD.txt'), 'utf8')).toBe('old');
      expect(fs.existsSync(path.join(dir, '.claude-plugin', 'plugin.json'))).toBe(true);
    }
    expect(litter()).toEqual([]);
  });

  it('upgrades a built-in-marketplace plugin from the cache, registers the real version and leaves no litter', async () => {
    const { upgradePluginFromLocal, readPluginVersion } = await mod();
    w(path.join(cacheDir(), 'tp', 'plugin.json'), '{"name":"tp","version":"0.2.0"}');
    w(path.join(cacheDir(), 'tp', 'skills', 'x', 'SKILL.md'), 'new');
    w(path.join(pluginsDir(), 'tp', 'plugin.json'), '{"name":"tp","version":"0.1.0"}');
    w(path.join(pluginsDir(), 'tp', 'stale.txt'), 'gone');
    expect((await upgradePluginFromLocal('tp', 'tp', 'youcoded')).status).toBe('installed');
    expect(fs.existsSync(path.join(pluginsDir(), 'tp', 'stale.txt'))).toBe(false);
    expect(fs.readFileSync(path.join(pluginsDir(), 'tp', 'skills', 'x', 'SKILL.md'), 'utf8')).toBe('new');
    const db = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), 'utf8'));
    expect(db.plugins['tp@youcoded'][0].version).toBe('0.2.0');
    expect(litter()).toEqual([]);
    w(path.join(home, 'b', '.claude-plugin', 'plugin.json'), '{"version":"3.0.0"}');
    expect(readPluginVersion(path.join(home, 'b'))).toBe('3.0.0');
    expect(readPluginVersion(path.join(home, 'none'))).toBeNull();
    const nope = await upgradePluginFromLocal('nope', 'nope', 'youcoded');
    expect(nope).toMatchObject({ status: 'failed', error: expect.stringMatching(/not found in the downloaded marketplace: nope/) });
  });

  it('puts the old plugin back when the swap dies halfway, and still reports success when only old-copy cleanup fails', async () => {
    const { upgradePluginFromLocal } = await mod();
    w(path.join(cacheDir(), 'tp', 'plugin.json'), '{"name":"tp","version":"0.2.0"}');
    w(path.join(pluginsDir(), 'tp', 'plugin.json'), '{"name":"tp","version":"0.1.0"}');
    w(path.join(pluginsDir(), 'tp', 'original.txt'), 'still here');
    const realRename = fs.renameSync; let n = 0;
    // First rename (live -> retired) is real so there is something to restore; the second throws.
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation(((a: fs.PathLike, b: fs.PathLike) => {
      if (++n === 2) throw new Error('EPERM: simulated rename failure mid-swap');
      return (realRename as (f: fs.PathLike, t: fs.PathLike) => void)(a, b);
    }) as typeof fs.renameSync);
    try {
      expect(await upgradePluginFromLocal('tp', 'tp', 'youcoded')).toMatchObject({ status: 'failed', error: expect.stringMatching(/EPERM/) });
    } finally { renameSpy.mockRestore(); }
    expect(fs.readFileSync(path.join(pluginsDir(), 'tp', 'original.txt'), 'utf8')).toBe('still here');
    expect(fs.readFileSync(path.join(pluginsDir(), 'tp', 'plugin.json'), 'utf8')).toContain('0.1.0');
    expect(litter()).toEqual([]);

    // WHY: cleanup of the old copy happens AFTER the swap worked; it must not turn success into "failed".
    const realRm = fs.rmSync;
    const rmSpy = vi.spyOn(fs, 'rmSync').mockImplementation(((t: fs.PathLike, o?: fs.RmOptions) => {
      if (String(t).includes(`${path.sep}.old-tp-`)) throw new Error('EBUSY: simulated');
      return (realRm as (t: fs.PathLike, o?: fs.RmOptions) => void)(t, o);
    }) as typeof fs.rmSync);
    try { expect((await upgradePluginFromLocal('tp', 'tp', 'youcoded')).status).toBe('installed'); } finally { rmSpy.mockRestore(); }
    const db = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), 'utf8'));
    expect(db.plugins['tp@youcoded'][0].version).toBe('0.2.0');
  });
});

describe('housekeeping', () => {
  it('skips the network inside the one-hour gate, and sweeps only leftover update folders', async () => {
    const { refreshLocalMarketplaceCache, sweepStaleUpgradeDirs } = await mod();
    await expect(sweepStaleUpgradeDirs()).resolves.toBeUndefined(); // plugins folder does not exist yet
    fs.mkdirSync(cacheDir(), { recursive: true });
    w(path.join(cacheDir(), '.youcoded-last-pull'), String(Date.now()));
    expect(await refreshLocalMarketplaceCache('youcoded')).toEqual({ ok: true, refreshed: false });
    expect(calls).toEqual([]);
    // The id of a process that has really ended. A made-up number can be alive: Windows reads 4242 as 4240.
    const gone = spawnSync(process.execPath, ['-e', '']).pid;
    for (const d of ['tp', `.old-tp-${gone}`, `.upgrade-tp-${gone}`, `.own-my-copy-${gone}`, 'old-fashioned-plugin']) w(path.join(pluginsDir(), d, 'plugin.json'), '{}');
    await sweepStaleUpgradeDirs();
    expect(fs.readdirSync(pluginsDir()).sort()).toEqual(['old-fashioned-plugin', 'tp']); // a dotless look-alike survives
  });
});

describe('plugin safety checks', () => {
  const e = (sourceRef: string) => ({ id: 'x', sourceType: 'url', sourceRef, postInstall: 'echo hi' } as any);
  it('runs a plugin’s post-install script only for the exact trusted owners', async () => {
    const { isPostInstallTrusted } = await mod();
    for (const ok of ['https://github.com/itsdestin/wecoded.git', 'https://github.com/ItsDestin/wecoded']) expect(isPostInstallTrusted(e(ok))).toBe(true);
    for (const bad of ['https://evil.example/github.com/itsdestin/x.git', 'https://github.com/evil/r?x=github.com/itsdestin/', 'https://github.com.evil.example/itsdestin/x',
      'https://github.com/itsdestin-evil/x', 'https://itsdestin@evil.example/itsdestin/x', 'http://github.com/itsdestin/x', 'not a url github.com/itsdestin/']) {
      expect(isPostInstallTrusted(e(bad))).toBe(false);
    }
    expect(isPostInstallTrusted({ id: 'x', sourceType: 'url', sourceRef: 'https://github.com/itsdestin/x' } as any)).toBe(false);
  });

  it('never carries a link to a file outside the plugin into the installed copy', async () => {
    const { removeEscapingSymlinks, copyDirSync } = await mod();
    const mk = () => fs.mkdtempSync(path.join(os.tmpdir(), 'yc-symlink-'));
    const outside = mk(); const plug = mk(); const dest = path.join(mk(), 'out');
    w(path.join(outside, 'secret'), 'secret'); w(path.join(plug, 'real.txt'), 'ok');
    fs.symlinkSync(path.join(outside, 'secret'), path.join(plug, 'leak'));
    fs.symlinkSync(path.join(plug, 'real.txt'), path.join(plug, 'inside'));
    copyDirSync(plug, dest);
    expect(fs.existsSync(path.join(dest, 'leak'))).toBe(false);
    expect(fs.readFileSync(path.join(dest, 'inside'), 'utf8')).toBe('ok');
    expect(removeEscapingSymlinks(plug)).toBe(1);
    expect(fs.existsSync(path.join(plug, 'leak'))).toBe(false);
    expect(fs.existsSync(path.join(plug, 'inside'))).toBe(true);
  });
});
