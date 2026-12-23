// @vitest-environment jsdom
// The welcome screen only needs to know whether any past chat exists. Count the full history reads it makes.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { useState } from 'react';
import { renderHook, act, cleanup } from '@testing-library/react';
import { usePhoneFirstScreen } from '../src/renderer/hooks/usePhoneFirstScreen';

const opened = vi.hoisted(() => vi.fn());
vi.mock('../src/renderer/state/past-chat-reader', () => ({ openPastChat: opened }));

afterEach(cleanup);

function mount(rows: unknown[]) {
  const browse = vi.fn(async () => rows);
  (window as any).claude = { session: { browse } };
  const lastClosedRef = { current: null };
  const pastSkipRef = { current: new Set<string>() };
  const hook = renderHook(({ resumeRequested }) => {
    const [hasResumable, setHasResumable] = useState<boolean | null>(null);
    return usePhoneFirstScreen({ isFirstRun: false, phoneLayout: false, sessions: [], pastTab: null, sessionListLoaded: true,
      remoteCatchingUp: false, resumeRequested, resumeProbe: 0, hasResumable, setHasResumable, lastClosedRef, pastSkipRef });
  }, { initialProps: { resumeRequested: false } });
  const openAndClose = async () => {
    for (const resumeRequested of [true, false, true, false]) {
      hook.rerender({ resumeRequested });
      await act(async () => {});
    }
  };
  return { browse, openAndClose };
}

describe('usePhoneFirstScreen history reads', () => {
  it('reads once when there is a past chat, however often Resume opens and closes', async () => {
    const { browse, openAndClose } = mount([{ sessionId: 'a' }]);
    await act(async () => {});
    await openAndClose();
    expect(browse).toHaveBeenCalledTimes(1);
  });

  it('keeps asking while the answer is still no', async () => {
    const { browse, openAndClose } = mount([]);
    await act(async () => {});
    await openAndClose();
    expect(browse).toHaveBeenCalledTimes(5);
  });
});

describe('usePhoneFirstScreen opening the last chat', () => {
  // Opened by itself, such a chat could only show an error, or be one this device cannot continue.
  it('skips chats that have not synced or whose folder is not here', async () => {
    (window as any).claude = { session: { browse: vi.fn(async () => [
      { sessionId: 'waiting', lastModified: 3, notSyncedYet: true },
      { sessionId: 'elsewhere', lastModified: 2, missingProject: true },
      { sessionId: 'here', lastModified: 1 },
    ]) } };
    const lastClosedRef = { current: null };
    const pastSkipRef = { current: new Set<string>() };
    renderHook(() => usePhoneFirstScreen({ isFirstRun: false, phoneLayout: true, sessions: [], pastTab: null, sessionListLoaded: true,
      remoteCatchingUp: false, resumeRequested: false, resumeProbe: 0, hasResumable: null, setHasResumable: () => {}, lastClosedRef, pastSkipRef }));
    await act(async () => {});
    expect(opened.mock.calls.map((c) => c[0].sessionId)).toEqual(['here']);
  });
});
