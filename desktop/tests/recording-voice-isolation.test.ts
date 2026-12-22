// @vitest-environment jsdom
// Recordings (card 267 task 10, review 2026-12-13 item 7): the written copy of a recording goes through the same engine as voice typing; voice typing must never
// take that pass's final text into the message box.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import type { VoiceEvent } from '../src/shared/voice-types';
import { transcribeSlices } from '../src/renderer/recording/transcribe';
import { useVoiceInput } from '../src/renderer/hooks/useVoiceInput';

afterEach(() => { delete (window as any).claude; });

describe('voice typing and the written-copy pass', () => {
  it('an idle voice typing box ignores the final text of a recording being written out', async () => {
    const handlers = new Set<(e: VoiceEvent) => void>();
    const emit = (e: VoiceEvent) => handlers.forEach((h) => h(e));
    const bridge: any = {
      status: vi.fn(async () => ({ state: 'ready', engine: 'x' })),
      start: vi.fn(async () => {}), cancel: vi.fn(async () => {}), download: vi.fn(async () => {}),
      stop: vi.fn(async () => { emit({ type: 'final', text: 'tidy the budget' } as VoiceEvent); }),
      sendAudio: vi.fn(), micAccess: vi.fn(async () => 'granted'),
      onEvent: (cb: (e: VoiceEvent) => void) => { handlers.add(cb); return () => { handlers.delete(cb); }; },
    };
    (window as any).claude = { voice: bridge };
    const onFinal = vi.fn(); const onPartial = vi.fn();
    renderHook(() => useVoiceInput({ onPartial, onFinal }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    let out: any;
    await act(async () => { out = await transcribeSlices(bridge, [new Int16Array(1600).fill(900).buffer as ArrayBuffer]); });
    expect(out).toEqual({ ok: true, text: 'tidy the budget' });
    expect(onFinal).not.toHaveBeenCalled();
  });
});
