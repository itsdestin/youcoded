// The Android app on its own: Download says it is saving, then where the file went, and a failure is the plain sentence.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../src/renderer/android-page', () => ({ phoneOs: () => 'android', isAndroidAppPage: () => true }));
const said: string[] = [];
vi.mock('../src/renderer/utils/announce', () => ({ announce: (text: string) => said.push(text) }));
import { canDownload, downloadFile } from '../src/renderer/components/artifact-views/download-file';

const answer = (download: () => Promise<unknown>) => { (globalThis as any).window = { __PLATFORM__: 'android', claude: { artifacts: { download } } }; };
const before = (globalThis as any).window;
beforeEach(() => { said.length = 0; });
afterEach(() => { (globalThis as any).window = before; });

describe('Download on a phone used by itself', () => {
  it('is offered, and names the file as the phone saved it', async () => {
    answer(async () => ({ ok: true, name: 'Lease (1).pdf' }));
    expect(canDownload()).toBe(true);
    await downloadFile('/x/Lease.pdf');
    expect(said).toEqual(['Saving Lease.pdf to this device…', 'Saved to Downloads/Lease (1).pdf']);
  });
  it('says only that it could not, never a reason written for another screen', async () => {
    answer(async () => ({ ok: false, error: 'sensitive' }));
    await downloadFile('/x/.env');
    expect(said.at(-1)).toBe('Couldn’t download .env.');
  });
});
