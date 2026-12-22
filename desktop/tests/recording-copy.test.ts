// @vitest-environment jsdom
// Recordings (card 267 task 10): how a recording reaches the model, how a sent one is recognised, and how its written copy is kept out of the bubble.
import { describe, it, expect, vi } from 'vitest';
import { isRecordingPath, writtenCopyBlock, stripWrittenCopies, deliveryFor, splitRecordingRuns } from '../src/renderer/recording/copy';
import { transcribeSlices, type TranscribeBridge } from '../src/renderer/recording/transcribe';
import type { VoiceEvent } from '../src/shared/voice-types';

describe('isRecordingPath', () => {
  it('knows the files the recorder makes, on any system, and nothing else', () => {
    expect(isRecordingPath('/home/me/proj/Recordings/Recording 2026-12-13 14.05.09.wav')).toBe(true);
    expect(isRecordingPath('C:\\Users\\me\\proj\\Recordings\\Recording 2026-12-13 14.05.09 (2).wav')).toBe(true);
    expect(isRecordingPath('/home/me/Music/YouCoded/Recording 2026-12-13 14.05.09.wav')).toBe(true);
    // the app's own per-chat folder (2026-12-19)
    expect(isRecordingPath('/home/me/.youcoded/recordings/abc-123/Recording 2026-12-13 14.05.09.wav')).toBe(true);
    expect(isRecordingPath('C:\\Users\\me\\.youcoded\\recordings\\abc-123\\Recording 2026-12-13 14.05.09.wav')).toBe(true);
    expect(isRecordingPath('/home/me/.youcoded/other/abc-123/Recording 2026-12-13 14.05.09.wav')).toBe(false);
    expect(isRecordingPath('/home/me/proj/Recordings/notes.wav')).toBe(false);
    expect(isRecordingPath('/home/me/proj/Recording 2026-12-13 14.05.09.wav')).toBe(false);
    expect(isRecordingPath('/home/me/proj/Recordings/Recording 2026-12-13 14.05.09.mp3')).toBe(false);
  });
});

describe('splitRecordingRuns', () => {
  it('finds the recorder\'s own file names in a message, spaces and all, and leaves every other word alone', () => {
    const p = '/home/me/My Project/Recordings/Recording 2026-12-13 14.05.09.wav';
    expect(splitRecordingRuns(`${p} Please tidy it`)).toEqual([{ type: 'recording', path: p }, { type: 'text', value: ' Please tidy it' }]);
    expect(splitRecordingRuns(`before\n${p}`)).toEqual([{ type: 'text', value: 'before\n' }, { type: 'recording', path: p }]);
    expect(splitRecordingRuns('look at /home/me/notes.wav please')).toEqual([{ type: 'text', value: 'look at /home/me/notes.wav please' }]);
    const own = '/home/me/.youcoded/recordings/abc-123/Recording 2026-12-13 14.05.09.wav';
    expect(splitRecordingRuns(`${own} Please tidy it`)).toEqual([{ type: 'recording', path: own }, { type: 'text', value: ' Please tidy it' }]);
    expect(splitRecordingRuns('')).toEqual([{ type: 'text', value: '' }]);
  });
});

describe('the written copy', () => {
  it('is one bracketed line the model reads, and the bubble drops it again', () => {
    const block = writtenCopyBlock('Please tidy the [budget] sheet.\nThanks');
    expect(block).toBe('[Written copy of the attached recording: Please tidy the (budget) sheet. Thanks]');
    expect(stripWrittenCopies(`See this\n\n${block}`)).toBe('See this');
    expect(stripWrittenCopies(block)).toBe('');
    expect(stripWrittenCopies(`a\n\n${block}\n\n${writtenCopyBlock('two')}`)).toBe('a');
    expect(stripWrittenCopies('an ordinary [bracket] message')).toBe('an ordinary [bracket] message');
  });
});

describe('deliveryFor (design 10: audio-capable models get the recording, the rest get the written copy)', () => {
  it('a Claude Code chat always gets the written copy', () => { expect(deliveryFor({ provider: 'claude-code', modelHearsSound: true })).toBe('written-copy'); });
  it('a native chat gets the recording only when its model is known to hear sound', () => {
    expect(deliveryFor({ provider: 'native', modelHearsSound: true })).toBe('recording');
    expect(deliveryFor({ provider: 'native', modelHearsSound: false })).toBe('written-copy');
    expect(deliveryFor({ provider: 'native', modelHearsSound: undefined })).toBe('written-copy');
  });
});

function fakeBridge(opts: { ready?: boolean; text?: string; startFails?: boolean; never?: boolean; errorMsg?: string } = {}) {
  const handlers = new Set<(e: VoiceEvent) => void>();
  const sent: number[] = [];
  const b: TranscribeBridge = {
    status: vi.fn(async () => (opts.ready === false ? { state: 'needs-download', engine: 'x', sizeMb: 1 } : { state: 'ready', engine: 'x' })) as any,
    start: vi.fn(async () => { if (opts.startFails) throw new Error('already listening in this window'); }),
    stop: vi.fn(async () => { if (opts.never) return; setTimeout(() => handlers.forEach((h) => h(opts.errorMsg ? { type: 'error', message: opts.errorMsg } : { type: 'final', text: opts.text ?? 'hello there' })), 0); }),
    cancel: vi.fn(async () => {}),
    sendAudio: (chunk, rms) => { sent.push(chunk.byteLength); void rms; },
    onEvent: (cb) => { handlers.add(cb); return () => { handlers.delete(cb); }; },
  };
  return { b, sent, handlers };
}
const slices = (n: number) => Array.from({ length: n }, () => new Int16Array(1600).fill(3000).buffer as ArrayBuffer);

describe('transcribeSlices (the built-in speech to text writes the recording out)', () => {
  it('feeds every slice to the speech engine and returns its words', async () => {
    const f = fakeBridge();
    expect(await transcribeSlices(f.b, slices(5))).toEqual({ ok: true, text: 'hello there' });
    expect(f.sent).toHaveLength(5);
    expect(f.handlers.size).toBe(0); // unsubscribed
  });
  it('says not-ready (and touches nothing) when the speech model is not on this computer yet', async () => {
    const f = fakeBridge({ ready: false });
    expect(await transcribeSlices(f.b, slices(2))).toEqual({ ok: false, reason: 'not-ready' });
    expect(f.b.start).not.toHaveBeenCalled();
  });
  it('says busy when voice typing already holds the engine, and failed with the engine\'s own words on an error', async () => {
    expect(await transcribeSlices(fakeBridge({ startFails: true }).b, slices(2))).toMatchObject({ ok: false, reason: 'busy' });
    expect(await transcribeSlices(fakeBridge({ errorMsg: 'the engine broke' }).b, slices(2))).toEqual({ ok: false, reason: 'failed', detail: 'the engine broke' });
  });
  it('gives up and cancels when no answer ever comes', async () => {
    vi.useFakeTimers();
    const f = fakeBridge({ never: true });
    const p = transcribeSlices(f.b, slices(2), { timeoutMs: 1000 });
    await vi.advanceTimersByTimeAsync(1500);
    expect(await p).toEqual({ ok: false, reason: 'timeout' });
    expect(f.b.cancel).toHaveBeenCalled();
    vi.useRealTimers();
  });
});
