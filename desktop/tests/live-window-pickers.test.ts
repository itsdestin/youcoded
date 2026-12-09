// After window 1 closes, pickers/save dialogs in a remaining window must attach to a LIVE window (not throw).
import { describe, it, expect, vi, beforeEach } from 'vitest';

const live = { isDestroyed: () => false, id: 'live' };
const dead = { isDestroyed: () => true, id: 'dead' };
const showOpenDialog = vi.fn(async () => ({ canceled: true, filePaths: [] as string[] }));
const fromWebContents = vi.fn((_: unknown): unknown => null);
const getAllWindows = vi.fn((): unknown[] => [dead, live]);

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp' },
  dialog: { showOpenDialog: (w: any, o: any) => { if (w?.isDestroyed?.()) throw new Error('Object has been destroyed'); return showOpenDialog(); } },
  BrowserWindow: { fromWebContents: (w: unknown) => fromWebContents(w), getAllWindows: () => getAllWindows() },
  clipboard: {}, nativeImage: {}, shell: {},
}));
vi.mock('../src/main/picture-actions', () => ({ runPictureAction: vi.fn(async (_a: any, _s: any, w: any) => w) }));

import { bindShell, shellChannels } from '../src/main/ipc/shell';
import { pickLiveWindow } from '../src/main/live-window';

const handler = (name: string) => (shellChannels.find((c) => c.name === name) as any).handler;

describe('pickers after the first window is closed', () => {
  beforeEach(() => { fromWebContents.mockReset(); fromWebContents.mockReturnValue(null); bindShell({ getMainWindow: () => dead as any }); });

  it('folder picker does not throw with a destroyed main window', async () => {
    await expect(handler('dialog:open-folder')({}, { sender: {} })).resolves.toBeNull();
  });
  it('prefers the window that asked', () => {
    fromWebContents.mockReturnValue(live);
    expect(pickLiveWindow({}, dead as any)).toBe(live);
  });
  it('save picture gets a live window', async () => {
    const w = await handler('shell:picture-action')({ action: 'save', src: 'x' }, { sender: {} });
    expect(w).toBe(live);
  });
});
