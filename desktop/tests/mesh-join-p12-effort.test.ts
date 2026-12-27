// A built-in or Antigravity chat's thinking level is kept per chat so it goes with the chat.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { nativeChannels } from '../src/main/ipc/native';
import { bindSessionOps } from '../src/main/ipc/session';
import { chatModesOf } from '../src/main/chat-modes';
import { IPC } from '../src/shared/backend-contract';

afterEach(() => bindSessionOps(null));
const run = (name: string, payload: unknown, runtime: unknown) =>
  (nativeChannels.find((d) => d.name === name)!.handler as (p: unknown, c: unknown) => Promise<any>)(payload, { door: 'desktop', windowId: 1, runtime });

describe('the thinking level of a chat', () => {
  it('is remembered for the chat once it has changed, and not when the change failed', async () => {
    bindSessionOps({ sessionIdMap: new Map(), nativeHost: {}, sessionManager: { getSession: () => undefined }, storeIdOf: (id: string) => id } as never);
    const nativeHost = { setEffort: vi.fn(async (_id: string, e: string) => ({ status: e === 'bad' ? 'failed' : 'changed' })) };
    await run(IPC.NATIVE_SET_EFFORT, { sessionId: 'effort-1', effort: 'xhigh' }, { nativeHost });
    expect((await chatModesOf('effort-1')).effort).toBe('xhigh');
    await run(IPC.NATIVE_SET_EFFORT, { sessionId: 'effort-2', effort: 'bad' }, { nativeHost });
    expect((await chatModesOf('effort-2')).effort).toBeUndefined();
  });
});
