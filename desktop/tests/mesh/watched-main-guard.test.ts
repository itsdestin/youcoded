// H4, by MECHANISM on the main side: a window that shows a chat ANOTHER device runs cannot open or reveal a file on this device, whatever surface asked. The open-file and reveal handlers receive only a path, which in a watched
// chat names a file on the other device, so they ask one question (windowShowsWatchedChat) instead of every screen being listed.
import { afterEach, describe, expect, it, vi } from 'vitest';

const openPath = vi.fn(async (_p?: string) => ''); const showItemInFolder = vi.fn();
vi.mock('electron', () => ({ shell: { showItemInFolder, openPath, openExternal: vi.fn() }, clipboard: {}, dialog: {}, nativeImage: {}, app: { getPath: () => '/tmp' }, BrowserWindow: class {} }));
vi.mock('../../src/main/safe-open', () => ({ safeOpenExternal: vi.fn(), openPathSafely: async (p: string) => { openPath(p); return ''; } }));
vi.mock('../../src/main/mesh-remote-chats', () => ({ remoteChats: () => ({ owns: (id: string) => id === 'watched-1' }) }));
const { findChannel } = await import('../../src/main/ipc/channel-table');
const { bindSessionOps, windowShowsWatchedChat } = await import('../../src/main/ipc/session');

const selected = new Map<number, string>([[1, 'watched-1'], [2, 'local-1']]);
afterEach(() => { bindSessionOps(null); openPath.mockClear(); showItemInFolder.mockClear(); });
const bind = () => bindSessionOps({ windowRegistry: { getSelectedSessionOf: (w: number) => selected.get(w) ?? null } } as never);

describe('windowShowsWatchedChat', () => {
  it('is true only for a window whose shown chat is another device\'s', () => {
    bind();
    expect(windowShowsWatchedChat(1)).toBe(true); expect(windowShowsWatchedChat(2)).toBe(false); expect(windowShowsWatchedChat(9)).toBe(false);
    expect(windowShowsWatchedChat(undefined)).toBe(false);
  });
  it('is false while the app is not ready (nothing is blocked on a guess)', () => { expect(windowShowsWatchedChat(1)).toBe(false); });
});

describe('open and reveal refuse for a window showing a watched chat', () => {
  it('Open file answers a sentence and opens nothing; Reveal does nothing', async () => {
    bind();
    expect(await findChannel('shell:open-path')!.handler({ filePath: '/home/x/notes.md' } as never, { windowId: 1 } as never)).toBe('That file is on another device.');
    await findChannel('shell:show-item-in-folder')!.handler({ filePath: '/home/x/notes.md' } as never, { windowId: 1 } as never);
    expect(openPath).not.toHaveBeenCalled(); expect(showItemInFolder).not.toHaveBeenCalled();
  });
  it('a window showing a local chat opens and reveals as always', async () => {
    bind();
    expect(await findChannel('shell:open-path')!.handler({ filePath: '/home/x/notes.md' } as never, { windowId: 2 } as never)).toBe('');
    await findChannel('shell:show-item-in-folder')!.handler({ filePath: '/home/x/notes.md' } as never, { windowId: 2 } as never);
    expect(openPath).toHaveBeenCalledWith('/home/x/notes.md'); expect(showItemInFolder).toHaveBeenCalledWith('/home/x/notes.md');
  });
});
