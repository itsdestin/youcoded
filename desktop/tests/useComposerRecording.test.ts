// @vitest-environment jsdom
// A recording removed from the message box before sending is deleted; one the app did not
// just make is not.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useComposerRecording } from '../src/renderer/recording/useComposerRecording';
import { queueBrowserStorage } from './helpers/queue-browser-storage';

const P = '/p/Recordings/Recording 2026-12-13 14.05.09.wav';
const deleteRecording = vi.fn(async () => ({ ok: true as const }));
let emit: (c: ArrayBuffer, r: number) => void;
beforeEach(() => { vi.clearAllMocks(); Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true }); (window as any).claude = { media: { recordingAvailable: true, deleteRecording, saveRecording: vi.fn(async () => ({ ok: true, path: P, name: 'Recording 2026-12-13 14.05.09.wav', durationSec: 2 })) }, voice: {} }; });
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

// The recordings folder is protected from the assistant's file tools. That is fine only
// because the model never opens the file: it gets the written copy in the message.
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

describe('a recording still unsent after a restart', () => {
  const files = [{ path: P, name: 'x', isImage: false }];
  const block = '[Written copy of the attached recording: Book the hall.]';
  const hook = () => renderHook(() => useComposerRecording({ sessionId: 's1', provider: 'native', addAttachment: vi.fn(), deps: { openMic: (async (c: any) => { emit = c; return { close() {}, finish: async () => {} }; }) as any, transcribe: (async () => ({ ok: true, text: 'Book the hall.' })) as any, now: () => 0 } }));
  async function record() {
    const first = hook();
    await act(async () => { await first.result.current.rec.start(); });
    for (let i = 0; i < 20; i++) act(() => emit(new Int16Array(1600).fill(3000).buffer as ArrayBuffer, 0.2));
    await act(async () => { await first.result.current.rec.stop(); });
    first.unmount();
    return first;
  }

  it('is still sent with its written words, once', async () => {
    await record();
    const { result } = hook();
    const sent = result.current.withWrittenCopies('note', files);
    expect(sent).toBe(`note\n\n${block}`);
    // A send that came back to the box already holding the line does not gain a second one.
    expect(result.current.withWrittenCopies(sent, files)).toBe(sent);
  });

  it('forgets the words when the recording is taken out of the box', async () => {
    await record();
    const { result } = hook();
    act(() => { result.current.discardRecording(P); });
    expect(result.current.withWrittenCopies('note', files)).toBe('note');
  });
});
