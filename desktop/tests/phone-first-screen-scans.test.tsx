// @vitest-environment jsdom
// The welcome screen only needs to know whether any past chat exists. Count the full history reads it makes.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { useState } from 'react';
import { renderHook, act, cleanup } from '@testing-library/react';
import { usePhoneFirstScreen } from '../src/renderer/hooks/usePhoneFirstScreen';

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
