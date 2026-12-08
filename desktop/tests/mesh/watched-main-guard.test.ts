// H4, by ORIGIN on the main side: an open or reveal request that carries a chat another device runs as its origin is refused, because its path names a file on that device. A request with no chat origin (Settings, a project, a download)
// is never refused, even from a window whose selected tab is a watched chat: that false refusal ("That file is on another device.") is what the first, per-window version caused.
import { afterEach, describe, expect, it, vi } from 'vitest';

const openPath = vi.fn(async (_p?: string) => ''); const showItemInFolder = vi.fn();
vi.mock('electron', () => ({ shell: { showItemInFolder, openPath, openExternal: vi.fn() }, clipboard: {}, dialog: {}, nativeImage: {}, app: { getPath: () => '/tmp' }, BrowserWindow: class {} }));
vi.mock('../../src/main/safe-open', () => ({ safeOpenExternal: vi.fn(), openPathSafely: async (p: string) => { openPath(p); return ''; } }));
vi.mock('../../src/main/mesh-remote-chats', () => ({ remoteChats: () => ({ owns: (id: string) => id === 'watched-1' }) }));
const { findChannel } = await import('../../src/main/ipc/channel-table');
const { isWatchedOrigin } = await import('../../src/main/ipc/session');

afterEach(() => { openPath.mockClear(); showItemInFolder.mockClear(); });
const open = (extra: object) => findChannel('shell:open-path')!.handler({ filePath: '/home/x/notes.md', ...extra } as never, { windowId: 1 } as never);
const reveal = (extra: object) => findChannel('shell:show-item-in-folder')!.handler({ filePath: '/home/x/notes.md', ...extra } as never, { windowId: 1 } as never);

describe('isWatchedOrigin', () => {
  it('is true only for a chat another device runs', () => {
    expect(isWatchedOrigin('watched-1')).toBe(true); expect(isWatchedOrigin('local-1')).toBe(false);
    expect(isWatchedOrigin(undefined)).toBe(false); expect(isWatchedOrigin('')).toBe(false); expect(isWatchedOrigin(7)).toBe(false);
  });
});

describe('open and reveal by origin', () => {
  it('a path a watched chat produced answers a sentence and opens nothing', async () => {
    expect(await open({ originSessionId: 'watched-1' })).toBe('That file is on another device.');
    await reveal({ originSessionId: 'watched-1' });
    expect(openPath).not.toHaveBeenCalled(); expect(showItemInFolder).not.toHaveBeenCalled();
  });
  it('a path a local chat produced opens and reveals', async () => {
    expect(await open({ originSessionId: 'local-1' })).toBe('');
    await reveal({ originSessionId: 'local-1' });
    expect(openPath).toHaveBeenCalledWith('/home/x/notes.md'); expect(showItemInFolder).toHaveBeenCalledWith('/home/x/notes.md');
  });
  it('a request with no chat origin (Settings, a project, a download) is never refused', async () => {
    expect(await open({})).toBe('');
    await reveal({});
    expect(openPath).toHaveBeenCalledTimes(1); expect(showItemInFolder).toHaveBeenCalledTimes(1);
  });
});
