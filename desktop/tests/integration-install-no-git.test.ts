// A paired screen's Install passes fetchGit:false (remote-join-refusals.test.ts): no Git installer may open then.
import { describe, it, expect, vi } from 'vitest';
import fs from 'fs'; import os from 'os'; import path from 'path';

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'integration-nogit-'));
vi.mock('os', async () => {
  const actual = await vi.importActual<typeof os>('os');
  return { ...actual, default: { ...actual, homedir: () => tmpHome }, homedir: () => tmpHome };
});
const { installGit } = vi.hoisted(() => ({ installGit: vi.fn(async () => ({ success: false })) }));
vi.mock('../src/main/prerequisite-installer', () => ({ installGit }));
vi.mock('../src/main/plugin-installer', async () => {
  const { GIT_MISSING_MESSAGE } = await import('../src/main/git-on-demand');
  return { installPlugin: async () => ({ status: 'failed', error: GIT_MISSING_MESSAGE }), uninstallPlugin: async () => ({}) };
});
const { IntegrationInstaller } = await import('../src/main/integration-installer');

async function install(fetchGit: boolean) {
  installGit.mockClear();
  const installer = new IntegrationInstaller({ getPluginEntryById: async () => ({ id: 'p' }) } as never);
  vi.spyOn(installer, 'listCatalog').mockResolvedValue({ version: 't', integrations: [{ slug: 's', status: 'available', setup: { type: 'plugin', pluginId: 'p' } }] } as never);
  await installer.install('s', { fetchGit });
}

describe('installing an integration when Git is missing', () => {
  it('opens Git’s installer only for a press on this computer', async () => {
    await install(false);
    expect(installGit).not.toHaveBeenCalled();
    await install(true);
    expect(installGit).toHaveBeenCalledTimes(1);
  });
});
