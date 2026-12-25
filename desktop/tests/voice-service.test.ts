// voice-service.ts: EXACTLY ONE ENDING PER START, `final` or `error` (cancel says nothing).
// All seven endings are walked, including an engine that neither crashes nor answers, plus
// the second-window refusal. The worker is a fake, so it can be wedged.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { VoiceAssets } from '../src/main/voice/voice-assets';
import { startVoice, getVoiceService, shutdownVoiceHandlers } from '../src/main/voice/voice-handlers';

const electronHost = vi.hoisted(() => ({
  app: { getAppPath: vi.fn(() => ''), isPackaged: false },
  child: { postMessage: vi.fn(), kill: vi.fn(), on: vi.fn(), stderr: { on: vi.fn() } },
  fork: vi.fn(),
}));
vi.mock('electron', () => ({
  app: electronHost.app,
  utilityProcess: { fork: electronHost.fork },
  webContents: { fromId: () => ({ isDestroyed: () => false, once() {}, removeListener() {}, send() {} }) },
}));
import type { VoiceEvent } from '../src/shared/voice-types';
import {
  VoiceService,
  passDeadlineMs,
  type VoiceServiceToWorker,
  type VoiceWorkerHandle,
  type VoiceWorkerToService,
  type VoiceAssetsApi,
  SPEECH_RMS_FLOOR,
  SILENCE_STOP_MS,
} from '../src/main/voice/voice-service';

/** A worker we can make behave badly on command. */
class FakeWorker implements VoiceWorkerHandle {
  sent: VoiceServiceToWorker[] = [];
  killed = 0;
  autoExit = true;
  private msgCb: ((m: VoiceWorkerToService) => void) | null = null;
  private exitCb: ((code: number | null) => void) | null = null;
  private errCb: ((line: string) => void) | null = null;

  send(msg: VoiceServiceToWorker): void { this.sent.push(msg); }
  kill(): void { this.killed += 1; if (this.autoExit) this.die(0); }
  onMessage(cb: (m: VoiceWorkerToService) => void): void { this.msgCb = cb; }
  onExit(cb: (code: number | null) => void): void { this.exitCb = cb; }
  onStderr(cb: (line: string) => void): void { this.errCb = cb; }

  // ── the levers a test pulls ──
  say(m: VoiceWorkerToService): void { this.msgCb?.(m); }
  die(code: number | null): void { this.exitCb?.(code); }
  printed(line: string): void { this.errCb?.(line); }
  types(): string[] { return this.sent.map((m) => m.type); }
}

const INSTALLED = {
  voiceRoot: '/fake/voice',
  addonPath: '/fake/voice/runtime/package/sherpa-onnx.node',
  wrapperEntryPath: '/fake/voice/runtime/package/sherpa-onnx.js',
  modelDir: '/fake/voice/model/parakeet',
};

function makeAssets(installed: boolean): VoiceAssetsApi {
  return {
    installed: () => (installed ? INSTALLED : null),
    install: async () => INSTALLED,
  };
}

interface Harness {
  service: VoiceService;
  /** The CURRENT worker (the newest one spawned). */
  worker: FakeWorker;
  /** Every event delivered, with the window it went to. */
  events: Array<{ to: number; event: VoiceEvent }>;
  /** Only the ENDINGS — this is the number the whole file is about. */
  endings: () => VoiceEvent[];
  closeWindow: (id: number) => void;
  /** Every worker spawned, oldest first — a second spawn (after the first is
   *  killed) lands here, which is what the stale-worker cases need. */
  workers: FakeWorker[];
  snapshots: (readonly string[] | undefined)[];
}

function harness(opts: { installed?: boolean; alive?: number[] } = {}): Harness {
  const workers: FakeWorker[] = [];
  const snapshots: (readonly string[] | undefined)[] = [];
  const events: Array<{ to: number; event: VoiceEvent }> = [];
  const alive = new Set(opts.alive ?? [1, 2]);
  const goneCallbacks = new Map<number, Set<() => void>>();

  const service = new VoiceService({
    assets: makeAssets(opts.installed ?? true),
    spawnWorker: (phrases?: readonly string[]) => { snapshots.push(phrases); const w = new FakeWorker(); workers.push(w); return w; },
    deliver: (to, event) => { events.push({ to, event }); },
    isWindowAlive: (id) => alive.has(id),
    onWindowGone: (id, cb) => {
      const set = goneCallbacks.get(id) ?? new Set();
      set.add(cb);
      goneCallbacks.set(id, set);
      return () => { set.delete(cb); };
    },
    platform: 'linux',
    arch: 'x64',
  });

  return {
    service,
    workers,
    snapshots,
    // The CURRENT worker: the newest spawned, so a test that replaces a dead one
    // reaches the live engine rather than the corpse.
    get worker() { return workers[workers.length - 1]; },
    events,
    endings: () => events
      .map((e) => e.event)
      .filter((e) => e.type === 'final' || e.type === 'error'),
    closeWindow: (id) => {
      alive.delete(id);
      for (const cb of goneCallbacks.get(id) ?? []) cb();
    },
  } as Harness;
}

describe('desktop speech worker host wiring', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    electronHost.app.getAppPath.mockReturnValue(path.resolve(__dirname, '..'));
    electronHost.fork.mockReturnValue(electronHost.child);
    vi.spyOn(VoiceAssets.prototype, 'installed').mockReturnValue(INSTALLED);
  });
  afterEach(() => { shutdownVoiceHandlers(); vi.restoreAllMocks(); vi.useRealTimers(); });
  it('passes an absolute dev resource path and sends nonempty snapshot before start, without large argv', async () => {
    const profile = path.resolve(__dirname, 'fake-profile');
    startVoice(profile);
    const phrases = ['Destin', 'two words'];
    await getVoiceService()!.start(1, phrases);
    phrases[0] = 'Saved later';
    expect(electronHost.fork.mock.calls[0][1]).toEqual([profile, path.resolve(__dirname, '../resources/voice/parakeet-tdt-v3.vocab')]);
    expect(electronHost.child.postMessage.mock.calls.map(([message]) => message)).toEqual([
      { type: 'vocabulary', phrases: ['Destin', 'two words'] }, { type: 'start' },
    ]);
  });
  it('releases reserved ownership when spawning fails, so the next window can retry', async () => {
    startVoice(path.resolve(__dirname, 'fake-profile'));
    electronHost.fork.mockImplementationOnce(() => { throw new Error('fork failed'); });
    await expect(getVoiceService()!.start(1, ['Destin'])).rejects.toThrow('fork failed');
    await expect(getVoiceService()!.start(2, ['Phoebe'])).resolves.toBeUndefined();
  });
  it('keeps the empty-list message protocol unchanged', async () => {
    startVoice(path.resolve(__dirname, 'fake-profile'));
    await getVoiceService()!.start(1);
    expect(electronHost.child.postMessage.mock.calls.map(([message]) => message)).toEqual([{ type: 'start' }]);
  });
});

describe('a second window while the engine downloads', () => {
  it('sees the same progress and the ready at the end, whether it pressed Download or only asked', async () => {
    const h = harness({ installed: false, alive: [1, 2, 3] });
    let report!: (p: { phase: 'downloading'; percent: number; receivedBytes: number; totalBytes: number } | { phase: 'ready' }) => void;
    let finish!: () => void;
    (h.service as any).deps.assets.install = (on: typeof report) => new Promise<void>((res) => { report = on; finish = res; });
    const first = h.service.download(1);
    const second = h.service.download(2);
    h.service.status(3);
    report({ phase: 'downloading', percent: 40, receivedBytes: 4, totalBytes: 10 });
    report({ phase: 'ready' });
    finish();
    await Promise.all([first, second]);
    for (const win of [1, 2, 3]) {
      const states = h.events.filter((e) => e.to === win && e.event.type === 'readiness').map((e) => (e.event as any).readiness);
      expect(states.map((r) => r.percent), `window ${win}`).toContain(40);
      expect(states.at(-1).state, `window ${win}`).toBe('ready');
    }
  });
});

describe('voice-service: exactly one ending per start', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('refuses a window that closed during the asynchronous vocabulary read without spawning', async () => {
    const h = harness();
    h.closeWindow(1);
    await expect(h.service.start(1, ['Destin'])).rejects.toThrow('window');
    expect(h.workers).toEqual([]);
  });

  it('copies vocabulary and reuses its worker until the next recording changes content', async () => {
    const h = harness();
    const phrases = ['Destin'];
    await h.service.start(1, phrases);
    const old = h.worker;
    old.autoExit = false;
    phrases[0] = 'Phoebe';
    expect(h.snapshots).toEqual([['Destin']]);
    await expect(h.service.start(2, phrases)).rejects.toThrow('another YouCoded window');
    expect(old.killed).toBe(0);
    old.say({ type: 'ready' });
    old.say({ type: 'final', text: 'Destin' });
    await h.service.start(1, ['Destin']);
    expect(h.workers).toHaveLength(1);
    h.service.cancel();
    const next = h.service.start(1, phrases);
    expect(old.killed).toBe(1);
    expect(h.workers).toHaveLength(1); // no two resident recognizers
    h.service.pushAudio(1, new ArrayBuffer(32), 0.2);
    old.say({ type: 'ready' });
    old.say({ type: 'final', text: 'stale' });
    old.die(0);
    await next;
    expect(h.snapshots).toEqual([['Destin'], ['Phoebe']]);
    expect(h.worker.types()).toEqual(['start', 'audio']);
    expect(h.endings()).toEqual([{ type: 'final', text: 'Destin' }]);
    h.service.shutdown();
  });

  it('same-window reload reserves the new session synchronously and cancel during replacement prevents spawning', async () => {
    const h = harness();
    await h.service.start(1, ['Destin']);
    const old = h.worker;
    old.autoExit = false;
    const next = h.service.start(1, ['Phoebe']);
    await expect(h.service.start(2, ['Zyphora'])).rejects.toThrow('another YouCoded window');
    h.service.cancel();
    old.die(0);
    await next;
    expect(h.workers).toHaveLength(1);
    expect(h.endings()).toEqual([]);
    await h.service.start(2, []);
    expect(h.snapshots).toEqual([['Destin'], undefined]);
    h.service.shutdown();
  });

  it('stop while replacement waits queues audio and stop behind start', async () => {
    const h = harness();
    await h.service.start(1, ['Destin']);
    const old = h.worker;
    old.autoExit = false;
    h.service.cancel();
    const next = h.service.start(1, ['Phoebe']);
    h.service.pushAudio(1, new ArrayBuffer(32), 0.2);
    h.service.stop();
    old.die(0);
    await next;
    expect(h.worker.types()).toEqual(['start', 'audio', 'stop']);
    h.worker.say({ type: 'ready' });
    h.worker.say({ type: 'final', text: 'Phoebe' });
    expect(h.endings()).toEqual([{ type: 'final', text: 'Phoebe' }]);
    h.service.shutdown();
  });

  it('a replacement that never exits rejects start at the load deadline with one error and never spawns a second recognizer', async () => {
    const h = harness();
    await h.service.start(1, ['Destin']);
    h.worker.autoExit = false;
    h.service.cancel();
    const next = h.service.start(1, ['Phoebe']);
    h.service.stop();
    const rejected = expect(next).rejects.toThrow('previous speech engine did not report closing');
    vi.advanceTimersByTime(60000);
    await rejected;
    expect(h.workers).toHaveLength(1);
    expect(h.endings()).toHaveLength(1);
    expect(h.endings()[0]).toEqual({ type: 'error', message: 'Voice stopped: the previous speech engine did not report closing within 60 seconds.' });
    h.worker.die(0);
    await h.service.start(2, ['Phoebe']);
    expect(h.workers).toHaveLength(2);
    h.service.shutdown();
  });

  it('cancel then start while loading preserves the same copied vocabulary, while a different list waits for exit', async () => {
    const h = harness();
    await h.service.start(1, ['Destin']);
    const old = h.worker;
    old.autoExit = false;
    h.service.cancel();
    await h.service.start(1, ['Destin']);
    expect(h.workers).toHaveLength(1);
    h.service.cancel();
    const next = h.service.start(1, ['Phoebe']);
    h.closeWindow(1);
    await next;
    old.die(0);
    expect(h.workers).toHaveLength(1);
    expect(h.endings()).toEqual([]);
    await h.service.start(2, ['Phoebe']);
    expect(h.workers).toHaveLength(2);
    h.service.shutdown();
  });

  it('idle unload accepts a new snapshot without preserving old hints', async () => {
    const h = harness();
    await h.service.start(1, ['Destin']);
    const old = h.worker;
    old.autoExit = false;
    old.say({ type: 'ready' });
    old.say({ type: 'final', text: 'Destin' });
    vi.advanceTimersByTime(10 * 60 * 1000);
    old.die(0);
    await h.service.start(1, ['Phoebe']);
    expect(h.snapshots).toEqual([['Destin'], ['Phoebe']]);
    h.service.shutdown();
  });

  it('1. you stop it: one final, and a second final from the engine is ignored', async () => {
    const h = harness();
    await h.service.start(1);
    h.worker.say({ type: 'ready' });

    h.service.stop();
    expect(h.worker.types()).toContain('stop');

    h.worker.say({ type: 'pass-begin', segmentSeconds: 3 });
    h.worker.say({ type: 'final', text: 'call mum tomorrow.' });
    // A late duplicate — the exact shape that would paste the sentence twice.
    h.worker.say({ type: 'final', text: 'call mum tomorrow.' });

    expect(h.endings()).toEqual([{ type: 'final', text: 'call mum tomorrow.' }]);
    // The ending really ENDED it: the microphone is free for the next tap
    // rather than stuck reporting "already listening".
    await expect(h.service.start(1)).resolves.toBeUndefined();
  });

  it('1b. an engine that vanishes without a word still produces one ending', async () => {
    const h = harness();
    await h.service.start(1);
    // Nothing was printed and nothing was said — the composer is still owed an
    // ending, or the box would sit listening with a dead send button.
    h.worker.die(0);
    expect(h.endings()).toHaveLength(1);
    expect((h.endings()[0] as { message: string }).message).toContain('exit code 0');
  });

  it('2. you cancel it: nothing at all is sent, ever', async () => {
    const h = harness();
    await h.service.start(1);
    h.worker.say({ type: 'ready' });

    h.service.cancel();
    expect(h.worker.types()).toContain('cancel');
    // Everything the engine says afterwards is thrown away.
    h.worker.say({ type: 'final', text: 'words nobody asked to keep' });
    h.worker.say({ type: 'error', stage: 'pass', message: 'too late' });
    h.worker.die(0);

    expect(h.events).toEqual([]);
  });

  it('3. the engine crashes mid-pass: one error, with its exit code and its own last words', async () => {
    const h = harness();
    await h.service.start(1);
    h.worker.say({ type: 'ready' });
    h.worker.say({ type: 'pass-begin', segmentSeconds: 4 });
    h.worker.printed('sherpa-onnx: std::bad_alloc');
    h.worker.die(3);

    const ends = h.endings();
    expect(ends).toHaveLength(1);
    expect(ends[0].type).toBe('error');
    const message = (ends[0] as { message: string }).message;
    expect(message).toContain('exit code 3');
    // Verbatim, never a guessed cause.
    expect(message).toContain('sherpa-onnx: std::bad_alloc');
  });

  it('4. the engine will not load: one error carrying the loader\'s own sentence', async () => {
    const h = harness();
    await h.service.start(1);
    const real = "/fake/voice/runtime/package/sherpa-onnx.node: version `GLIBCXX_3.4.29' not found";
    h.worker.say({ type: 'error', stage: 'load' as const, message: real });

    expect(h.endings()).toEqual([{ type: 'error', message: real }]);
    // ...and the engine is thrown away rather than trusted for the next tap.
    expect(h.worker.killed).toBe(1);
  });

  it('5. a pass throws: one error, and the crash that follows adds nothing', async () => {
    const h = harness();
    await h.service.start(1);
    h.worker.say({ type: 'ready' });
    h.worker.say({ type: 'pass-begin', segmentSeconds: 6 });
    h.worker.say({ type: 'error', stage: 'pass', message: 'decodeAsync failed: invalid feature dim' });
    h.worker.die(1);

    expect(h.endings()).toHaveLength(1);
    expect((h.endings()[0] as { message: string }).message)
      .toBe('decodeAsync failed: invalid feature dim');
  });

  it('6. the window is closed: the session ends silently and the engine is unloaded', async () => {
    const h = harness();
    await h.service.start(1);
    h.worker.say({ type: 'ready' });
    h.worker.say({ type: 'pass-begin', segmentSeconds: 2 });

    h.closeWindow(1);

    // No ENDING is sent, because there is nobody to send it to. (The heartbeats
    // that went out while the pass was running are not endings.)
    expect(h.endings()).toEqual([]);
    expect(h.worker.types()).toContain('cancel');
    // The 1.14 GB recogniser goes back now, not in ten minutes.
    expect(h.worker.killed).toBe(1);
    // ...and the microphone is genuinely free again: a second window can start.
    await expect(h.service.start(2)).resolves.toBeUndefined();
  });

  it('7. the engine neither exits nor answers: the deadline ends it, once', async () => {
    const h = harness();
    await h.service.start(1);
    h.worker.say({ type: 'ready' });
    h.worker.printed('parakeet: decoding');
    // The engine acknowledges 12 seconds of audio... and then says nothing more.
    h.worker.say({ type: 'pass-begin', segmentSeconds: 12 });

    const deadline = passDeadlineMs(12);
    vi.advanceTimersByTime(deadline - 1);
    expect(h.endings()).toEqual([]);          // still within its budget
    vi.advanceTimersByTime(1);

    const ends = h.endings();
    expect(ends).toHaveLength(1);
    const message = (ends[0] as { message: string }).message;
    expect(message).toContain(`did not answer for ${Math.round(deadline / 1000)} seconds`);
    expect(message).toContain('parakeet: decoding');   // its own last words
    expect(h.worker.killed).toBe(1);

    // The kill produces an exit. That must NOT become a second ending.
    h.worker.die(null);
    expect(h.endings()).toHaveLength(1);
  });

  it('7b. an engine that never finishes loading is ended too', async () => {
    const h = harness();
    await h.service.start(1);
    vi.advanceTimersByTime(60_000);
    const ends = h.endings();
    expect(ends).toHaveLength(1);
    expect((ends[0] as { message: string }).message).toContain('did not finish loading');
  });

  it('7c. Stop that never comes back is ended too', async () => {
    const h = harness();
    await h.service.start(1);
    h.worker.say({ type: 'ready' });
    h.service.stop();
    vi.advanceTimersByTime(20_000);
    const ends = h.endings();
    expect(ends).toHaveLength(1);
    expect((ends[0] as { message: string }).message).toContain('did not return your words');
  });

  it('7f. each pass of a long finish gets the words clock afresh', async () => {
    const h = harness();
    await h.service.start(1);
    h.worker.say({ type: 'ready' });
    h.service.stop();
    for (let i = 0; i < 10; i++) { // 30 s in all, past one words clock
      h.worker.say({ type: 'pass-begin', segmentSeconds: 15 });
      vi.advanceTimersByTime(3_000);
      h.worker.say({ type: 'pass-end', segmentSeconds: 15, ms: 3_000 });
    }
    expect(h.endings()).toEqual([]);
    h.worker.say({ type: 'final', text: 'all of it' });
    expect(h.endings()).toEqual([{ type: 'final', text: 'all of it' }]);
  });

  it('7g. a load failure on damaged files sends the download card back', async () => {
    const h = harness();
    const assets = (h.service as any).deps.assets;
    const removeIfDamaged = vi.fn(async () => { assets.installed = () => null; return true; });
    assets.removeIfDamaged = removeIfDamaged;
    await h.service.start(1);
    h.worker.say({ type: 'error', stage: 'load', message: 'bad model' });
    await vi.waitFor(() => expect(h.events.some((e: any) => e.event.type === 'readiness' && e.event.readiness.state === 'needs-download')).toBe(true));
    expect(removeIfDamaged).toHaveBeenCalledTimes(1);
  });

  it('7h. Cancel stops the download and puts the download card back, without an error', async () => {
    const h = harness({ installed: false });
    const assets = (h.service as any).deps.assets;
    let report!: (p: any) => void;
    assets.install = vi.fn((on: any, signal: AbortSignal) => new Promise((_res, rej) => { report = on; signal.addEventListener('abort', () => rej(signal.reason)); }));
    const running = h.service.download(1);
    report({ phase: 'downloading', receivedBytes: 1, totalBytes: 10, percent: 10 });
    h.service.cancelDownload();
    await expect(running).resolves.toBeUndefined();
    report({ phase: 'downloading', receivedBytes: 2, totalBytes: 10, percent: 20 }); // a late slice must not bring the bar back
    expect(h.service.status().state).toBe('needs-download');
  });

  it('8. a second window is refused, with a reason a person can act on', async () => {
    const h = harness();
    await h.service.start(1);
    await expect(h.service.start(2)).rejects.toThrow(
      /already listening in another YouCoded window/,
    );
    // The refusal did not disturb the session that was already running.
    expect(h.endings()).toEqual([]);
    h.service.stop();
    h.worker.say({ type: 'final', text: 'still mine' });
    expect(h.endings()).toEqual([{ type: 'final', text: 'still mine' }]);
  });

  // A composer only asks to start when it believes nothing is listening, so a held session for
  // the same window is one it lost: replace it.
  it('8b. the SAME window asking again replaces its own leftover session', async () => {
    const h = harness();
    await h.service.start(1);
    h.worker.say({ type: 'ready' });
    await expect(h.service.start(1)).resolves.toBeUndefined();
    // The old session was cancelled (silently — no ending for it), then a new one began.
    expect(h.worker.types().slice(-2)).toEqual(['cancel', 'start']);
    expect(h.endings()).toEqual([]);
    h.service.stop();
    h.worker.say({ type: 'final', text: 'the new one' });
    expect(h.endings()).toEqual([{ type: 'final', text: 'the new one' }]);
  });

  // The worker holds a stop until its engine loads; the 20 s words clock must not count that.
  it('7d. a stop during the load waits on the load clock, then the words clock', async () => {
    const h = harness();
    await h.service.start(1);
    h.service.stop();
    vi.advanceTimersByTime(30_000);          // a slow load, still under a minute
    expect(h.endings()).toEqual([]);
    h.worker.say({ type: 'ready' });
    vi.advanceTimersByTime(19_000);
    expect(h.endings()).toEqual([]);
    vi.advanceTimersByTime(1_000);           // now the 20 s clock has run out
    expect((h.endings()[0] as { message: string }).message).toContain('did not return your words');
  });

  // A cancel during the load must not leave the next stop with no clock at all.
  it('7e. a second tap during the same load gets the load clock back', async () => {
    const h = harness();
    await h.service.start(1);
    h.service.cancel();
    await h.service.start(1);
    h.service.stop();
    vi.advanceTimersByTime(60_000);          // the load never finishes
    const ends = h.endings();
    expect(ends).toHaveLength(1);
    expect((ends[0] as { message: string }).message).toContain('did not finish loading');
  });

  it('the heartbeat runs only while a pass is running', async () => {
    const h = harness();
    await h.service.start(1);
    h.worker.say({ type: 'ready' });

    vi.advanceTimersByTime(2_000);
    const beforeAnyPass = h.events.filter((e) => e.event.type === 'heartbeat').length;
    expect(beforeAnyPass).toBe(0);

    h.worker.say({ type: 'pass-begin', segmentSeconds: 2 });
    vi.advanceTimersByTime(1_500);
    const during = h.events.filter((e) => e.event.type === 'heartbeat').length;
    expect(during).toBeGreaterThan(1);

    h.worker.say({ type: 'pass-end', segmentSeconds: 2, ms: 90 });
    h.worker.say({ type: 'partial', committed: 'Hello.', tail: 'there' });
    vi.advanceTimersByTime(3_000);
    // Stopped when the pass ended — which is exactly what arms the composer's
    // own watchdog.
    expect(h.events.filter((e) => e.event.type === 'heartbeat').length).toBe(during);
  });

  it('live words go only to the window that opened the microphone', async () => {
    const h = harness();
    await h.service.start(2);
    h.workers[0].say({ type: 'ready' });
    h.workers[0].say({ type: 'pass-begin', segmentSeconds: 1 });
    h.workers[0].say({ type: 'pass-end', segmentSeconds: 1, ms: 45 });
    h.workers[0].say({ type: 'partial', committed: 'One.', tail: 'two' });
    expect(h.events.filter((e) => e.event.type === 'partial')).toEqual([
      { to: 2, event: { type: 'partial', committed: 'One.', tail: 'two' } },
    ]);
  });

  it('refuses to start when the speech engine is not downloaded, and says so', async () => {
    const h = harness({ installed: false });
    await expect(h.service.start(1)).rejects.toThrow(/has not been downloaded/);
    expect(h.workers).toHaveLength(0);
  });
});

// ── The wiring ───
// If main.ts never registers the channels the feature is dead and every other test passes.
// Source text, because main.ts cannot be imported in a test.
describe('voice: the wiring from main.ts', () => {
  const read = (rel: string) =>
    fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

  it('main.ts starts the speech service and kills the engine at quit', () => {
    const main = read('src/main/main.ts');
    expect(main).toMatch(/startVoice\(app\.getPath\('userData'\)\)/);
    // The teardown must sit on the app's single shutdown path, which is what
    // before-quit, a last-window-close and an OS shutdown all route through.
    const shutdown = main.slice(main.indexOf('async function runShutdown'));
    expect(shutdown).toContain('shutdownVoiceHandlers()');
  });

  it('preload.ts exposes all eight members the composer calls', () => {
    const preload = read('src/main/preload.ts');
    const block = preload.slice(preload.search(/^ {2}voice: \{/m));
    const ns = block.slice(0, block.indexOf('\n  },'));
    for (const member of [
      'status', 'download', 'start', 'stop', 'cancel', 'micAccess', 'sendAudio', 'onEvent',
    ]) {
      expect(ns).toMatch(new RegExp(`^ {4}${member}\\s*[:(]`, 'm'));
    }
  });
});

// A killed engine's `exit` can arrive after a new tap; its callbacks must not end the new
// session or orphan the new worker.
describe('a dead worker cannot end a live session', () => {
  it('ignores the exit, the words and the error output of a worker we already replaced', async () => {
    const h = harness();
    await h.service.start(1);
    const first = h.worker;
    // The engine fails to load, so the service kills it and ends this session.
    first.say({ type: 'error', stage: 'load', message: 'no GLIBCXX' });
    expect(h.endings()).toHaveLength(1);

    // The user taps again straight away and gets a fresh engine.
    await h.service.start(1);
    const second = h.worker;
    expect(second).not.toBe(first);
    const endingsBefore = h.endings().length;

    // NOW the dead one finally exits, and prints its last words on the way out.
    first.printed('the dead engine had something to say');
    first.die(0);

    // The live session is untouched...
    expect(h.endings()).toHaveLength(endingsBefore);
    // ...and is still reachable, rather than orphaned behind a nulled reference.
    await h.service.stop();
    expect(second.types()).toContain('stop');
  });
});

// The silence stop: two quiet seconds close the mic only AFTER something was said, so
// pausing before speaking is fine. Loudness is `sendAudio(chunk, rms)`'s second argument,
// in 100 ms slices.
describe('the silence stop, driven by 100 ms loudness slices', () => {
  const INSTALLED = {
    voiceRoot: '/fake/voice',
    addonPath: '/fake/voice/runtime/package/sherpa-onnx.node',
    wrapperEntryPath: '/fake/voice/runtime/package/sherpa-onnx.js',
    modelDir: '/fake/voice/model/parakeet',
  };

  /** Loud enough to count as talking, and quiet enough to count as the room. */
  const TALKING = SPEECH_RMS_FLOOR * 5;
  const ROOM = SPEECH_RMS_FLOOR / 10;
  /** One 100 ms slice of 16 kHz mono Int16 audio = 1,600 samples = 3,200 bytes. */
  const SLICE = 3_200;

  class FakeWorker implements VoiceWorkerHandle {
    sent: VoiceServiceToWorker[] = [];
    private msgCb: ((m: VoiceWorkerToService) => void) | null = null;
    send(msg: VoiceServiceToWorker): void { this.sent.push(msg); }
    kill(): void {}
    onMessage(cb: (m: VoiceWorkerToService) => void): void { this.msgCb = cb; }
    onExit(): void {}
    onStderr(): void {}
    say(m: VoiceWorkerToService): void { this.msgCb?.(m); }
    stopped(): boolean { return this.sent.some((m) => m.type === 'stop'); }
  }

  function harness() {
    const worker = new FakeWorker();
    const service = new VoiceService({
      assets: { installed: () => INSTALLED, install: async () => INSTALLED },
      spawnWorker: () => worker,
      deliver: () => {},
      isWindowAlive: () => true,
      onWindowGone: () => () => {},
      platform: 'linux',
      arch: 'x64',
    });
    /** Feed `ms` worth of 100 ms slices at one loudness, moving the clock with
     *  them exactly as real audio would. */
    const feed = (rms: number, ms: number) => {
      for (let elapsed = 0; elapsed < ms; elapsed += 100) {
        service.pushAudio(1, new ArrayBuffer(SLICE), rms);
        vi.advanceTimersByTime(100);
      }
    };
    return { service, worker, feed };
  }

  describe('voice-service: the silence stop', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('never closes the mic before you have said anything', async () => {
      const h = harness();
      await h.service.start(1);
      h.worker.say({ type: 'ready' });

      // Ten seconds of an empty room — five times the silence window.
      h.feed(ROOM, 10_000);

      expect(h.worker.stopped()).toBe(false);
    });

    it('closes the mic two seconds after you stop talking, and not before', async () => {
      const h = harness();
      await h.service.start(1);
      h.worker.say({ type: 'ready' });

      h.feed(TALKING, 1_000);
      // Just short of the window: still listening, because a person pausing for a
      // word and a person who has finished look identical until this much time
      // has passed.
      h.feed(ROOM, SILENCE_STOP_MS - 200);
      expect(h.worker.stopped()).toBe(false);

      h.feed(ROOM, 300);
      expect(h.worker.stopped()).toBe(true);
    });

    it('a loud burst resets the clock — a pause mid-sentence does not end it', async () => {
      const h = harness();
      await h.service.start(1);
      h.worker.say({ type: 'ready' });

      h.feed(TALKING, 500);
      h.feed(ROOM, 1_500);            // a long "...er..." pause
      expect(h.worker.stopped()).toBe(false);

      h.feed(TALKING, 200);           // you carry on: the clock goes back to zero
      h.feed(ROOM, 1_500);            // 1.5 s is no longer enough
      expect(h.worker.stopped()).toBe(false);

      h.feed(ROOM, 700);              // now it is
      expect(h.worker.stopped()).toBe(true);
    });

    it('sends only one stop, however much silence follows', async () => {
      const h = harness();
      await h.service.start(1);
      h.worker.say({ type: 'ready' });

      h.feed(TALKING, 500);
      h.feed(ROOM, 5_000);

      expect(h.worker.sent.filter((m) => m.type === 'stop')).toHaveLength(1);
      // ...and the mic really is shut: no audio is forwarded after the stop.
      const stopAt = h.worker.sent.findIndex((m) => m.type === 'stop');
      expect(h.worker.sent.slice(stopAt).some((m) => m.type === 'audio')).toBe(false);
    });
  });

  describe('the numbers the contract promises', () => {
    // The number is a promise: pin it literally, not through the constant.
    it('closes the mic after two quiet seconds (R3)', () => {
      expect(SILENCE_STOP_MS).toBe(2_000);
    });

    it('treats sound below 0.02 as room noise rather than speech', () => {
      // Raise this and quiet speakers stop being heard at all; lower it and a fan
      // keeps the microphone open until the user notices.
      expect(SPEECH_RMS_FLOOR).toBe(0.02);
    });
  });
});
