import { describe, test, expect, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'integration-uninstall-home-'));
vi.mock('os', async () => {
  const actual = await vi.importActual<typeof os>('os');
  return { ...actual, default: { ...actual, homedir: () => tmpHome }, homedir: () => tmpHome };
});
const { IntegrationInstaller } = await import('../src/main/integration-installer');

describe('IntegrationInstaller.uninstall', () => {
  test('keeps manifest changes made while the catalog lookup was in flight', async () => {
    const installer = new IntegrationInstaller();
    installer.writeManifest({ a: { slug: 'a', installed: true, connected: true } as any });
    vi.spyOn(installer, 'listCatalog').mockImplementation(async () => {
      // Another integration finishes installing during the await.
      installer.writeManifest({
        a: { slug: 'a', installed: true, connected: true } as any,
        b: { slug: 'b', installed: true, connected: true } as any,
      });
      return { version: 't', integrations: [] } as any;
    });
    await installer.uninstall('a');
    const m = installer.readManifest();
    expect(m.a).toBeUndefined();
    expect(m.b?.installed).toBe(true);
  });
});
