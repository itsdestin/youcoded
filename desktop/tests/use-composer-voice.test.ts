// @vitest-environment jsdom
// Holding Space starts voice typing, unless a recording already holds the microphone.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import { useComposerVoice } from '../src/renderer/components/composer/use-composer-voice';

afterEach(() => { cleanup(); delete (window as any).claude; });

describe('hold Space', () => {
  it.each([[false, true], [true, false]])('with a recording running = %s, the hold is taken = %s', async (recording, taken) => {
    (window as any).claude = { voice: { status: vi.fn(async () => ({ state: 'ready', engine: 'x' })), onEvent: () => () => {}, start: vi.fn(async () => {}), stop: vi.fn(async () => {}), cancel: vi.fn(async () => {}) } };
    const inputRef = { current: document.createElement('textarea') };
    const hook = renderHook(() => useComposerVoice({ setText: vi.fn(), textRef: { current: '' }, inputRef, recordingRef: { current: recording } }));
    await act(async () => {});
    const e = { key: ' ', preventDefault: vi.fn() } as any;
    let took = false;
    act(() => { took = hook.result.current.onSpaceKeyDown(e); });
    expect(took).toBe(taken);
    act(() => { hook.result.current.releaseSpaceHold(); });
  });
});
