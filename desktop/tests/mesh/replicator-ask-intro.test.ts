// Asking for a chat's announcement counts against what this device may send: past it the server closes the connection.
import { describe, expect, it, vi } from 'vitest';
import { askIntro } from '../../src/main/mesh/replicator/receive';
import { wireId } from './replicator-world';

describe('asking about a chat this device has not heard of', () => {
  it('waits for a later list when there is no room to send, without spending the ask', () => {
    const sendLive = vi.fn(); const take = vi.fn(() => true); let room = false;
    const ctx = { budget: { hasMessageRoom: () => room }, sendLive, bump: vi.fn() } as never;
    const peer = { id: wireId('peer'), introOut: { take } } as never;
    expect(askIntro(ctx, peer, wireId('v'))).toBe(false);
    expect([sendLive.mock.calls.length, take.mock.calls.length]).toEqual([0, 0]);
    room = true;
    expect(askIntro(ctx, peer, wireId('v'))).toBe(true);
    expect(sendLive).toHaveBeenCalledOnce();
  });
});
