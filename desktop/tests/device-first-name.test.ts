// What a device is first called: never with the network's ending, and on a Mac the name from its settings.
import os from 'os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { windowsCannotWrite } from '../src/main/mesh/files/inbound';
import { conflictCopyName } from '../src/main/sync-spaces/guards';

const scutil = vi.fn<() => string>();   // throws: the Mac did not answer
vi.mock('child_process', async (real) => ({ ...(await real<typeof import('child_process')>()), execFile: (_f: string, _a: string[], _o: unknown, done: (e: Error | null, out: string) => void) => { try { done(null, scutil()); } catch (e) { done(e as Error, ''); } } }));

const platform = process.platform;
const on = (p: NodeJS.Platform, host: string) => { Object.defineProperty(process, 'platform', { value: p }); vi.spyOn(os, 'hostname').mockReturnValue(host); };
const name = async () => (await import('../src/main/sync-spaces/device-registry')).firstDeviceName();

afterEach(() => { Object.defineProperty(process, 'platform', { value: platform }); vi.restoreAllMocks(); vi.unstubAllEnvs(); scutil.mockReset(); });

describe('a device\'s first name', () => {
  it('drops the network ending and nothing else, takes a Mac\'s own name, and leaves a given name alone', async () => {
    for (const [host, want] of [['test-iMac.local', 'test-iMac'], ['box.LAN', 'box'], ['pi.home', 'pi'], ['my.localhost.pc', 'my.localhost.pc']]) { on('linux', host); expect(await name()).toBe(want); }
    on('darwin', 'Sams-iMac.local'); scutil.mockReturnValue("Sam's iMac\n"); expect(await name()).toBe("Sam's iMac");
    on('darwin', 'Sams-iMac.local'); scutil.mockImplementation(() => { throw new Error('no scutil'); }); expect(await name()).toBe('Sams-iMac');
    vi.stubEnv('YOUCODED_DEVICE_NAME', 'Kitchen.local'); expect(await name()).toBe('Kitchen.local');
  });

  it('a name with characters no file can have still makes a clashing copy every system can save, in the same folder', async () => {
    const copy = conflictCopyName('docs/notes.md', 'Sam/Max: "iMac" <1>|?*\\', new Date('2026-01-02T00:00:00Z'));
    expect(copy).toBe('docs/notes (from Sam-Max- -iMac- -1-, 2026-01-02).md');
    expect(windowsCannotWrite(copy)).toBe(false);
  });
});
