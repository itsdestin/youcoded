// @vitest-environment jsdom
// A past chat whose messages are still being copied here waits for them instead of failing.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, cleanup } from '@testing-library/react';
import { readOnceArrived } from '../src/renderer/state/past-chat-arriving';
import { useChatStuck } from '../src/renderer/state/chat-stuck';
import { COPY } from '../src/shared/chatsearch-refs';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });
const arriving = () => new Error(COPY.meshArriving);

describe('readOnceArrived', () => {
  it('shows the downloading strip until the messages land, then hands them over', async () => {
    let here = false;
    const read = vi.fn(async () => { if (!here) throw arriving(); return 'page'; });
    const stuck = renderHook(() => useChatStuck('tab-a'));
    const result = readOnceArrived('tab-a', read, () => true);
    await vi.advanceTimersByTimeAsync(0);
    stuck.rerender();
    expect(stuck.result.current?.kind).toBe('downloading');
    here = true;
    await vi.advanceTimersByTimeAsync(2000);
    await expect(result).resolves.toBe('page');
    stuck.rerender();
    expect(stuck.result.current).toBeUndefined();
  });

  it('stops asking once the chat is closed', async () => {
    let open = true;
    const read = vi.fn(async () => { throw arriving(); });
    const result = readOnceArrived('tab-b', read, () => open).catch(() => 'stopped');
    await vi.advanceTimersByTimeAsync(0);
    open = false;
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(result).resolves.toBe('stopped');
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('leaves any other failure as it was, at once', async () => {
    await expect(readOnceArrived('tab-c', async () => { throw new Error(COPY.meshAway); }, () => true)).rejects.toThrow(COPY.meshAway);
  });
});
