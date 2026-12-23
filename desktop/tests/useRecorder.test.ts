// @vitest-environment jsdom
// Recordings (card 267 task 10): the composer's recorder, from "Attach a recording" to a saved file ready to attach.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useRecorder, MAX_RECORDING_SECONDS } from '../src/renderer/recording/useRecorder';
import { wavSeconds } from '../src/renderer/recording/wav';
import { soundPlaying } from '../src/renderer/components/media/sound-playing';
import { readAloud } from '../src/renderer/components/read-aloud/instance';

const slice = (v = 3000) => new Int16Array(1600).fill(v).buffer as ArrayBuffer;
let emit: (chunk: ArrayBuffer, rms: number) => void; let closed: number; let finished: number;
const openMic = vi.fn(async (onChunk: any) => { emit = onChunk; return { close: () => { closed++; }, finish: async () => { finished++; } }; });
const saveRecording = vi.fn(async (_s: string, wav: Uint8Array) => ({ ok: true as const, path: '/p/Recordings/Recording 2026-12-13 14.05.09.wav', name: 'Recording 2026-12-13 14.05.09.wav', durationSec: wavSeconds(wav) }));
const transcribe = vi.fn(async () => ({ ok: true as const, text: 'tidy the budget' }));
const onAttach = vi.fn(); const onProblem = vi.fn();
const deleteRecording = vi.fn(async () => ({ ok: true as const }));
beforeEach(() => { closed = 0; finished = 0; vi.clearAllMocks(); (window as any).claude = { media: { saveRecording, deleteRecording, recordingAvailable: true }, voice: {} }; });
afterEach(() => { delete (window as any).claude; });
const deps = () => ({ openMic: openMic as any, transcribe: transcribe as any, now: () => 0 });
const speak = (n: number) => { for (let i = 0; i < n; i++) act(() => emit(slice(), 0.2)); };

describe('useRecorder', () => {
  it('a recording that cannot be saved is kept, returned or thrown, and Try again saves and attaches it', async () => {
    saveRecording.mockResolvedValueOnce({ ok: false, error: 'The recording could not be saved: ENOSPC.' } as any);
    saveRecording.mockRejectedValueOnce(new Error('connection lost')).mockRejectedValueOnce(new Error('connection lost'));
    const { result, rerender } = renderHook(({ id }) => useRecorder({ sessionId: id, delivery: 'written-copy', onAttach, onProblem, deps: deps() }), { initialProps: { id: 's1' } });
    await act(async () => { await result.current.start(); }); speak(20);
    await act(async () => { await result.current.stop(); });
    expect(result.current.phase).toBe('idle');
    expect(result.current.unsaved?.error).toContain('ENOSPC');
    // It belongs to its chat: another chat neither shows it nor can lose it.
    rerender({ id: 's2' });
    expect(result.current.unsaved).toBeNull();
    rerender({ id: 's1' });
    await act(async () => { await result.current.retry(); });
    expect(result.current.unsaved?.error).toContain('connection lost');
    await act(async () => { await result.current.retry(); });
    expect(result.current.unsaved).toBeNull();
    expect(saveRecording).toHaveBeenCalledTimes(4); // a dropped call is tried once more by itself
    expect(wavSeconds(saveRecording.mock.calls[3][1])).toBe(2);
    expect(onAttach).toHaveBeenCalledWith(expect.objectContaining({ durationSec: 2, writtenCopy: 'tidy the budget' }), 's1');
  });
  it('Try again finishes into its own chat even when the chat is left part way', async () => {
    saveRecording.mockResolvedValueOnce({ ok: false, error: 'no' } as any);
    const { result, rerender } = renderHook(({ id }) => useRecorder({ sessionId: id, delivery: 'recording', onAttach, onProblem, deps: deps() }), { initialProps: { id: 's1' } });
    await act(async () => { await result.current.start(); }); speak(20);
    await act(async () => { await result.current.stop(); });
    let saved!: (v: any) => void;
    saveRecording.mockImplementationOnce(() => new Promise((r) => { saved = r; }));
    let trying!: Promise<unknown>;
    await act(async () => { trying = result.current.retry()!; });
    rerender({ id: 's2' });
    await act(async () => { saved({ ok: true, path: '/p/r.wav', name: 'r.wav', durationSec: 2 }); await trying; });
    expect(onAttach).toHaveBeenCalledWith(expect.objectContaining({ path: '/p/r.wav' }), 's1');
    expect(deleteRecording).not.toHaveBeenCalled();
  });
  it('Discard drops a recording that could not be saved', async () => {
    saveRecording.mockResolvedValueOnce({ ok: false, error: 'no' } as any);
    const { result } = renderHook(() => useRecorder({ sessionId: 's1', delivery: 'recording', onAttach, onProblem, deps: deps() }));
    await act(async () => { await result.current.start(); }); speak(20);
    await act(async () => { await result.current.stop(); });
    await act(async () => { result.current.discard(); });
    expect(result.current.unsaved).toBeNull();
    expect(onAttach).not.toHaveBeenCalled();
  });
  it('opening the microphone stops a playing sound and pauses Read aloud', async () => {
    const stop = vi.fn(); soundPlaying.current = { stop };
    readAloud().showFrozen('k', 's1');
    const { result } = renderHook(() => useRecorder({ sessionId: 's1', delivery: 'recording', onAttach, onProblem, deps: deps() }));
    await act(async () => { await result.current.start(); });
    expect(stop).toHaveBeenCalled();
    expect(readAloud().get().playing).toBe(false);
    soundPlaying.current = null; await readAloud().stop();
  });
  it('records slices, then on Stop saves one WAV and hands back the file with its written copy', async () => {
    const { result } = renderHook(() => useRecorder({ sessionId: 's1', delivery: 'written-copy', onAttach, onProblem, deps: deps() }));
    expect(result.current.available).toBe(true);
    await act(async () => { await result.current.start(); });
    expect(result.current.phase).toBe('recording');
    speak(20);
    expect(result.current.level).toBeGreaterThan(0);
    await act(async () => { await result.current.stop(); });
    expect(finished).toBe(1); expect(closed).toBe(0);
    expect(saveRecording).toHaveBeenCalledTimes(1);
    expect(onAttach).toHaveBeenCalledWith({ path: '/p/Recordings/Recording 2026-12-13 14.05.09.wav', name: 'Recording 2026-12-13 14.05.09.wav', durationSec: 2, writtenCopy: 'tidy the budget' }, 's1');
    expect(result.current.phase).toBe('idle');
  });
  it('a model that hears sound gets the recording only: nothing is written out', async () => {
    const { result } = renderHook(() => useRecorder({ sessionId: 's1', delivery: 'recording', onAttach, onProblem, deps: deps() }));
    await act(async () => { await result.current.start(); }); speak(20);
    await act(async () => { await result.current.stop(); });
    expect(transcribe).not.toHaveBeenCalled();
    expect(onAttach.mock.calls[0][0]).not.toHaveProperty('writtenCopy');
  });
  it('still attaches the recording when it cannot be written out, and says why', async () => {
    transcribe.mockResolvedValueOnce({ ok: false, reason: 'not-ready' } as any);
    const { result } = renderHook(() => useRecorder({ sessionId: 's1', delivery: 'written-copy', onAttach, onProblem, deps: deps() }));
    await act(async () => { await result.current.start(); }); speak(20);
    await act(async () => { await result.current.stop(); });
    expect(onAttach).toHaveBeenCalledWith(expect.not.objectContaining({ writtenCopy: expect.anything() }), 's1');
    expect(onProblem).toHaveBeenCalledWith('no-written-copy', 'not-ready');
  });
  it('a recording of nothing, or under half a second, is not saved', async () => {
    const { result } = renderHook(() => useRecorder({ sessionId: 's1', delivery: 'written-copy', onAttach, onProblem, deps: deps() }));
    await act(async () => { await result.current.start(); }); speak(3);
    await act(async () => { await result.current.stop(); });
    expect(saveRecording).not.toHaveBeenCalled(); expect(onAttach).not.toHaveBeenCalled();
    expect(onProblem).toHaveBeenCalledWith('too-short');
  });
  it('Cancel closes the microphone and saves nothing', async () => {
    const { result } = renderHook(() => useRecorder({ sessionId: 's1', delivery: 'written-copy', onAttach, onProblem, deps: deps() }));
    await act(async () => { await result.current.start(); }); speak(20);
    await act(async () => { result.current.cancel(); });
    expect(closed).toBe(1); expect(saveRecording).not.toHaveBeenCalled(); expect(result.current.phase).toBe('idle');
  });
  it('stops by itself at the ten-minute limit and keeps what it has', async () => {
    const { result } = renderHook(() => useRecorder({ sessionId: 's1', delivery: 'recording', onAttach, onProblem, deps: deps() }));
    await act(async () => { await result.current.start(); });
    for (let i = 0; i < MAX_RECORDING_SECONDS * 10; i++) emit(slice(), 0.2);
    await act(async () => { await Promise.resolve(); });
    await vi.waitFor(() => expect(onAttach).toHaveBeenCalled());
    expect(onProblem).toHaveBeenCalledWith('limit');
  });
  it('a microphone that will not open is reported with the computer\'s own sentence and leaves nothing recording', async () => {
    const err = Object.assign(new Error('x'), { name: 'NotFoundError' });
    const { result } = renderHook(() => useRecorder({ sessionId: 's1', delivery: 'recording', onAttach, onProblem, deps: { ...deps(), openMic: (async () => { throw err; }) as any } }));
    await act(async () => { await result.current.start(); });
    expect(onProblem).toHaveBeenCalledWith('mic', 'No microphone was found on this computer.');
    expect(result.current.phase).toBe('idle');
  });
  it('a save that fails once is tried again with the same sound', async () => {
    saveRecording.mockRejectedValueOnce(new Error('connection lost'));
    const { result } = renderHook(() => useRecorder({ sessionId: 's1', delivery: 'recording', onAttach, onProblem, deps: deps() }));
    await act(async () => { await result.current.start(); }); speak(20);
    await act(async () => { await result.current.stop(); });
    expect(saveRecording).toHaveBeenCalledTimes(2);
    expect(onAttach).toHaveBeenCalledTimes(1);
    expect(onProblem).not.toHaveBeenCalled();
  });
  it('a save that keeps failing is kept for Try again, not silently lost', async () => {
    saveRecording.mockRejectedValueOnce(new Error('gone')).mockRejectedValueOnce(new Error('gone'));
    const { result } = renderHook(() => useRecorder({ sessionId: 's1', delivery: 'recording', onAttach, onProblem, deps: deps() }));
    await act(async () => { await result.current.start(); }); speak(20);
    await act(async () => { await result.current.stop(); });
    expect(result.current.unsaved?.error).toBe('gone');
    expect(onAttach).not.toHaveBeenCalled();
    expect(result.current.phase).toBe('idle');
  });
  it('is not available on a paired phone or a remote browser', () => {
    (window as any).claude = { media: { recordingAvailable: false } };
    expect(renderHook(() => useRecorder({ sessionId: 's1', delivery: 'recording', onAttach, onProblem, deps: deps() })).result.current.available).toBe(false);
  });
  it('a save the computer refuses is reported and nothing is attached', async () => {
    saveRecording.mockResolvedValueOnce({ ok: false, error: 'This chat is not open on this computer.' } as any);
    const { result } = renderHook(() => useRecorder({ sessionId: 's1', delivery: 'recording', onAttach, onProblem, deps: deps() }));
    await act(async () => { await result.current.start(); }); speak(20);
    await act(async () => { await result.current.stop(); });
    expect(onAttach).not.toHaveBeenCalled(); expect(result.current.unsaved?.error).toBe('This chat is not open on this computer.');
  });

  // Voice typing and a recording must never hold the microphone together.
  it('does not start while voice typing is listening', async () => {
    const { result } = renderHook(() => useRecorder({ sessionId: 's1', delivery: 'recording', onAttach, onProblem, deps: deps(), blocked: true }));
    await act(async () => { await result.current.start(); });
    expect(openMic).not.toHaveBeenCalled(); expect(result.current.phase).toBe('idle');
  });
  // MUST 2: Cancel (or leaving the chat) while the microphone is still opening must not leave it open.
  it('a cancel while the microphone is still opening closes it when it opens', async () => {
    let release!: (h: any) => void;
    const slow = vi.fn(() => new Promise((r) => { release = r; }));
    const { result } = renderHook(() => useRecorder({ sessionId: 's1', delivery: 'recording', onAttach, onProblem, deps: { ...deps(), openMic: slow as any } }));
    let started!: Promise<void>;
    act(() => { started = result.current.start(); });
    act(() => { result.current.cancel(); });
    await act(async () => { release({ close: () => { closed++; }, finish: async () => { finished++; } }); await started; });
    expect(closed).toBe(1); expect(result.current.phase).toBe('idle'); expect(saveRecording).not.toHaveBeenCalled();
  });
  it('leaving the page while the microphone is still opening closes it when it opens', async () => {
    let release!: (h: any) => void;
    const slow = vi.fn(() => new Promise((r) => { release = r; }));
    const { result, unmount } = renderHook(() => useRecorder({ sessionId: 's1', delivery: 'recording', onAttach, onProblem, deps: { ...deps(), openMic: slow as any } }));
    let started!: Promise<void>;
    act(() => { started = result.current.start(); });
    unmount();
    await act(async () => { release({ close: () => { closed++; }, finish: async () => { finished++; } }); await started; });
    expect(closed).toBe(1);
  });
  // Item 5: the recording belongs to the chat it was started in.
  it('switching to another chat while recording stops it and keeps it for the chat it was made in', async () => {
    const { result, rerender } = renderHook(({ id, delivery }) => useRecorder({ sessionId: id, delivery: delivery as any, onAttach, onProblem, deps: deps() }), { initialProps: { id: 's1', delivery: 'written-copy' } });
    await act(async () => { await result.current.start(); }); speak(20);
    // The other chat's model may hear sound: the recording keeps its own chat's way of being sent.
    await act(async () => { rerender({ id: 's2', delivery: 'recording' }); });
    await vi.waitFor(() => expect(onAttach).toHaveBeenCalledWith(expect.objectContaining({ durationSec: 2, writtenCopy: 'tidy the budget' }), 's1'));
    expect(finished).toBe(1); expect(saveRecording.mock.calls[0][0]).toBe('s1'); expect(result.current.phase).toBe('idle');
  });
  it('a recording that finishes saving after the chat was switched is kept, for its own chat', async () => {
    let finishSave!: () => void;
    saveRecording.mockImplementationOnce(() => new Promise((r) => { finishSave = () => r({ ok: true, path: '/p/Recordings/Recording 2026-12-13 14.05.09.wav', name: 'Recording 2026-12-13 14.05.09.wav', durationSec: 2 } as any); }) as any);
    const { result, rerender } = renderHook(({ id }) => useRecorder({ sessionId: id, delivery: 'recording', onAttach, onProblem, deps: deps() }), { initialProps: { id: 's1' } });
    await act(async () => { await result.current.start(); }); speak(20);
    let stopped!: Promise<void>;
    act(() => { stopped = result.current.stop(); });
    await vi.waitFor(() => expect(saveRecording).toHaveBeenCalled());
    rerender({ id: 's2' });
    await act(async () => { finishSave(); await stopped; });
    expect(onAttach).toHaveBeenCalledWith(expect.objectContaining({ durationSec: 2 }), 's1');
    expect(deleteRecording).not.toHaveBeenCalled();
  });
  it('the composer going away while recording keeps the recording and closes the microphone', async () => {
    const { result, unmount } = renderHook(() => useRecorder({ sessionId: 's1', delivery: 'recording', onAttach, onProblem, deps: deps() }));
    await act(async () => { await result.current.start(); }); speak(20);
    await act(async () => { unmount(); });
    await vi.waitFor(() => expect(onAttach).toHaveBeenCalledWith(expect.objectContaining({ durationSec: 2 }), 's1'));
    expect(finished).toBe(1);
  });
  it('saves into the chat the recording was started in', async () => {
    const { result, rerender } = renderHook(({ id }) => useRecorder({ sessionId: id, delivery: 'recording', onAttach, onProblem, deps: deps() }), { initialProps: { id: 's1' } });
    await act(async () => { await result.current.start(); }); speak(20);
    await act(async () => { await result.current.stop(); });
    expect(saveRecording.mock.calls[0][0]).toBe('s1'); rerender({ id: 's1' });
  });
  it('a second recording that cannot be saved does not replace the first one waiting', async () => {
    saveRecording.mockResolvedValueOnce({ ok: false, error: 'full 1' } as any).mockResolvedValueOnce({ ok: false, error: 'full 2' } as any);
    const { result } = renderHook(() => useRecorder({ sessionId: 's1', delivery: 'recording', onAttach, onProblem, deps: deps() }));
    await act(async () => { await result.current.start(); }); speak(20);
    await act(async () => { await result.current.stop(); });
    await act(async () => { await result.current.start(); }); speak(10);
    await act(async () => { await result.current.stop(); });
    expect(result.current.unsaved?.error).toBe('full 1');
    await act(async () => { await result.current.retry(); });
    expect(result.current.unsaved?.error).toBe('full 2');
    await act(async () => { await result.current.retry(); });
    expect(result.current.unsaved).toBeNull();
    expect(onAttach.mock.calls.map((c) => c[0].durationSec)).toEqual([2, 1]);
  });
});
