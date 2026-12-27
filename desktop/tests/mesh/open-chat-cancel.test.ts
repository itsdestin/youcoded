// "No longer wanted" reaches an open that is still waiting on the other computer, so its late answer shows no tab.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import { bindMeshWatcher } from '../../src/main/mesh/watch/app-bridge';

vi.mock('electron', () => ({ app: { getPath: () => '/nowhere' }, ipcMain: {} }));
afterEach(() => bindMeshWatcher(null));

describe('cancelling an open that is still on its way', () => {
  it('turns "still wanted" off for that window and chat only, and a new press turns it on again', async () => {
    const asked: Array<() => boolean> = [];
    bindMeshWatcher({ show: (_p: unknown, o: { stillWanted: () => boolean }) => { asked.push(o.stillWanted); return new Promise(() => undefined); }, close: () => undefined } as never);
    const watchChat = vi.fn(() => ({ chatClosed: false }));
    const ui = new MeshDevicesUi({ chats: async (c: string) => [{ chatId: c, mainVersion: 'v', versions: [{ version: 'v' }] }], watchChat } as never);
    ui.chatFacts = (async (c: string) => [{ chatId: c, device: 'd', deviceOnline: true, runtime: 'claude-code' }]) as never;
    const open = async (chat: string, window: number): Promise<void> => { const n = asked.length; void ui.openChat(chat, window); await vi.waitFor(() => expect(asked.length).toBe(n + 1)); };
    await open('claude-code:a', 1); await open('claude-code:b', 1); await open('claude-code:a', 2);
    ui.cancelOpenChat('claude-code:a', 1);
    expect(asked.map((w) => w())).toEqual([false, true, true]);
    await open('claude-code:a', 1);
    expect(asked[3]()).toBe(true);
    // a person's press may still start a chat that was closed, unlike the app looking by itself
    expect(watchChat.mock.calls[0]).toEqual(['d', 'v']);
  });
});
