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

// Review 2026-12-19: recordings now live in ~/.youcoded/recordings, a folder the assistant's own file guards treat as protected. That is fine ONLY because the model never
// has to open the file: today every chat (native and Claude Code) is sent the written copy inside the message itself.
describe('what the assistant receives now that the file is in the app\'s own folder', () => {
  const OWN = '/home/me/.youcoded/recordings/chat-1/Recording 2026-12-13 14.05.09.wav';
  for (const provider of ['native', 'claude-code'] as const) {
    it(`a ${provider} chat is sent the words in the message, and nothing needs the file to be opened`, async () => {
      (window as any).claude.media.saveRecording = vi.fn(async () => ({ ok: true, path: OWN, name: 'Recording 2026-12-13 14.05.09.wav', durationSec: 2 }));
      const readBinary = vi.fn(); (window as any).claude.artifacts = { readBinary };
      const addAttachment = vi.fn();
      const { result } = renderHook(() => useComposerRecording({ sessionId: 's1', provider, addAttachment, deps: { openMic: (async (c: any) => { emit = c; return { close() {}, finish: async () => {} }; }) as any, transcribe: (async () => ({ ok: true, text: 'Please tidy the sheet.' })) as any, now: () => 0 } }));
      await act(async () => { await result.current.rec.start(); });
      for (let i = 0; i < 20; i++) act(() => emit(new Int16Array(1600).fill(3000).buffer as ArrayBuffer, 0.2));
      await act(async () => { await result.current.rec.stop(); });
      const sent = result.current.withWrittenCopies('Here you go', [{ path: OWN, name: 'x', isImage: false }]);
      expect(sent).toContain('[Written copy of the attached recording: Please tidy the sheet.]');
      expect(readBinary).not.toHaveBeenCalled();
    });
  }
});
