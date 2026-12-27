// "Continue when my limit resets" goes with a chat that moves, and stops on the computer it left.
import { describe, it, expect, vi } from 'vitest';
import { LimitResume, type LimitResumeDeps } from '../src/main/limit-resume';

function computer(saved: Record<string, number> = {}) {
  let now = 1_000_000;
  const store = { ...saved };
  const share = vi.fn(); const send = vi.fn(async () => true);
  const deps: LimitResumeDeps = {
    publish: () => {}, engine: () => 'native', liveChats: () => [{ sessionId: 's', key: 'native:c' }], usage: async () => null,
    screen: () => null, cardOpen: () => false, working: () => false, send, share,
    store: { load: async () => ({ ...store }), save: async (c) => { for (const k of Object.keys(store)) delete store[k]; Object.assign(store, c); } },
    now: () => now,
  };
  return { limit: new LimitResume(deps), store, share, send, later: (ms: number) => { now += ms; }, now: () => now };
}

describe('a wait for the limit reset, across computers', () => {
  it('goes on waiting on the computer the chat arrives on, and sends there once', async () => {
    const c = computer();
    await c.limit.carry('s', c.now() + 60_000);
    expect(c.share).toHaveBeenCalledWith('native:c', c.now() + 60_000);
    c.later(95_000); await c.limit.tick();
    expect(c.send).toHaveBeenCalledTimes(1);
    expect(c.share).toHaveBeenLastCalledWith('native:c', null);
    c.limit.stop();
  });

  it('stops on the computer it left, without clearing what the other one now carries', async () => {
    const c = computer();
    await c.limit.carry('s', c.now() + 60_000);
    c.share.mockClear();
    c.limit.movedAway('s');
    c.later(95_000); await c.limit.tick();
    expect(c.send).not.toHaveBeenCalled();
    expect(c.share).not.toHaveBeenCalled();
    expect(c.store).toEqual({});
  });

  it('does not arm again a wait this computer saved itself before closing', async () => {
    const c = computer({ 'native:c': 1_060_000 });
    await c.limit.carry('s', 1_060_000);
    c.later(95_000); await c.limit.tick();
    expect(c.send).not.toHaveBeenCalled();
    c.limit.stop();
  });
});
