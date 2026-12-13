// @vitest-environment jsdom
// Recordings (card 267 task 10, review 2026-12-13 item 14): a recording taken out of the message box before sending is deleted; one the app did not just make is not.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useComposerRecording } from '../src/renderer/recording/useComposerRecording';

const P = '/p/Recordings/Recording 2026-12-13 14.05.09.wav';
const deleteRecording = vi.fn(async () => ({ ok: true as const }));
let emit: (c: ArrayBuffer, r: number) => void;
beforeEach(() => { vi.clearAllMocks(); (window as any).claude = { media: { recordingAvailable: true, deleteRecording, saveRecording: vi.fn(async () => ({ ok: true, path: P, name: 'Recording 2026-12-13 14.05.09.wav', durationSec: 2 })) }, voice: {} }; });
afterEach(() => { delete (window as any).claude; });

describe('discarding a recording from the message box', () => {
  it('deletes a recording this composer made', async () => {
    const addAttachment = vi.fn();
    const { result } = renderHook(() => useComposerRecording({ sessionId: 's1', provider: 'native', addAttachment, modelHearsSound: true, deps: { openMic: (async (c: any) => { emit = c; return { close() {}, finish: async () => {} }; }) as any, transcribe: vi.fn() as any, now: () => 0 } }));
    await act(async () => { await result.current.rec.start(); });
    for (let i = 0; i < 20; i++) act(() => emit(new Int16Array(1600).fill(3000).buffer as ArrayBuffer, 0.2));
    await act(async () => { await result.current.rec.stop(); });
    expect(addAttachment).toHaveBeenCalled();
    act(() => { result.current.discardRecording(P); });
    expect(deleteRecording).toHaveBeenCalledWith('s1', P);
  });
  it('leaves any other file alone, even one named like a recording', () => {
    const { result } = renderHook(() => useComposerRecording({ sessionId: 's1', provider: 'native', addAttachment: vi.fn() }));
    act(() => { result.current.discardRecording(P); });
    expect(deleteRecording).not.toHaveBeenCalled();
  });
});
