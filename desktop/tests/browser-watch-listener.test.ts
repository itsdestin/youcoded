// Watching/unwatching a browser picture many times must not pile 'destroyed' listeners on the window.
import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';

vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] }, ipcMain: { handle: vi.fn(), on: vi.fn() } }));
vi.mock('../src/main/assistant-browser/browser-electron', () => ({
  getBrowserClient: () => ({ alive: false, on: vi.fn(), cachedState: () => null, commandIfAlive: vi.fn(), command: vi.fn() }),
}));

import { browserChannels } from '../src/main/ipc/browser';
import { IPC } from '../src/shared/backend-contract';

describe('browser watch listeners', () => {
  it('adds one destroyed listener per window across watch/unwatch cycles', async () => {
    const watch: any = browserChannels.find(c => c.name === IPC.BROWSER_WATCH);
    const unwatch: any = browserChannels.find(c => c.name === IPC.BROWSER_UNWATCH);
    const sender: any = new EventEmitter();
    sender.id = 7;
    for (let i = 0; i < 15; i++) {
      await watch.handler({ sessionId: 's1' }, { sender });
      await unwatch.handler({ sessionId: 's1' }, { sender });
    }
    expect(sender.listenerCount('destroyed')).toBe(1);
  });
});
