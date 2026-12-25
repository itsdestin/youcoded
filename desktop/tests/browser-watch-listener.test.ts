// Watching/unwatching a browser picture many times must not pile 'destroyed' listeners on the window.
import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';

const client = vi.hoisted(() => ({ alive: false, running: false, on: vi.fn(), cachedState(): { run: string } | null { return this.running ? { run: 'running' } : null; }, commandIfAlive: vi.fn(), command: vi.fn(async () => true) }));
vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] }, ipcMain: { handle: vi.fn(), on: vi.fn() } }));
vi.mock('../src/main/assistant-browser/browser-electron', () => ({
  getBrowserClient: () => client,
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

  // A picture that failed to start (or a reloaded window) stayed "Waiting for the picture" for good: the stream
  // was counted as running, so asking again did nothing.
  it('a window that asks again gets the picture started afresh', async () => {
    const watch: any = browserChannels.find(c => c.name === IPC.BROWSER_WATCH);
    const sender: any = new EventEmitter();
    sender.id = 8;
    client.alive = true;
    client.running = true;
    await watch.handler({ sessionId: 's2' }, { sender });
    client.command.mockClear();
    client.commandIfAlive.mockClear();
    await watch.handler({ sessionId: 's2' }, { sender });
    expect(client.commandIfAlive).toHaveBeenCalledWith({ cmd: 'unwatch', sessionId: 's2' });
    expect(client.command).toHaveBeenCalledWith({ cmd: 'watch', sessionId: 's2' });
  });
});
