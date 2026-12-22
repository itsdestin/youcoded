// @vitest-environment jsdom
// WHY (review F1): the words of a stopped message must come back once, to the screen that sent it, even after a reload.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { rememberMySend, takeBackStopped } from '../src/renderer/state/take-back';
import { routeSessionLive } from '../src/renderer/state/transcript-batch';
import { registerComposer } from '../src/renderer/state/chat-draft';
import { queueBrowserStorage } from './helpers/queue-browser-storage';
import type { QueuedItem } from '../src/shared/session-live-types';

const row = (sendId: string, extra: Partial<QueuedItem> = {}): QueuedItem => ({ queueId: `item-${sendId}`, sendId, content: 'stop me', timestamp: 1, status: 'waiting', takenBack: true, ...extra });
let append: ReturnType<typeof vi.fn>; let action: ReturnType<typeof vi.fn>; let off: () => void;
beforeEach(() => {
  Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true });
  append = vi.fn(); action = vi.fn(async () => ({ status: 'done' })); off = registerComposer({ append: append as never });
  (window as any).claude = { session: { queue: { action } } };
});
afterEach(() => { off(); delete (window as any).claude; });

describe('taking back a stopped message', () => {
  it('happens when the queue is announced to a screen', () => {
    rememberMySend('mine', 'x', []);
    routeSessionLive({ sessionId: 's', kind: 'queue', queue: [row('mine')] }, { batcher: { push: () => {} }, contextTokens: () => null });
    expect(append).toHaveBeenCalledTimes(1);
  });
  it('puts the sender\'s own words back once and removes the row', async () => {
    rememberMySend('mine', 'line one\nline two', ['/a.png']);
    takeBackStopped('s', [row('mine')]);
    takeBackStopped('s', [row('mine')]);
    expect(append).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'line one\nline two', ['/a.png']);
    expect(action).toHaveBeenCalledWith('s', { kind: 'remove', itemId: 'item-mine' });
  });
  it('leaves a row another screen sent, and an ordinary waiting row, alone', () => {
    rememberMySend('mine', 'x', []);
    takeBackStopped('s', [row('theirs'), row('mine', { takenBack: undefined })]);
    expect(append).not.toHaveBeenCalled(); expect(action).not.toHaveBeenCalled();
  });
  it('removes again, without putting the words back again, when the first removal was lost', async () => {
    action.mockRejectedValueOnce(new Error('connection dropped'));
    rememberMySend('mine', 'x', []);
    takeBackStopped('s', [row('mine')]);
    await new Promise((r) => setTimeout(r, 0));
    takeBackStopped('s', [row('mine')]);
    expect(action).toHaveBeenCalledTimes(2); expect(append).toHaveBeenCalledTimes(1);
  });
});
