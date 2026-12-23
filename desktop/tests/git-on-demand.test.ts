// Setup can be finished without Git. Pressing Install afterwards gets Git and carries on; the launch-time built-ins
// never do, because Git's installer opens a password or Apple window.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BUNDLED_PLUGIN_IDS } from '../src/shared/bundled-plugins';
import { GIT_MISSING_MESSAGE } from '../src/main/git-on-demand';

const inst = vi.hoisted(() => ({
  installPlugin: vi.fn(), upgradePluginFromLocal: vi.fn(), upgradePluginFromGit: vi.fn(), refreshLocalMarketplaceCache: vi.fn(),
  readPluginVersion: vi.fn(), isPluginInstalled: vi.fn(), sweepStaleUpgradeDirs: vi.fn(), readPinMarker: vi.fn(),
  materializePinnedSource: vi.fn(), marketplaceCacheDir: vi.fn(() => '/tmp/cache'), uninstallPlugin: vi.fn(),
}));
vi.mock('../src/main/plugin-installer', () => inst);
vi.mock('../src/main/logger', () => ({ log: vi.fn() }));
const git = vi.hoisted(() => vi.fn());
vi.mock('../src/main/prerequisite-installer', () => ({ installGit: git }));

const { LocalSkillProvider } = await import('../src/main/skill-provider');

function provider() {
  const p = new LocalSkillProvider();
  vi.spyOn(p as any, 'fetchIndex').mockResolvedValue([]);
  vi.spyOn(p as any, 'ensureBundledPluginsInstalled').mockResolvedValue(undefined);
  return p;
}
const missing = { status: 'failed', error: `Clone failed: ${GIT_MISSING_MESSAGE}` };

beforeEach(() => { vi.clearAllMocks(); });

describe('Install with no Git on the computer', () => {
  it('gets Git, installs what was asked for, then fetches the built-ins', async () => {
    const p = provider();
    git.mockResolvedValue({ success: true });
    const run = vi.fn().mockResolvedValueOnce(missing).mockResolvedValueOnce({ status: 'installed' });
    await expect(p.gettingGitIfMissing(run)).resolves.toEqual({ status: 'installed' });
    expect(git).toHaveBeenCalledTimes(1);
    expect(p.ensureBundledPluginsInstalled).toHaveBeenCalledTimes(1);
  });

  it('keeps the plain message when Git could not be installed', async () => {
    const p = provider();
    git.mockResolvedValue({ success: false, error: 'cancelled' });
    const run = vi.fn().mockResolvedValue(missing);
    await expect(p.gettingGitIfMissing(run)).resolves.toEqual(missing);
    expect(run).toHaveBeenCalledTimes(1);
    expect(p.ensureBundledPluginsInstalled).not.toHaveBeenCalled();
  });

  it('leaves every other failure alone', async () => {
    const run = vi.fn().mockResolvedValue({ status: 'failed', error: 'Clone failed: no such repository' });
    await provider().gettingGitIfMissing(run);
    expect(git).not.toHaveBeenCalled();
  });

  it('the launch-time built-ins never install Git', async () => {
    const p = new LocalSkillProvider();
    vi.spyOn(p as any, 'fetchIndex').mockResolvedValue(BUNDLED_PLUGIN_IDS.map((id) => ({ id, type: 'plugin', version: '1.0.0', sourceRef: id })));
    inst.installPlugin.mockResolvedValue(missing);
    inst.isPluginInstalled.mockReturnValue(false);
    await p.ensureBundledPluginsInstalled();
    expect(inst.installPlugin).toHaveBeenCalled();
    expect(git).not.toHaveBeenCalled();
  });
});

describe('installGit', () => {
  it('runs once when two ask at the same time', async () => {
    const real = await vi.importActual<typeof import('../src/main/prerequisite-installer')>('../src/main/prerequisite-installer');
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    // An unsupported system: the real installers (password windows) must not run from a test.
    Object.defineProperty(process, 'platform', { value: 'freebsd' });
    try {
      const a = real.installGit();
      const b = real.installGit();
      expect(b).toBe(a);
      expect((await a).success).toBe(false);
      expect(real.installGit()).not.toBe(a); // a later press tries again
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });
});
