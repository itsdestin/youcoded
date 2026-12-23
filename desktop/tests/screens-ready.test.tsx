// @vitest-environment jsdom
// The computer's rarely used screens (Settings first) load after the first screen, not during it.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useScreensReady, useScreensReadyAfterFirstScreen } from '../src/renderer/state/screens-ready';

afterEach(() => { vi.unstubAllGlobals(); });

describe('screens ready on the computer', () => {
  it('waits for the open chats to be listed and then an idle moment', () => {
    const idle: Array<() => void> = [];
    vi.stubGlobal('requestIdleCallback', (cb: () => void) => idle.push(cb));
    vi.stubGlobal('cancelIdleCallback', () => {});
    const { result, rerender, unmount } = renderHook(({ loaded }) => { useScreensReadyAfterFirstScreen(true, loaded); return useScreensReady(); }, { initialProps: { loaded: false } });
    expect(result.current).toBe(false);
    expect(idle).toHaveLength(0);
    rerender({ loaded: true });
    expect(result.current).toBe(false);
    idle.forEach((cb) => cb());
    rerender({ loaded: true });
    expect(result.current).toBe(true);
    unmount(); // before the stubs are removed
  });
});
