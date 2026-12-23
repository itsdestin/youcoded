// @vitest-environment jsdom
// A page's own assistant chat has no Skip permissions switch, so it asks as usual even with the Settings unlock on (#283).
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { usePageAssistant } from '../src/renderer/components/pages/use-page-assistant';

describe('a page assistant chat with Skip permissions unlocked in Settings', () => {
  it('starts and reopens with approvals on', async () => {
    const create = vi.fn(async () => ({ id: 'new-1' }));
    (window as any).claude = { session: { create }, defaults: { get: async () => ({ model: 'opus', skipPermissions: true }) } };
    const { result } = renderHook(() => usePageAssistant({ id: 'p1' } as any));
    await act(() => result.current.startNew());
    await act(() => result.current.openChat({ provider: 'claude', conversationId: 'c1', cwd: '/p', live: false } as any));
    expect((create.mock.calls as any[]).map((c) => c[0].skipPermissions)).toEqual([false, false]);
  });
});
