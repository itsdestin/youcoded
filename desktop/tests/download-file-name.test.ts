// @vitest-environment jsdom
// The computer may be a Windows one: the toast names the file, never its whole path.
import { describe, it, expect, vi } from 'vitest';

const said: string[] = [];
vi.mock('../src/renderer/utils/announce', () => ({ announce: (text: string) => { said.push(text); } }));
vi.mock('../src/renderer/platform', () => ({ isRemoteMode: () => true, getCapabilities: () => ({}) }));
import { downloadFile } from '../src/renderer/components/artifact-views/download-file';

describe('downloadFile', () => {
  it('names a file held on a Windows computer by its own name', async () => {
    (window as any).claude = { artifacts: { download: vi.fn().mockResolvedValue({ ok: true }) } };
    await downloadFile('C:\\Users\\sam\\notes.md');
    expect(said).toEqual(['Saving notes.md to this device…']);
  });
});
