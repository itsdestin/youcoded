// The computer's side of the basic read-aloud voice (src/main/voice/tts-service.ts): when it is ready, the one-time download,
// the separate speaking process, who gets the audio, and letting go of the process when idle. Fakes only: no sherpa, no network.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { TtsService, TTS_IDLE_UNLOAD_MS, type TtsWorkerHandle } from '../src/main/voice/tts-service';
import type { TtsEvent } from '../src/shared/tts-types';
import type { VoiceAssetProgress, VoiceFileSet } from '../src/main/voice/voice-assets';

afterEach(() => vi.useRealTimers());
const set = { id: 'v', label: 'the read-aloud voice', rootDir: '/x', innerDir: 'v', files: [] } as VoiceFileSet;
const dataSet = { ...set, id: 'speech-data', files: [{ rel: 'd', url: 'x', digest: {} as any, bytes: 100 }] } as VoiceFileSet;

function build(over: { installed?: boolean; missing?: string[]; platformOk?: boolean } = {}) {
  let installed = over.installed ?? true;
  let removed = 0;
  const pushed: Array<[number, TtsEvent]> = [];
  const workers: Array<{ sent: any[]; killed: boolean; emit: (m: any) => void; exit: (c: number | null) => void }> = [];
  let installProgress: ((p: VoiceAssetProgress) => void) | null = null;
  let finishInstall: (() => void) | null = null;
  const alive = new Set([1, 2]);
  const svc = new TtsService({
    sizeMb: 64,
    fileSet: set,
    pack: (lang) => ({ sets: [dataSet, { ...set, id: lang }], sizeMb: 27 }),
    assets: {
      fileSetInstalled: (x) => installed && !(over.missing ?? []).includes(x.id),
      removeFileSet: async () => { installed = false; removed++; },
      installFileSet: (x, on) => new Promise<void>((res, rej) => { installProgress = on; finishInstall = () => { installed = true; over.missing = over.missing?.filter((m) => m !== x.id); on({ phase: 'ready' }); res(); }; (svc as any).__fail = rej; }),
    },
    spawnWorker: (): TtsWorkerHandle => {
      const w = { sent: [] as any[], killed: false, onMsg: (_m: any) => {}, onExit: (_c: number | null) => {} };
      const rec = { sent: w.sent, get killed() { return w.killed; }, emit: (m: any) => w.onMsg(m), exit: (c: number | null) => w.onExit(c) };
      workers.push(rec as any);
      return { send: (m) => w.sent.push(m), kill: () => { w.killed = true; }, onMessage: (cb) => { w.onMsg = cb; }, onExit: (cb) => { w.onExit = cb; } };
    },
    deliver: (id, e) => { if (alive.has(id)) pushed.push([id, e]); },
    isWindowAlive: (id) => alive.has(id),
    unsupportedReason: () => (over.platformOk === false ? 'Not available on this computer (win32 arm64).' : null),
  });
  const reads = { n: 0 }; const origCheck = (svc as any).d.assets.fileSetInstalled; (svc as any).d.assets.fileSetInstalled = (x: any) => { reads.n++; return origCheck(x); };
  return { reads, svc, pushed, workers, alive, removedCount: () => removed, progress: () => installProgress!, finish: () => finishInstall!() };
}
const speak = (over: Record<string, unknown> = {}) => ({ readId: 'r1', sentences: ['One.', 'Two.'], from: 0, ...over });

describe('TtsService as the YouCoded basic voice', () => {
  it('passes the chosen speaker as a number (0-7), and reads in Bella (1) for anything not offered, including the old eSpeak names and a saved Kokoro speaker number', async () => {
    const t = build();
    await t.svc.speak(1, speak({ basicVoice: '6', builtinVoice: 9 }) /* an old Kokoro speaker is ignored */);
    expect(t.workers[0].sent[0]).toMatchObject({ sid: 6 });
    expect(t.workers[0].sent[0]).not.toHaveProperty('voice');
    for (const [i, odd] of ['gmw/en', 'en-us', '../x', '8', ''].entries()) {
      await t.svc.speak(1, speak({ readId: `o${i}`, basicVoice: odd }));
      expect(t.workers[0].sent[i + 1]).toMatchObject({ sid: 1 });
    }
    await t.svc.speak(1, speak({ readId: 'none' }));
    expect(t.workers[0].sent[6]).toMatchObject({ sid: 1 });
  });
  it('tells the first-time card its own (small) download size', () => {
    expect(build({ installed: false }).svc.voiceState()).toEqual({ state: 'needs-download', sizeMb: 64 });
  });
  it('names itself, not "the built-in voice", when it goes quiet', async () => {
    vi.useFakeTimers();
    const t = build();
    await t.svc.speak(1, speak());
    await vi.advanceTimersByTimeAsync(61_000);
    const err = t.pushed.find(([, e]) => e.type === 'error')![1] as { message: string };
    expect(err.message).toMatch(/basic voice/i);
    expect(err.message).not.toMatch(/built-in/i);
  });
});

describe('TtsService download cancel', () => {
  it('stops the download and offers it again', async () => {
    const t = build({ installed: false });
    let signal: AbortSignal | undefined;
    (t.svc as any).d.assets.installFileSet = (_x: any, _on: any, s: AbortSignal) => new Promise<void>((_res, rej) => { signal = s; s.addEventListener('abort', () => rej(s.reason)); });
    const running = t.svc.download(1);
    t.svc.cancelDownload('en');
    expect(await running).toEqual({ ok: true });
    expect(signal!.aborted).toBe(true);
    expect(t.svc.voiceState()).toEqual({ state: 'needs-download', sizeMb: 64 });
  });
});

describe('TtsService in other languages', () => {
  it('sends the language and that voice\'s own speaker number', async () => {
    const t = build();
    await t.svc.speak(1, speak({ basicVoice: 'es/pablo' }));
    expect(t.workers[0].sent[0]).toMatchObject({ lang: 'es', sid: 2 });
  });
  it('asks for that language only, with its own size, and leaves English ready', async () => {
    const t = build({ missing: ['fr'] });
    expect(await t.svc.speak(1, speak({ basicVoice: 'fr/juliette' }))).toEqual({ ok: false, needs: 'download', sizeMb: 27 });
    expect(t.svc.voiceState('fr')).toEqual({ state: 'needs-download', sizeMb: 27 });
    expect(t.svc.voiceState()).toEqual({ state: 'ready' });
    expect(t.workers).toHaveLength(0);
  });
  it('downloads what a language needs one after the other, as one bar, and says which language it is about', async () => {
    const t = build({ missing: ['speech-data', 'de'] });
    const done = t.svc.download(1, 'de');
    t.progress()({ phase: 'downloading', receivedBytes: 50, totalBytes: 100, percent: 50 });
    expect(t.svc.voiceState('de')).toEqual({ state: 'downloading', percent: 50 });
    expect(t.svc.voiceState()).toEqual({ state: 'ready' }); // English is not touched
    t.finish(); await vi.waitFor(() => expect(t.svc.voiceState('de').state).toBe('downloading')); await new Promise((r) => setTimeout(r, 0));
    t.finish();
    expect(await done).toEqual({ ok: true });
    expect(t.svc.voiceState('de')).toEqual({ state: 'ready' });
    expect(t.pushed.every(([, e]) => e.type === 'readiness' && e.lang === 'de')).toBe(true);
  });
  // About 260 MB of memory per loaded language.
  it('keeps two languages loaded; a third starts a fresh process, so memory is given back', async () => {
    const t = build();
    for (const v of ['1', 'es/sofia', '2', 'es/pablo']) await t.svc.speak(1, speak({ readId: `r-${v.replace('/', '')}`, basicVoice: v }));
    expect(t.workers).toHaveLength(1);
    await t.svc.speak(1, speak({ readId: 'r3', basicVoice: 'de/anna' }));
    expect(t.workers).toHaveLength(2);
    expect(t.workers[0].killed).toBe(true);
  });
});

describe('TtsService', () => {
  it('says needs-download (with the size) until the voice is on this computer, then ready', () => {
    const t = build({ installed: false });
    expect(t.svc.voiceState()).toMatchObject({ state: 'needs-download', sizeMb: expect.any(Number) });
    expect(build().svc.voiceState()).toEqual({ state: 'ready' });
  });

  it('is unavailable, with the specific reason, on a computer the speech engine is not published for', () => {
    expect(build({ platformOk: false }).svc.voiceState()).toEqual({ state: 'unavailable', reason: 'Not available on this computer (win32 arm64).' });
  });

  it('reading before the download answers "needs download" and starts no process', async () => {
    const t = build({ installed: false });
    expect(await t.svc.speak(1, speak())).toEqual({ ok: false, needs: 'download', sizeMb: 64 });
    expect(t.workers.length).toBe(0);
  });

  it('download pushes progress to the asking window only, and the state follows it', async () => {
    const t = build({ installed: false });
    const done = t.svc.download(1);
    await vi.waitFor(() => expect(t.progress()).toBeTruthy());
    t.progress()({ phase: 'downloading', receivedBytes: 1, totalBytes: 2, percent: 50 });
    expect(t.svc.voiceState()).toEqual({ state: 'downloading', percent: 50 });
    t.progress()({ phase: 'unpacking' });
    expect(t.svc.voiceState()).toEqual({ state: 'unpacking' });
    t.finish(); await done;
    expect(t.svc.voiceState()).toEqual({ state: 'ready' });
    expect(t.pushed.every(([id]) => id === 1)).toBe(true);
    expect(t.pushed.map(([, e]) => (e as any).state?.state)).toEqual(expect.arrayContaining(['downloading', 'unpacking', 'ready']));
  });

  it('a failed download is reported with the downloader\'s own words and the card can retry', async () => {
    const t = build({ installed: false });
    const done = t.svc.download(1);
    await vi.waitFor(() => expect(t.progress()).toBeTruthy());
    t.progress()({ phase: 'error', message: 'Could not download the voice: HTTP 503' });
    (t.svc as any).__fail(new Error('Could not download the voice: HTTP 503'));
    expect(await done).toEqual({ ok: false, error: 'Could not download the voice: HTTP 503' });
    expect(t.svc.voiceState()).toMatchObject({ state: 'needs-download' });
  });

  it('forwards speaking to ONE process and sends its sound to the window that asked, nobody else', async () => {
    const t = build();
    expect(await t.svc.speak(1, speak())).toEqual({ ok: true, via: 'builtin' });
    expect(t.workers.length).toBe(1);
    expect(t.workers[0].sent[0]).toEqual({ type: 'speak', readId: 'r1', sentences: ['One.', 'Two.'], from: 0, lang: 'en', sid: 1, speed: 1.75 });
    const samples = new Float32Array([0.5]);
    t.workers[0].emit({ type: 'chunk', readId: 'r1', seq: 0, sentence: 0, sampleRate: 22050, samples });
    t.workers[0].emit({ type: 'done', readId: 'r1' });
    expect(t.pushed.map(([id, e]) => [id, e.type])).toEqual([[1, 'chunk'], [1, 'done']]);
    expect((t.pushed[0][1] as any).samples).toBeInstanceOf(ArrayBuffer);
    await t.svc.speak(2, speak({ readId: 'r2' }));
    expect(t.workers.length).toBe(1); // the same process
  });

  it('passes the page\'s acknowledgements and Stop through, ignoring a window that is not the reader', async () => {
    const t = build();
    await t.svc.speak(1, speak());
    t.svc.ack(1, 'r1', 0); t.svc.ack(2, 'r1', 5);
    await t.svc.stop(1, 'r1');
    expect(t.workers[0].sent.slice(1)).toEqual([{ type: 'ack', readId: 'r1', seq: 0 }, { type: 'stop', readId: 'r1' }]);
  });

  it('a process that dies mid-reading becomes one error for that reading, and the next reading starts a new one', async () => {
    const t = build();
    await t.svc.speak(1, speak());
    t.workers[0].exit(1);
    expect(t.pushed.filter(([, e]) => e.type === 'error').length).toBe(1);
    await t.svc.speak(1, speak({ readId: 'r2' }));
    expect(t.workers.length).toBe(2);
  });

  it('an error from the process is passed on verbatim', async () => {
    const t = build();
    await t.svc.speak(1, speak());
    t.workers[0].emit({ type: 'error', readId: 'r1', message: 'engine said no' });
    expect(t.pushed.at(-1)![1]).toEqual({ type: 'error', readId: 'r1', message: 'engine said no' });
  });

  it('stops the reading when its window goes away', async () => {
    const t = build();
    await t.svc.speak(1, speak());
    t.alive.delete(1);
    t.workers[0].emit({ type: 'chunk', readId: 'r1', seq: 0, sentence: 0, sampleRate: 22050, samples: new Float32Array(1) });
    expect(t.workers[0].sent.at(-1)).toEqual({ type: 'stop', readId: 'r1' });
  });

  it('lets go of the speaking process after ten idle minutes, and on shutdown', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const t = build();
    await t.svc.speak(1, speak());
    t.workers[0].emit({ type: 'done', readId: 'r1' });
    await vi.advanceTimersByTimeAsync(TTS_IDLE_UNLOAD_MS + 1000);
    expect(t.workers[0].killed).toBe(true);
    await t.svc.speak(1, speak({ readId: 'r2' }));
    t.svc.shutdown();
    expect(t.workers[1].killed).toBe(true);
  });

  it('lets the speaking process go after idle when the window that was reading is gone', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const t = build();
    await t.svc.speak(1, speak());
    t.alive.delete(1);
    t.workers[0].emit({ type: 'chunk', readId: 'r1', seq: 0, sentence: 0, sampleRate: 22050, samples: new Float32Array(2) });
    await vi.advanceTimersByTimeAsync(TTS_IDLE_UNLOAD_MS + 1000);
    expect(t.workers[0].killed).toBe(true);
  });

  it('a reading from another window replaces the first and tells the first window it is done', async () => {
    const t = build();
    await t.svc.speak(1, speak());
    await t.svc.speak(2, speak({ readId: 'r2' }));
    expect(t.pushed).toContainEqual([1, { type: 'done', readId: 'r1' }]);
  });

  it('a window that asks for the status during a download gets its progress too', async () => {
    const t = build({ installed: false });
    const done = t.svc.download(1);
    t.svc.watch(2);
    t.progress()({ phase: 'downloading', receivedBytes: 1, totalBytes: 2, percent: 50 });
    expect(t.pushed.filter(([id]) => id === 2).map(([, e]) => e)).toContainEqual({ type: 'readiness', lang: 'en', state: { state: 'downloading', percent: 50 } });
    t.finish();
    await done;
  });
  it('download progress goes to every window that is waiting for it', async () => {
    const t = build({ installed: false });
    const a = t.svc.download(1);
    const b = t.svc.download(2);
    await vi.waitFor(() => expect(t.progress()).toBeTruthy());
    t.pushed.length = 0;
    t.progress()({ phase: 'downloading', receivedBytes: 1, totalBytes: 2, percent: 30 });
    expect(t.pushed.map(([id]) => id).sort()).toEqual([1, 2]);
    t.finish(); await a; await b;
  });

});

// One very long piece can hold the engine for minutes, with stop and later speaks queued
// behind it.
describe('TtsService: an engine that is stuck', () => {
  const MIN = 1000;
  it('a new reading while the engine has made nothing for a while gets a fresh process, and the replaced reading is not reported as a crash', async () => {
    vi.useFakeTimers();
    const t = build();
    await t.svc.speak(1, speak({ readId: 'r1' }));
    vi.advanceTimersByTime(9 * MIN);
    await t.svc.speak(1, speak({ readId: 'r2' }));
    expect(t.workers).toHaveLength(2);
    expect(t.workers[0].killed).toBe(true);
    expect(t.workers[1].sent[0]).toMatchObject({ type: 'speak', readId: 'r2' });
    t.workers[0].exit(null); // the killed process's exit arrives late
    expect(t.pushed.filter(([, e]) => e.type === 'error')).toEqual([]);
  });
  it('a Stop while the engine is stuck lets the process go, quietly', async () => {
    vi.useFakeTimers();
    const t = build();
    await t.svc.speak(1, speak({ readId: 'r1' }));
    vi.advanceTimersByTime(9 * MIN);
    await t.svc.stop(1, 'r1');
    expect(t.workers[0].killed).toBe(true);
    t.workers[0].exit(null);
    expect(t.pushed.filter(([, e]) => e.type === 'error')).toEqual([]);
  });
  it('does not restart a process that is just busy for a moment, or one that has finished (settled) what it was asked', async () => {
    vi.useFakeTimers();
    const t = build();
    await t.svc.speak(1, speak({ readId: 'r1' }));
    vi.advanceTimersByTime(3 * MIN);
    await t.svc.speak(1, speak({ readId: 'r2' }));
    expect(t.workers).toHaveLength(1);
    await t.svc.stop(1, 'r2');
    t.workers[0].emit({ type: 'settled', readId: 'r1' }); t.workers[0].emit({ type: 'settled', readId: 'r2' });
    vi.advanceTimersByTime(30 * MIN);
    await t.svc.speak(1, speak({ readId: 'r3' }));
    expect(t.workers).toHaveLength(1);
    expect(t.workers[0].killed).toBe(false);
  });
  it('a reading that makes no sound at all within a minute ends with a plain notice and the process is restarted for the next one', async () => {
    vi.useFakeTimers();
    const t = build();
    await t.svc.speak(1, speak({ readId: 'r1' }));
    vi.advanceTimersByTime(61 * MIN);
    expect(t.pushed.filter(([, e]) => e.type === 'error')).toEqual([[1, { type: 'error', readId: 'r1', message: 'The basic voice took too long to start. Try again.' }]]);
    expect(t.workers[0].killed).toBe(true);
    await t.svc.speak(1, speak({ readId: 'r2' }));
    expect(t.workers).toHaveLength(2);
  });
  it('the minute is counted until the first sound: a sound at 30 seconds means no notice at 70', async () => {
    vi.useFakeTimers();
    const t = build();
    await t.svc.speak(1, speak({ readId: 'r1' }));
    vi.advanceTimersByTime(30 * MIN);
    t.workers[0].emit({ type: 'chunk', readId: 'r1', seq: 0, sentence: 0, sampleRate: 22050, samples: new Float32Array([0.1]) });
    vi.advanceTimersByTime(40 * MIN);
    expect(t.pushed.filter(([, e]) => e.type === 'error')).toEqual([]);
    expect(t.workers[0].killed).toBe(false);
  });
  // The limit is about silence while the page waits, not the length of the reading.
  const chunk = (n: number) => ({ type: 'chunk', readId: 'r1', seq: n, sentence: 0, sampleRate: 22050, samples: new Float32Array([0.1]) });
  it('counts a minute from the last sign of life, so a slow reading is not cut mid-way but one that goes quiet for a minute ends', async () => {
    vi.useFakeTimers();
    const t = build();
    await t.svc.speak(1, speak({ readId: 'r1' }));
    for (let n = 0; n < 4; n++) { vi.advanceTimersByTime(50 * MIN); t.workers[0].emit(chunk(n)); t.svc.ack(1, 'r1', n); }
    expect(t.pushed.filter(([, e]) => e.type === 'error')).toEqual([]);
    vi.advanceTimersByTime(61 * MIN);
    expect(t.pushed.filter(([, e]) => e.type === 'error')).toEqual([[1, { type: 'error', readId: 'r1', message: 'The basic voice stopped responding. Try again.' }]]);
    expect(t.workers[0].killed).toBe(true);
  });
  it('does not count while the page has no room for more sound (the voice is waiting for it, not stuck)', async () => {
    vi.useFakeTimers();
    const t = build();
    await t.svc.speak(1, speak({ readId: 'r1' }));
    for (let n = 0; n < 3; n++) t.workers[0].emit(chunk(n)); // three sounds ahead, none played yet
    vi.advanceTimersByTime(300 * MIN);
    expect(t.pushed.filter(([, e]) => e.type === 'error')).toEqual([]);
    t.svc.ack(1, 'r1', 0); // the page played one: the voice owes a sound again, and the minute starts
    vi.advanceTimersByTime(61 * MIN);
    expect(t.pushed.filter(([, e]) => e.type === 'error')).toHaveLength(1);
  });
  it('Stop (and a new reading) does not kill a voice that was only waiting for the page for over 8 seconds', async () => {
    vi.useFakeTimers();
    const t = build();
    await t.svc.speak(1, speak({ readId: 'r1' }));
    for (let n = 0; n < 3; n++) t.workers[0].emit(chunk(n)); // three sounds ahead: the voice now waits for the page
    vi.advanceTimersByTime(20 * MIN);
    await t.svc.stop(1, 'r1');
    expect(t.workers[0].killed).toBe(false);
  });
  it('Stop still lets go of a process that owed a sound and made none for over 8 seconds', async () => {
    vi.useFakeTimers();
    const t = build();
    await t.svc.speak(1, speak({ readId: 'r1' }));
    t.workers[0].emit(chunk(0)); // one sound, two short of the limit: it owes more
    vi.advanceTimersByTime(9 * MIN);
    await t.svc.stop(1, 'r1');
    expect(t.workers[0].killed).toBe(true);
  });
  it('a new reading does not treat a voice that is only waiting for the page as stuck', async () => {
    vi.useFakeTimers();
    const t = build();
    await t.svc.speak(1, speak({ readId: 'r1' }));
    for (let n = 0; n < 3; n++) t.workers[0].emit(chunk(n));
    vi.advanceTimersByTime(60 * MIN);
    await t.svc.speak(1, speak({ readId: 'r2' }));
    expect(t.workers).toHaveLength(1);
  });

  // Review item 8: the settings card asks for the state on every status call, and each answer was synchronous disk reads on the main thread.
  it('answers the state from a short cache: many status calls read the disk once, and a finished download clears it', async () => {
    const t = build({ installed: false });
    for (let i = 0; i < 20; i++) t.svc.voiceState();
    expect(t.reads.n).toBe(1);
    const d = t.svc.download(1);
    await vi.waitFor(() => expect(t.progress()).toBeTruthy());
    t.finish(); await d;
    expect(t.svc.voiceState()).toMatchObject({ state: 'ready' });
  });
});

describe('TtsService talking speed', () => {
  it('sends the reading\'s speed to the process: 1.75 when none, held inside 0.5-3', async () => {
    {
      const t = build();
      await t.svc.speak(1, speak({ readId: 'a', speed: 1.5 }));
      await t.svc.speak(1, speak({ readId: 'b' }));
      await t.svc.speak(1, speak({ readId: 'c', speed: 40 }));
      await t.svc.speak(1, speak({ readId: 'd', speed: 0 }));
      await t.svc.speak(1, speak({ readId: 'e', speed: '2' as unknown as number }));
      expect(t.workers[0].sent.map((m: any) => m.speed)).toEqual([1.5, 1.75, 3, 0.5, 1.75]);
    }
  });
});
