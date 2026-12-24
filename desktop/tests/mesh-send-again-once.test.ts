// @vitest-environment jsdom
// "Send again" in a chat another device runs carries the message's own id (that device takes each id once), and a copy it already has draws nothing.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sendAgain } from '../src/renderer/state/submit-outgoing';
import { applyWatchState, resetWatchStates } from '../src/renderer/state/watch-state';

const stored = new Map<string, string>();
vi.stubGlobal('localStorage', { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => { stored.set(k, v); }, removeItem: (k: string) => { stored.delete(k); }, key: (i: number) => [...stored.keys()][i] ?? null, get length() { return stored.size; } });
Object.defineProperty(window, 'localStorage', { configurable: true, value: globalThis.localStorage });
afterEach(() => { resetWatchStates(); stored.clear(); delete (window as any).claude; });

function bridge(reply: () => unknown) {
  const action = vi.fn(async (_s: string, a: any) => (a.kind === 'identity' ? { status: 'identity', identity: { queueId: 'q', sendEpoch: 'e' } } : reply()));
  (window as any).claude = { session: { queue: { action }, canSend: () => true, onWatchState: () => undefined }, on: {} };
  return action;
}
const again = (dispatch: any) => sendAgain({ sessionId: 's', sendId: 'first-id', provider: 'claude', content: 'hello', attachments: [], dispatch });
const enqueued = (action: ReturnType<typeof bridge>) => action.mock.calls.map((c) => c[1]).filter((a) => a.kind === 'enqueue').map((a) => a.payload.sendId);

describe('Send again', () => {
  it('in a watched chat uses the same id, so the old bubble goes and nothing is drawn twice', async () => {
    applyWatchState({ sessionId: 's', hostDevice: 'h', version: 'v', state: 'live' });
    const action = bridge(() => ({ status: 'queued', duplicate: true, itemId: 'first-id', sendId: 'first-id' }));
    const dispatch = vi.fn();
    again(dispatch);
    await vi.waitFor(() => expect(enqueued(action)).toEqual(['first-id']));
    await vi.waitFor(() => expect([...stored.keys()].filter((k) => k.includes("first-id"))).toEqual([]));
    expect(dispatch.mock.calls.map(([a]) => a.type)).toEqual(['SEND_DISCARD']);
  });
  it('in a chat of this device is a new send, as before', async () => {
    const action = bridge(() => ({ status: 'queued', itemId: 'x', sendId: 'x' }));
    again(vi.fn());
    await vi.waitFor(() => expect(enqueued(action)).toHaveLength(1));
    expect(enqueued(action)[0]).not.toBe('first-id');
  });
});
