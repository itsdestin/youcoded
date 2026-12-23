// A new computer has no Git when the app starts, so the built-in skills cannot be fetched at launch. They must be
// fetched again when setup ends, or the whole first session is without them.
import { EventEmitter } from 'events';
import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BUNDLED_PLUGIN_IDS } from '../src/shared/bundled-plugins';

const inst = vi.hoisted(() => ({
  installPlugin: vi.fn(), upgradePluginFromLocal: vi.fn(), upgradePluginFromGit: vi.fn(), refreshLocalMarketplaceCache: vi.fn(),
  readPluginVersion: vi.fn(), isPluginInstalled: vi.fn(), sweepStaleUpgradeDirs: vi.fn(), readPinMarker: vi.fn(),
  materializePinnedSource: vi.fn(), marketplaceCacheDir: vi.fn(() => '/tmp/cache'),
}));
vi.mock('../src/main/plugin-installer', () => inst);
vi.mock('../src/main/logger', () => ({ log: vi.fn() }));
vi.mock('../src/main/mcp-reconciler', () => ({ reconcileMcp: vi.fn(async () => ({})) }));
vi.mock('../src/main/hook-reconciler', () => ({ reconcileHooks: vi.fn(async () => ({})) }));
vi.mock('electron', () => ({ app: { getVersion: () => '1.0.0', getPath: () => '/tmp' }, ipcMain: {}, BrowserWindow: { getAllWindows: () => [] } }));

const { LocalSkillProvider } = await import('../src/main/skill-provider');
const { installBuiltInsWhenSetupEnds } = await import('../src/main/launch-chores');

function provider() {
  const p = new LocalSkillProvider();
  vi.spyOn(p as any, 'fetchIndex').mockResolvedValue(
    BUNDLED_PLUGIN_IDS.map((id) => ({ id, type: 'plugin', version: '1.0.0', sourceType: 'local', sourceRef: id, sourceMarketplace: 'youcoded' })));
  vi.spyOn(p.configStore, 'recordPackageInstall').mockImplementation(() => {});
  return p;
}

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.YOUCODED_PROFILE;
  inst.readPluginVersion.mockReturnValue('1.0.0');
});

describe('built-in skills after first setup', () => {
  it('installs what launch could not, once setup ends', async () => {
    const p = provider();
    const have = new Set<string>();
    let git = false;
    inst.isPluginInstalled.mockImplementation((id: string) => have.has(id));
    inst.installPlugin.mockImplementation(async ({ id }: { id: string }) => {
      if (!git) return { status: 'failed', error: 'Git is not installed on this computer.' };
      have.add(id);
      return { status: 'installed' };
    });
    const manager = new EventEmitter();
    installBuiltInsWhenSetupEnds(manager, p);

    await p.ensureBundledPluginsInstalled(); // launch: no Git yet
    expect(have.size).toBe(0);
    git = true; // setup installed it
    manager.emit('launch-wizard');

    await vi.waitFor(() => expect([...have].sort()).toEqual([...BUNDLED_PLUGIN_IDS].sort()));
  });

  it('waits for a run already going, so two never download at once', async () => {
    const p = provider();
    const have = new Set<string>();
    let running = 0;
    let most = 0;
    inst.isPluginInstalled.mockImplementation((id: string) => have.has(id));
    inst.materializePinnedSource.mockResolvedValue({ ok: false, error: 'offline' });
    inst.installPlugin.mockImplementation(async ({ id }: { id: string }) => {
      most = Math.max(most, ++running);
      await new Promise((r) => setTimeout(r, 1));
      running--;
      have.add(id);
      return { status: 'installed' };
    });
    await Promise.all([p.ensureBundledPluginsInstalled(), p.ensureBundledPluginsInstalled()]);
    expect(most).toBe(1);
    expect(inst.installPlugin).toHaveBeenCalledTimes(BUNDLED_PLUGIN_IDS.length);
  });
});

// The two boot paths are too big to run here; dropping either call would leave the tests above green.
describe('both boot paths ask for it', () => {
  it.each(['main/main.ts', 'main/headless/headless-boot.ts'])('%s wires the first wizard and the reopened one', (file) => {
    const source = readFileSync(join(__dirname, '../src', file), 'utf8');
    expect(source.match(/installBuiltInsWhenSetupEnds\(\w+, skillProvider\)/g)).toHaveLength(2);
  });
});
