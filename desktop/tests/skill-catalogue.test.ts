// The catalogue of skills a person can install: reading the store's list, installing,
// updating, built-in plugins at launch, and prompt skills. Everything runs through the
// real LocalSkillProvider; only the installer, the logger and the network are faked.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { BUNDLED_PLUGIN_IDS } from '../src/shared/bundled-plugins';
import type { UserSkillConfig } from '../src/shared/types';

// WHY hoisted: the provider builds its cache path from os.homedir() and reads
// YOUCODED_CATALOG_URL at module load, so these must be set before the import below.
const home = vi.hoisted(() => {
  const fsMod = require('fs') as typeof import('fs');
  const osMod = require('os') as typeof import('os');
  const pathMod = require('path') as typeof import('path');
  const dir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'yc-catalogue-'));
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  process.env.YOUCODED_CATALOG_URL = 'https://catalog.test/catalog';
  return dir;
});

const inst = vi.hoisted(() => ({
  installPlugin: vi.fn(), upgradePluginFromLocal: vi.fn(), upgradePluginFromGit: vi.fn(),
  refreshLocalMarketplaceCache: vi.fn(), readPluginVersion: vi.fn(), isPluginInstalled: vi.fn(),
  sweepStaleUpgradeDirs: vi.fn(), readPinMarker: vi.fn(), materializePinnedSource: vi.fn(),
  uninstallPlugin: vi.fn(),
  // Same shape as the real helper: the cache clone path contains this marker, so a mocked
  // version read can tell "the pinned copy in the cache" from "the installed tree".
  marketplaceCacheDir: vi.fn((mp: string, ref: string) => `/home/test/.claude/youcoded-marketplace-cache/${mp}/${ref}`),
  pluginInstallDir: vi.fn((id: string) => `/tmp/plugins/${id}`),
}));
vi.mock('../src/main/plugin-installer', () => inst);
const loggerMock = vi.hoisted(() => ({ log: vi.fn() }));
vi.mock('../src/main/logger', () => loggerMock);
const reconcilers = vi.hoisted(() => ({ reconcileHooks: vi.fn(), reconcileMcp: vi.fn() }));
vi.mock('../src/main/hook-reconciler', () => ({ reconcileHooks: reconcilers.reconcileHooks }));
vi.mock('../src/main/mcp-reconciler', () => ({ reconcileMcp: reconcilers.reconcileMcp }));

import { LocalSkillProvider } from '../src/main/skill-provider';
import { getBundledPin } from '../src/main/bundled-plugin-sync';

const CHAT = 'youcoded-chatsearch';
const CACHE_DIR = path.join(home, '.claude', 'youcoded-marketplace-cache');
const FULL_SHA = 'e91a6c0ffffffffffffffffffffffffffffffff';
const row = (id: string, over: Record<string, unknown> = {}) => ({
  id, type: 'plugin', displayName: id, description: 'x', category: 'development', author: 'a', tags: [],
  version: '1.0.0', sourceType: 'local', sourceRef: id, sourceMarketplace: 'youcoded', ...over,
}) as any;
const withCatalog = (r: any, over: Record<string, unknown> = {}) => ({
  ...r, catalog: { itemType: 'plugin', origin: { tier: 'verified' }, scan: { status: 'checked' }, capabilities: [], ...over },
});
const pkg = (version: string, components: any[] = [{ type: 'plugin', path: '/x' }]) =>
  ({ version, source: 'marketplace', installedAt: '2026-01-01T00:00:00.000Z', removable: true, components }) as any;

let config: UserSkillConfig;
const pkgs = () => config.packages!;
let fetchMock: ReturnType<typeof vi.fn>;
// What "is on disk" for the mocked version reads: the installed tree per id, and the pinned copy.
const disk = { installed: {} as Record<string, string>, pinned: '0.2.0', fallback: '0.1.0' as string | null };

/** A provider whose settings file lives in memory. `rows` replace the store's list (skipping the network). */
function rig(rows?: any[]) {
  const p = new LocalSkillProvider();
  config = { version: 2, favorites: [], chips: [], overrides: {}, privateSkills: [], packages: {} };
  vi.spyOn(p.configStore, 'load').mockImplementation(() => config);
  vi.spyOn(p.configStore as any, 'save').mockImplementation(() => {});
  vi.spyOn(p, 'getInstalled').mockResolvedValue([]);
  if (rows) vi.spyOn(p as any, 'fetchIndex').mockImplementation(async () => rows);
  return p;
}
const serveCatalog = (rows: any[], headers?: Record<string, string>) =>
  new Response(JSON.stringify({ generated_at: 1, entries: rows }), { status: 200, headers });
/** Age a cache file past every TTL without changing its body or ETag. */
const ageCache = (file: string) =>
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), fetchedAt: 0 }));

beforeEach(() => {
  for (const f of Object.values(inst)) f.mockReset();
  vi.clearAllMocks();
  delete process.env.YOUCODED_PROFILE; delete process.env.YOUCODED_BUNDLED_UPGRADE;
  fs.rmSync(CACHE_DIR, { recursive: true, force: true });
  fetchMock = vi.fn();
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  disk.installed = {}; disk.pinned = '0.2.0'; disk.fallback = '0.1.0';
  inst.marketplaceCacheDir.mockImplementation((mp: string, ref: string) => `/home/test/.claude/youcoded-marketplace-cache/${mp}/${ref}`);
  inst.pluginInstallDir.mockImplementation((id: string) => `/tmp/plugins/${id}`);
  inst.readPluginVersion.mockImplementation((dir: string) =>
    dir.includes('youcoded-marketplace-cache') ? disk.pinned : (disk.installed[path.basename(dir)] ?? disk.fallback));
  inst.materializePinnedSource.mockResolvedValue({ ok: true });
  inst.readPinMarker.mockResolvedValue(null);
  inst.isPluginInstalled.mockReturnValue(true);
  inst.installPlugin.mockResolvedValue({ status: 'installed' });
  inst.upgradePluginFromLocal.mockImplementation(async (id: string) => { disk.installed[id] = disk.pinned; return { status: 'installed' }; });
});
afterEach(() => vi.restoreAllMocks());

describe('reading the store list', () => {
  it('shows the Worker catalog (with its safety block), and a fresh cache answers without asking again', async () => {
    fetchMock.mockResolvedValueOnce(serveCatalog([withCatalog(row('superpowers'), { sourceCommit: 'e91a6c0' })]));
    const p = rig();
    const entries = await p.listMarketplace();
    expect(String(fetchMock.mock.calls[0][0])).toBe('https://catalog.test/catalog');
    expect(entries[0].catalog?.sourceCommit).toBe('e91a6c0');
    await p.listMarketplace();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('falls back to the raw index.json when the Worker is down, with no safety block on its rows', async () => {
    fetchMock.mockResolvedValueOnce(new Response('nope', { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify([row('superpowers')]), { status: 200 }));
    const entries = await rig().listMarketplace();
    expect(String(fetchMock.mock.calls[1][0])).toMatch(/raw\.githubusercontent\.com.*\/index\.json$/);
    expect(entries[0].id).toBe('superpowers');
    expect(entries[0].catalog).toBeUndefined();
  });

  it('asks the Worker "still this one?" with the saved ETag; a 304 keeps the list and restarts the cache clock', async () => {
    fetchMock.mockResolvedValueOnce(serveCatalog([row('superpowers')], { ETag: '"cat-7"' }))
      .mockResolvedValueOnce(new Response(null, { status: 304 }));
    const p = rig();
    await p.listMarketplace();
    ageCache(path.join(CACHE_DIR, 'catalog.json'));
    const entries = await p.listMarketplace();
    expect(((fetchMock.mock.calls[1][1] as RequestInit).headers as Record<string, string>)['If-None-Match']).toBe('"cat-7"');
    expect(entries[0].id).toBe('superpowers');
    await p.listMarketplace(); // clock restarted by the 304: no third request
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('shows the last known list when both the Worker and GitHub are unreachable', async () => {
    fetchMock.mockResolvedValueOnce(serveCatalog([row('superpowers')]));
    const p = rig();
    await p.listMarketplace();
    ageCache(path.join(CACHE_DIR, 'catalog.json'));
    fetchMock.mockRejectedValue(new Error('offline'));
    expect((await p.listMarketplace())[0].id).toBe('superpowers');
  });
});

describe('installing from the store', () => {
  it('pins to the catalog-scanned commit and records the commit it landed on', async () => {
    inst.installPlugin.mockResolvedValue({ status: 'installed', commit: FULL_SHA });
    fetchMock.mockResolvedValue(serveCatalog([withCatalog(row('superpowers', { sourceType: 'url' }), { sourceCommit: 'e91a6c0' })]));
    const p = rig();
    await p.install('superpowers');
    expect(inst.installPlugin.mock.calls[0][0]).toMatchObject({ sourceCommit: 'e91a6c0' });
    expect(p.configStore.getPackage('superpowers')?.commit).toBe(FULL_SHA);
    expect(reconcilers.reconcileHooks).toHaveBeenCalled();
    expect(reconcilers.reconcileMcp).toHaveBeenCalled();
  });

  it('installs the latest, recording no commit, when the row has no catalog block (a stale registry sha is ignored)', async () => {
    fetchMock.mockResolvedValue(serveCatalog([row('superpowers', { sourceSha: 'stale123' })]));
    const p = rig();
    await p.install('superpowers');
    expect(inst.installPlugin.mock.calls[0][0].sourceCommit).toBeUndefined();
    expect(p.configStore.getPackage('superpowers')?.commit).toBeUndefined();
  });

  it('installing a skill inside a bundle installs the bundle; loops and unknown ids are refused', async () => {
    const bundle = withCatalog(row('superpowers'));
    const member = withCatalog(row('superpowers/brainstorming'), { itemType: 'skill', partOf: { id: 'superpowers', displayName: 'S' } });
    const loopy = withCatalog(row('loopy'), { partOf: { id: 'loopy', displayName: 'L' } });
    const a = withCatalog(row('a'), { partOf: { id: 'b', displayName: 'B' } });
    const b = withCatalog(row('b'), { partOf: { id: 'a', displayName: 'A' } });
    fetchMock.mockResolvedValue(serveCatalog([bundle, member, loopy, a, b]));
    const p = rig();
    const spy = vi.spyOn(p, 'install');

    await p.install('superpowers/brainstorming');
    expect(inst.installPlugin.mock.calls[0][0].id).toBe('superpowers');
    expect(spy).toHaveBeenNthCalledWith(2, 'superpowers');

    // WHY: a catalog row pointing at itself, or a two-row loop, must stop instead of recursing forever.
    spy.mockClear();
    await p.install('loopy').catch(() => undefined);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockClear(); inst.installPlugin.mockClear();
    expect((await p.install('a')).status).toBe('failed');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(inst.installPlugin).not.toHaveBeenCalled();
    expect((await p.install('nothing-here')).status).toBe('failed');
  });
});

describe('adding a part to a bundle whose newest version asks for more', () => {
  it('is refused until the bundle is updated, which asks first', async () => {
    const asksMore = withCatalog(row('superpowers'), { sourceCommit: 'newer', capabilities: [{ kind: 'runs', label: 'Runs programs' }] });
    const p = rig([asksMore]);
    pkgs()['superpowers'] = { version: '1.0.0', commit: 'older', parts: ['skill:a'], abilities: [], components: [] } as any;
    const r = await p.install('superpowers', 'skill:b');
    expect(r).toMatchObject({ status: 'failed', error: expect.stringContaining('Update the bundle first') });
    expect(inst.installPlugin).not.toHaveBeenCalled();
  });
});

describe('updating an installed plugin', () => {
  const urlRow = row('ext-plugin', { sourceType: 'url', sourceRef: 'https://example.com/ext.git' });
  const table: Array<[string, any, any, { ok: boolean; local?: boolean; git?: boolean; recorded?: string }]> = [
    ['a local plugin is replaced in place and records the version found on disk (not the store\'s)', row('local-plugin'),
      { status: 'already_installed', via: 'YouCoded' }, { ok: true, local: true, recorded: '2.0.0' }],
    ['a url plugin is updated through git, never the local copy path', urlRow,
      { status: 'already_installed', via: 'YouCoded' }, { ok: true, git: true, recorded: '2.0.0' }],
    ['a git-subdir plugin is updated through git', { ...urlRow, sourceType: 'git-subdir', sourceSubdir: 'sub' },
      { status: 'already_installed', via: 'YouCoded' }, { ok: true, git: true, recorded: '2.0.0' }],
    ['a plugin owned by Claude Code is refused and nothing is touched', row('local-plugin'),
      { status: 'already_installed', via: 'Claude Code' }, { ok: false, recorded: '1.0.0' }],
  ];
  it.each(table)('%s', async (_n, entryRow, installResult, want) => {
    const p = rig([entryRow]);
    pkgs()[entryRow.id] = pkg('1.0.0');
    inst.installPlugin.mockResolvedValue(installResult);
    inst.upgradePluginFromGit.mockResolvedValue({ status: 'installed', commit: 'f'.repeat(40) });
    disk.fallback = '2.0.0'; disk.pinned = '2.0.0';
    const r = await p.update(entryRow.id);
    expect(r.ok).toBe(want.ok);
    expect(inst.upgradePluginFromLocal.mock.calls.length > 0).toBe(!!want.local);
    expect(inst.upgradePluginFromGit.mock.calls.length > 0).toBe(!!want.git);
    expect(pkgs()[entryRow.id].version).toBe(want.recorded);
    if (!want.ok) expect(r.error).toMatch(/Claude Code/);
    if (want.local) expect(inst.upgradePluginFromLocal).toHaveBeenCalledWith('local-plugin', 'local-plugin', 'youcoded', undefined, undefined, undefined);
    if (want.git) expect(pkgs()[entryRow.id].commit).toBe('f'.repeat(40));
  });

  it('a failed upgrade reports the real reason and does not bump the recorded version', async () => {
    const p = rig([row('local-plugin'), urlRow]);
    pkgs()['local-plugin'] = pkg('1.0.0'); pkgs()['ext-plugin'] = pkg('1.0.0');
    inst.installPlugin.mockResolvedValue({ status: 'already_installed', via: 'YouCoded' });
    inst.upgradePluginFromLocal.mockResolvedValue({ status: 'failed', error: 'disk full' });
    inst.upgradePluginFromGit.mockResolvedValue({ status: 'failed', error: 'fatal: could not read from remote repository' });
    expect(await p.update('local-plugin')).toMatchObject({ ok: false, error: 'disk full' });
    const r = await p.update('ext-plugin');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('could not read from remote repository');
    expect(pkgs()['local-plugin'].version).toBe('1.0.0');
    expect(pkgs()['ext-plugin'].version).toBe('1.0.0');
  });

  it('built-in plugins are never updated from the store (they move with the app)', async () => {
    const r = await rig([row(CHAT)]).update(CHAT);
    expect(r.ok).toBe(false);
    expect(inst.installPlugin).not.toHaveBeenCalled();
  });

  it('uninstalling resolves a plugin id to itself, a skill id to the plugin shipping it, anything else to nothing', async () => {
    const p = rig();
    vi.spyOn(p.configStore, 'getInstalledPlugins').mockReturnValue({ 'local-plugin': {}, other: {} } as any);
    vi.spyOn(p, 'getInstalled').mockResolvedValue([{ id: 'local-plugin:chatsearch', pluginName: 'local-plugin' }, { id: 'mine' }] as any);
    expect(await p.resolveUninstallTarget('other')).toBe('other');
    expect(await p.resolveUninstallTarget('local-plugin:chatsearch')).toBe('local-plugin');
    expect(await p.resolveUninstallTarget('mine')).toBeNull();
    expect(await p.resolveUninstallTarget('nothing')).toBeNull();
  });
});

describe('prompt skills from the store', () => {
  const ID = 'cursorrules-android-jetpack-compose';
  it('installs under its store id with a package record; an update rewrites the text and moves the version; a missing one fails', async () => {
    let text = 'ORIGINAL TEXT'; let version = 'abc1234';
    const p = rig();
    vi.spyOn(p as any, 'fetchIndex').mockImplementation(async () => [{ id: ID, type: 'prompt', displayName: 'x', description: 'y', prompt: text, category: 'development', version, source: 'marketplace', visibility: 'published' }]);
    const missing = await p.update(ID); // never installed
    expect(missing.ok).toBe(false);
    expect(missing.error).toBeTruthy();

    await p.install(ID);
    expect(config.privateSkills.some((s) => s.id === ID)).toBe(true);
    expect(p.configStore.getPackage(ID)!.version).toBe('abc1234');

    text = 'NEW TEXT'; version = 'def5678';
    expect((await p.update(ID)).ok).toBe(true);
    expect(config.privateSkills.find((s) => s.id === ID)!.prompt).toBe('NEW TEXT');
    expect(p.configStore.getPackage(ID)!.version).toBe('def5678');
  });
});

describe('built-in plugins at app launch', () => {
  const allBuiltIns = () => BUNDLED_PLUGIN_IDS.map((id) => row(id));
  const run = (p: LocalSkillProvider) => p.reconcileBundledPlugins();
  const rowFor = (rs: Awaited<ReturnType<LocalSkillProvider['reconcileBundledPlugins']>>) => rs.find((x) => x.id === CHAT);

  it('a dev copy leaves the real install alone unless overridden', async () => {
    process.env.YOUCODED_PROFILE = 'dev';
    const p = rig(allBuiltIns());
    pkgs()['civic'] = pkg('1.0.0');
    expect((await run(p)).every((r) => r.action === 'skipped-dev')).toBe(true);
    expect(await p.repairPackageVersions()).toEqual([]);
    expect(inst.materializePinnedSource).not.toHaveBeenCalled();
    expect(inst.sweepStaleUpgradeDirs).not.toHaveBeenCalled();
    expect(inst.readPluginVersion).not.toHaveBeenCalled();
    process.env.YOUCODED_BUNDLED_UPGRADE = '1';
    expect((await run(p)).some((r) => r.action === 'upgraded')).toBe(true);
  });

  it('never installs the page builder on an iPhone, where Pages are not offered', async () => {
    inst.isPluginInstalled.mockReturnValue(false);
    process.env.YOUCODED_HOST_OS = 'ios';
    try {
      const ids = (await run(rig(allBuiltIns()))).map((r) => r.id);
      expect(ids).not.toContain('wecoded-pages-plugin');
      expect(ids).toContain(CHAT);
    } finally { delete process.env.YOUCODED_HOST_OS; }
  });

  it('upgrades a built-in when the pinned copy is newer; leaves it when equal, already stamped, or offline', async () => {
    const p = rig(allBuiltIns());
    pkgs()[CHAT] = pkg('0.1.0');
    expect(rowFor(await run(p))).toMatchObject({ action: 'upgraded', from: '0.1.0', to: '0.2.0' });
    expect(inst.upgradePluginFromLocal).toHaveBeenCalledWith(CHAT, CHAT, 'youcoded', undefined, undefined);
    expect(pkgs()[CHAT].version).toBe('0.2.0'); // the version read from the pinned copy is recorded
    expect(inst.sweepStaleUpgradeDirs).toHaveBeenCalledTimes(1); // leftovers from a crashed swap are cleared each launch
    disk.installed = {};

    // Same version AND already stamped with the pinned commit = nothing to do, and no git is run for it.
    inst.upgradePluginFromLocal.mockClear(); inst.materializePinnedSource.mockClear();
    for (const id of BUNDLED_PLUGIN_IDS) disk.installed[id] = '0.2.0';
    inst.readPinMarker.mockImplementation(async (dir: string) => getBundledPin(path.basename(dir))!.commit);
    expect((await run(p)).every((r) => r.action === 'unchanged')).toBe(true);
    expect(inst.materializePinnedSource).not.toHaveBeenCalled();

    // Offline first launch after an app update: the installed copy stays.
    disk.installed = {};
    inst.readPinMarker.mockResolvedValue(null);
    inst.materializePinnedSource.mockResolvedValue({ ok: false, error: 'fetch failed: offline' });
    expect((await run(p)).every((r) => r.action === 'unchanged')).toBe(true);
    expect(inst.upgradePluginFromLocal).not.toHaveBeenCalled();
  });

  it('installs a missing built-in, refetching the store list once per process (and clearing only that cache)', async () => {
    inst.isPluginInstalled.mockImplementation((id: string) => id !== CHAT);
    const p = rig();
    const fetchIndex = vi.spyOn(p as any, 'fetchIndex')
      .mockResolvedValueOnce(BUNDLED_PLUGIN_IDS.filter((id) => id !== CHAT).map((id) => row(id)))
      .mockResolvedValueOnce(allBuiltIns());
    const narrow = vi.spyOn(p, 'invalidateIndexCache').mockResolvedValue();
    expect(rowFor(await run(p))?.action).toBe('installed');
    expect(narrow).toHaveBeenCalledTimes(1);
    expect(fetchIndex).toHaveBeenCalledTimes(2);

    // A id that stays missing from the list must not re-clear the cache on every later call.
    fetchIndex.mockResolvedValue(BUNDLED_PLUGIN_IDS.filter((id) => id !== CHAT).map((id) => row(id)));
    expect(rowFor(await run(p))?.action).toBe('failed');
    expect(narrow).toHaveBeenCalledTimes(1);
  });

  // Each case: how the install goes wrong, what the row says, and how loudly it is logged.
  const problems: Array<[string, () => void, any, 'WARN' | 'ERROR', boolean]> = [
    ['the install fails', () => inst.installPlugin.mockResolvedValue({ status: 'failed', error: 'clone failed: boom' }),
      { action: 'failed', error: 'clone failed: boom' }, 'ERROR', false],
    ['Claude Code already owns the id (expected, so only a warning)', () => inst.installPlugin.mockResolvedValue({ status: 'already_installed', via: 'Claude Code' }),
      { action: 'failed', via: 'Claude Code' }, 'WARN', false],
  ];
  it.each(problems)('reports a built-in whose install problem is: %s', async (_n, arrange, want, level) => {
    inst.isPluginInstalled.mockReturnValue(false);
    arrange();
    const p = rig(allBuiltIns());
    expect(rowFor(await run(p))).toMatchObject(want);
    await p.ensureBundledPluginsInstalled();
    expect(loggerMock.log).toHaveBeenCalledWith(level, 'bundled-plugins', 'failed', expect.anything());
    expect(loggerMock.log).not.toHaveBeenCalledWith(level === 'WARN' ? 'ERROR' : 'WARN', 'bundled-plugins', 'failed', expect.anything());
    expect(pkgs()[CHAT]).toBeUndefined();
  });

  it('a manifest with no version falls back to the store version; with no version anywhere it is a real failure', async () => {
    inst.isPluginInstalled.mockReturnValue(false);
    disk.fallback = null;
    const p = rig(allBuiltIns());
    expect(rowFor(await run(p))).toMatchObject({ action: 'installed', to: '1.0.0' });
    expect(pkgs()[CHAT].version).toBe('1.0.0');
    expect(loggerMock.log).toHaveBeenCalledWith('WARN', 'bundled-plugins', expect.any(String), expect.anything());

    config.packages = {};
    vi.spyOn(p as any, 'fetchIndex').mockResolvedValue(BUNDLED_PLUGIN_IDS.map((id) => row(id, { version: undefined })));
    expect(rowFor(await run(p))?.action).toBe('failed');
    expect(pkgs()[CHAT]).toBeUndefined();
  });

  it('settings and tool connections are refreshed only after something was installed or upgraded, and a crash never escapes', async () => {
    const p = rig(allBuiltIns());
    inst.readPluginVersion.mockReturnValue('0.2.0');
    inst.readPinMarker.mockImplementation(async (dir: string) => getBundledPin(path.basename(dir))!.commit);
    await p.ensureBundledPluginsInstalled(); // all unchanged
    expect(reconcilers.reconcileHooks).not.toHaveBeenCalled();
    expect(reconcilers.reconcileMcp).not.toHaveBeenCalled();

    inst.readPluginVersion.mockImplementation((dir: string) => dir.includes('youcoded-marketplace-cache') ? '0.2.0' : '0.1.0');
    inst.readPinMarker.mockResolvedValue(null);
    await p.ensureBundledPluginsInstalled();
    expect(reconcilers.reconcileHooks).toHaveBeenCalledTimes(1);
    expect(reconcilers.reconcileMcp).toHaveBeenCalledTimes(1);

    vi.spyOn(p, 'reconcileBundledPlugins').mockRejectedValue(new Error('network'));
    await expect(p.ensureBundledPluginsInstalled()).resolves.toBeUndefined();
  });
});

describe('repairing recorded versions at launch', () => {
  it('rewrites a record that disagrees with disk, skips matching and non-plugin records, and survives one bad record', async () => {
    const p = rig();
    config.packages = {
      broken: pkg('1.0.0', [{ type: 'plugin', path: '/broken' }]),
      'civic-report': pkg('1.0.2', [{ type: 'plugin', path: '/civic-report' }]),
      'youcoded-encyclopedia': pkg('1.0.1', [{ type: 'plugin', path: '/enc' }]),
      'theme:midnight': pkg('1.0.0', [{ type: 'theme', path: '/themes/midnight' }]),
    };
    inst.readPluginVersion.mockImplementation((dir: string) => {
      if (dir === '/broken') throw new Error('EACCES');
      return dir === '/enc' ? '1.0.1' : '0.1.0';
    });
    expect(await p.repairPackageVersions()).toEqual([{ id: 'civic-report', from: '1.0.2', to: '0.1.0' }]);
    expect(pkgs()['civic-report'].version).toBe('0.1.0');
    expect(pkgs()['youcoded-encyclopedia'].version).toBe('1.0.1');
    expect(pkgs()['theme:midnight'].version).toBe('1.0.0');
    expect(config.packages.broken.version).toBe('1.0.0');

    vi.spyOn(p.configStore, 'getPackages').mockImplementation(() => { throw new Error('disk error'); });
    await expect(p.repairPackageVersions()).resolves.toEqual([]); // never throws out of the launch path
  });

  it('finds a plugin through its real install folder when the recorded path is a dead legacy one', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-repair-legacy-'));
    const origHome = process.env.HOME; const origProfile = process.env.USERPROFILE;
    try {
      process.env.HOME = homeDir; process.env.USERPROFILE = homeDir;
      // WHY: the plugin folders are computed from os.homedir() at import time, so a fresh import is needed.
      vi.resetModules();
      const { LocalSkillProvider: Fresh } = await import('../src/main/skill-provider');
      const fresh = new Fresh();
      const real = path.join(homeDir, '.claude', 'plugins', 'marketplaces', 'youcoded', 'plugins', 'legacy-plugin');
      fs.mkdirSync(real, { recursive: true });
      vi.spyOn(fresh.configStore, 'getPackages').mockReturnValue({
        'legacy-plugin': pkg('1.0.0', [{ type: 'plugin', path: path.join(homeDir, '.claude', 'plugins', 'legacy-plugin') }]),
      });
      inst.readPluginVersion.mockImplementation((dir: string) => (dir === real ? '2.0.0' : null));
      vi.spyOn(fresh.configStore, 'updatePackageVersion').mockImplementation(() => {});
      expect(await fresh.repairPackageVersions()).toEqual([{ id: 'legacy-plugin', from: '1.0.0', to: '2.0.0' }]);
    } finally {
      process.env.HOME = origHome;
      if (origProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = origProfile;
      fs.rmSync(homeDir, { recursive: true, force: true });
      vi.resetModules();
    }
  });
});
