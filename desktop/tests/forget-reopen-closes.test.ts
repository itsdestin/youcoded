// Closing the tab of a chat that did not reopen is a close like any other: every device is told, so none starts it again.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { IPC } from '../src/shared/backend-contract';
import { findChannel } from '../src/main/ipc/channel-table';
import { bindSessionOps } from '../src/main/ipc/session';
import * as active from '../src/main/mesh/active';

afterEach(() => { bindSessionOps(null); vi.restoreAllMocks(); });

describe('session:forget-reopen', () => {
  it('records the close for the open the chat was in, then drops it from the list; one another computer is running is not closed there', async () => {
    const told: string[] = []; const forgotten: string[][] = [];
    vi.spyOn(active, 'activeMeshUi').mockReturnValue({ chatKeyFor: () => null, chatElsewhere: async (_k: string, id: string) => (id === 'c2' ? 'claude-code:c2' : null), userClosedChat: async (chat: string, open: string) => { told.push(`${chat} ${open}`); } } as never);
    bindSessionOps({ welcomeBackStore: { ready: Promise.resolve(), atLaunch: async () => [{ conversationId: 'c1', provider: 'claude', instance: 'open-1' }, { conversationId: 'c2', provider: 'claude', instance: 'open-2' }], forget: (ids: string[]) => { forgotten.push(ids); } } } as never);
    await (findChannel(IPC.SESSION_FORGET_REOPEN)!.handler as (p: unknown, c: unknown) => Promise<unknown>)({ ids: ['c1', 'c2'] }, { door: 'desktop' });
    await new Promise((r) => setTimeout(r, 10));
    expect(told).toEqual(['claude-code:c1 open-1']);
    expect(forgotten).toEqual([['c1', 'c2']]);
  });
});
