// What a device is first called: never with the network's ending, and on a Mac the name from its settings.
import os from 'os';
import { afterEach, describe, expect, it, vi } from 'vitest';

const scutil = vi.fn<() => string>();
vi.mock('child_process', async (real) => ({ ...(await real<typeof import('child_process')>()), execFileSync: () => scutil() }));

const platform = process.platform;
const on = (p: NodeJS.Platform, host: string) => { Object.defineProperty(process, 'platform', { value: p }); vi.spyOn(os, 'hostname').mockReturnValue(host); };
const name = async () => { vi.resetModules(); return (await import('../src/main/sync-spaces/device-registry')).selfDeviceName(); };

afterEach(() => { Object.defineProperty(process, 'platform', { value: platform }); vi.restoreAllMocks(); vi.unstubAllEnvs(); scutil.mockReset(); });

describe('a device\'s first name', () => {
  it('drops the network ending and nothing else, takes a Mac\'s own name, and leaves a given name alone', async () => {
    for (const [host, want] of [['test-iMac.local', 'test-iMac'], ['box.LAN', 'box'], ['pi.home', 'pi'], ['my.localhost.pc', 'my.localhost.pc']]) { on('linux', host); expect(await name()).toBe(want); }
    on('darwin', 'Sams-iMac.local'); scutil.mockReturnValue("Sam's iMac\n"); expect(await name()).toBe("Sam's iMac");
    scutil.mockImplementation(() => { throw new Error('no scutil'); }); expect(await name()).toBe('Sams-iMac');
    vi.stubEnv('YOUCODED_DEVICE_NAME', 'Kitchen.local'); expect(await name()).toBe('Kitchen.local');
  });
});
