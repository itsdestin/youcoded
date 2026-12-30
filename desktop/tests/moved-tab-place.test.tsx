// @vitest-environment jsdom
// A tab moved in from another window goes last: the place it had at launch belongs to that window.
import { describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useWindowOwnershipFeed } from '../src/renderer/hooks/useWindowOwnershipFeed';

vi.mock('../src/renderer/state/chat-context', () => ({ useChatDispatch: () => vi.fn() }));

describe('a tab handed to this window', () => {
  it('is added without its launch place', () => {
    let acquired: (p: unknown) => void = () => undefined;
    (window as any).claude = { detach: { onOwnershipAcquired: (cb: typeof acquired) => { acquired = cb; return () => undefined; } } };
    const dispatch = vi.fn();
    renderHook(() => useWindowOwnershipFeed({
      registry: { has: () => false, dispatch, get: () => ({ sessions: [] }) } as any, firstPages: { refill: vi.fn(async () => undefined) } as any,
      setSessionId: vi.fn(), setMyWindowId: vi.fn(), setWindowDirectory: vi.fn(), setLeaderWindowId: vi.fn(), onChatLeft: vi.fn(), onWordsArrived: vi.fn(),
    }));
    acquired({ sessionId: 's', sessionInfo: { id: 's', launchPlace: 0 }, freshWindow: false });
    expect(dispatch.mock.calls[0][0].arriving[0].info).toEqual({ id: 's' });
  });
});
