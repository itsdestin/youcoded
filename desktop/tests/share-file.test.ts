// @vitest-environment jsdom
// The phone app's ways out for its own files (Download to the phone, or Share) and for a computer's (Download).
import { describe, it, expect, vi, afterEach } from 'vitest';
import { canDownload, canShare, downloadFile, shareFile } from '../src/renderer/components/artifact-views/download-file';

let remote = false; let shareFiles = true; let noun = 'phone';
vi.mock('../src/renderer/platform', async (orig) => ({ ...(await orig<object>()), isRemoteMode: () => remote, deviceNoun: () => noun, getCapabilities: () => ({ shareFiles }) }));
const notices: string[] = [];
vi.mock('../src/renderer/utils/announce', () => ({ announce: (m: string) => { notices.push(m); } }));

afterEach(() => { remote = false; shareFiles = true; noun = 'phone'; notices.length = 0; delete (window as any).claude; });

describe('how a file leaves the screen', () => {
  const phone = (answer: unknown) => {
    const shareFile = vi.fn(async () => answer);
    const download = vi.fn(async () => ({ ok: true }));
    (window as any).claude = { android: { shareFile }, artifacts: { download } };
    return { shareFile, download };
  };

  it('the phone app offers both for its own file, and Share says why when it will not', async () => {
    const p = phone({ ok: false, reason: 'Only files in your Projects folder or a “No folder” chat can be shared.' });
    expect([canDownload(), canShare()]).toEqual([true, true]);
    await shareFile('/data/home/notes.zip');
    expect(p.shareFile).toHaveBeenCalledWith('/data/home/notes.zip');
    expect(p.download).not.toHaveBeenCalled();
    expect(notices).toEqual(['Couldn’t share notes.zip. Only files in your Projects folder or a “No folder” chat can be shared.']);
  });

  it('a computer’s file is downloaded only, and a computer’s own window has neither', async () => {
    const p = phone({ ok: true });
    remote = true;
    expect([canDownload(), canShare()]).toEqual([true, false]);
    await downloadFile('/home/me/notes.zip');
    expect(p.download).toHaveBeenCalled();
    expect(p.shareFile).not.toHaveBeenCalled();
    remote = false; shareFiles = false; noun = 'computer';
    expect([canDownload(), canShare()]).toEqual([false, false]);
  });
});
