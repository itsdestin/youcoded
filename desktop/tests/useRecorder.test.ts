// @vitest-environment jsdom
// Recordings (card 267 task 10): the composer's recorder, from "Attach a recording" to a saved file ready to attach.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useRecorder, MAX_RECORDING_SECONDS } from '../src/renderer/recording/useRecorder';
import { wavSeconds } from '../src/renderer/recording/wav';

const slice = (v = 3000) => new Int16Array(1600).fill(v).buffer as ArrayBuffer;
let emit: (chunk: ArrayBuffer, rms: number) => void; let lost: () => void; let closed: number; let finished: number;
const openMic = vi.fn(async (onChunk: any, onLost: any) => { emit = onChunk; lost = onLost; return { close: () => { closed++; }, finish: async () => { finished++; } }; });
const saveRecording = vi.fn(async (_s: string, b64: string) => ({ ok: true as const, path: '/p/Recordings/Recording 2026-12-13 14.05.09.wav', name: 'Recording 2026-12-13 14.05.09.wav', durationSec: wavSeconds(Uint8Array.from(Buffer.from(b64, 'base64'))) }));
const transcribe = vi.fn(async () => ({ ok: true as const, text: 'tidy the budget' }));
const onAttach = vi.fn(); const onProblem = vi.fn();
beforeEach(() => { closed = 0; finished = 0; vi.clearAllMocks(); (window as any).claude = { media: { saveRecording, recordingAvailable: true }, voice: {} }; });
afterEach(() => { delete (window as any).claude; });
const deps = () => ({ openMic: openMic as any, transcribe: transcribe as any, now: () => 0 });
const speak = (n: number) => { for (let i = 0; i < n; i++) act(() => emit(slice(), 0.2)); };

describe('useRecorder', () => {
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
    expect(onAttach).toHaveBeenCalledWith({ path: '/p/Recordings/Recording 2026-12-13 14.05.09.wav', name: 'Recording 2026-12-13 14.05.09.wav', durationSec: 2, writtenCopy: 'tidy the budget' });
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
    expect(onAttach).toHaveBeenCalledWith(expect.not.objectContaining({ writtenCopy: expect.anything() }));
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
  it('is not available on a paired phone or a remote browser', () => {
    (window as any).claude = { media: { recordingAvailable: false } };
    expect(renderHook(() => useRecorder({ sessionId: 's1', delivery: 'recording', onAttach, onProblem, deps: deps() })).result.current.available).toBe(false);
  });
  it('a save the computer refuses is reported and nothing is attached', async () => {
    saveRecording.mockResolvedValueOnce({ ok: false, error: 'This chat is not open on this computer.' } as any);
    const { result } = renderHook(() => useRecorder({ sessionId: 's1', delivery: 'recording', onAttach, onProblem, deps: deps() }));
    await act(async () => { await result.current.start(); }); speak(20);
    await act(async () => { await result.current.stop(); });
    expect(onAttach).not.toHaveBeenCalled(); expect(onProblem).toHaveBeenCalledWith('save', 'This chat is not open on this computer.');
  });
});
