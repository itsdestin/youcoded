// @vitest-environment jsdom
// Speaking into the chat box: the composer's voice hook, driven the way the box drives it, against a fake host bridge and a fake
// microphone. What a person would notice: whether the mic button is offered (computer vs phone), what happens when the mic is
// refused or missing, that letting go early never leaves a mic open, that the last words are not lost, that a stalled engine gives up
// (and late words still land), and what the strip says when nothing was heard.
//
// WHY the workbench gate's PREDICATE is not tested: under vitest `import.meta.env.DEV` is always true, so the dev-only check acts like
// the safe one and no runtime case can tell them apart; the production half is held by the ast-grep rules
// voice-mic-gate-uses-workbench-document and workbench-document-checks-vite-workbench.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { MIC_REFUSED_SENTENCE } from '../src/shared/voice-types';
import type { VoiceEvent, VoiceReadiness } from '../src/shared/voice-types';

// Only the microphone-opening half is faked: `probe()` runs for real against a stubbed device list, so "is there a microphone" is
// under test rather than mocked away.
const cap = vi.hoisted(() => ({ open: vi.fn(), closes: 0 }));
vi.mock('../src/renderer/voice-capture', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/renderer/voice-capture')>();
  return { ...actual, open: (...args: unknown[]) => cap.open(...args) };
});
import { useVoiceInput } from '../src/renderer/hooks/useVoiceInput';
import { VoiceService } from '../src/main/voice/voice-service';

const READY: VoiceReadiness = { state: 'ready', engine: 'Parakeet' };
const REFUSED: VoiceReadiness = { state: 'unavailable', reason: MIC_REFUSED_SENTENCE };
type Handle = { close: () => void; finish: () => Promise<void> };
const goodMic = async (): Promise<Handle> => ({ close: () => { cap.closes += 1; }, finish: async () => { cap.closes += 1; } });

function installBridge(opts: { desktop: boolean; status?: VoiceReadiness; access?: string } = { desktop: true }) {
  const handlers = new Set<(e: VoiceEvent) => void>();
  const bridge: Record<string, unknown> = {
    status: vi.fn(async () => opts.status ?? READY),
    download: vi.fn(async () => {}),
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    cancel: vi.fn(async () => {}),
    onEvent: (cb: (e: VoiceEvent) => void) => { handlers.add(cb); return () => { handlers.delete(cb); }; },
  };
  if (opts.desktop) {
    bridge.sendAudio = vi.fn();
    bridge.micAccess = vi.fn(async () => opts.access ?? 'granted');
  }
  (window as unknown as { claude: unknown }).claude = { voice: bridge };
  const fn = (name: string) => bridge[name] as ReturnType<typeof vi.fn>;
  return { bridge, fn, emit: (e: VoiceEvent) => { handlers.forEach((h) => h(e)); } };
}

function stubDevices(kinds: string[]) {
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { enumerateDevices: async () => kinds.map((kind, i) => ({ kind, deviceId: `d${i}`, label: '', groupId: 'g' })) },
  });
}

/** Let the hook's mount-time status() and probe() promises settle. */
const settle = () => act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });

/** Mount the hook; `open` makes `start()` available once the mount-time lookups have settled. */
async function mount(opts: Parameters<typeof installBridge>[0] = { desktop: true }) {
  const b = installBridge(opts);
  const onPartial = vi.fn();
  const onFinal = vi.fn();
  const hook = renderHook(() => useVoiceInput({ onPartial, onFinal }));
  await settle();
  const r = hook.result;
  return {
    ...b, ...hook, onPartial, onFinal,
    start: () => act(async () => { await r.current.start(); }),
    stop: () => act(async () => { await r.current.stop(); }),
    advance: (ms: number) => act(() => { vi.advanceTimersByTime(ms); }),
  };
}
type Mounted = Awaited<ReturnType<typeof mount>>;
/** A fake microphone whose `feed` is the callback the hook gave it, so a test plays sound slices in. */
function feedableMic() {
  const mic: { feed?: (chunk: ArrayBuffer, rms: number) => void; lost?: () => void } = {};
  cap.open.mockImplementationOnce(async (cb: (c: ArrayBuffer, r: number) => void, onLost: () => void) => { mic.feed = cb; mic.lost = onLost; return goodMic(); });
  return mic;
}
const namedError = (name: string, message: string) => Object.assign(new Error(message), { name });
const readinessOf = (m: Mounted) => m.result.current.readiness as { state: string; reason: string };

beforeEach(() => {
  cap.open.mockReset();
  cap.closes = 0;
  cap.open.mockImplementation(goodMic);
  stubDevices(['audioinput', 'audiooutput']);
  window.history.replaceState({}, '', '/');
});
afterEach(() => {
  vi.useRealTimers();
  delete (window as unknown as { claude?: unknown }).claude;
});

describe('whether the mic is usable at all', () => {
  // On a computer the hardware beats the model folder; on a phone the phone's own recogniser owns the microphone and the hook must
  // not go looking for one (a refusal is a "check again" card, never the "voice stopped" error card).
  it.each([
    ['a refused microphone beats a downloaded model, as a card not an error', ['audioinput'], 'denied', READY, (m: Mounted) => {
      expect(m.result.current.readiness).toEqual(REFUSED);
      expect(m.result.current.error).toBeNull();
    }],
    ['no input device (permission not refused) says there is no microphone', ['audiooutput', 'videoinput'], 'not-determined', READY, (m: Mounted) => {
      expect(readinessOf(m).state).toBe('unavailable');
      expect(readinessOf(m).reason).toMatch(/no microphone/i);
    }],
    ['a working microphone lets the host\'s answer stand', ['audioinput'], 'granted', { state: 'needs-download', engine: 'Parakeet', sizeMb: 639 } as VoiceReadiness, (m: Mounted) => {
      expect(m.result.current.readiness).toEqual({ state: 'needs-download', engine: 'Parakeet', sizeMb: 639 });
    }],
  ])('%s', async (_name, devices, access, status, verify) => {
    stubDevices(devices);
    verify(await mount({ desktop: true, status, access }));
  });

  it('plugging a microphone in wakes the mic by itself', async () => {
    let kinds = ['audiooutput'];
    let changed: (() => void) | undefined;
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {
      enumerateDevices: async () => kinds.map((kind, i) => ({ kind, deviceId: `d${i}`, label: '', groupId: 'g' })),
      addEventListener: (_type: string, cb: () => void) => { changed = cb; }, removeEventListener: () => {},
    } });
    const m = await mount({ desktop: true, status: READY });
    expect(readinessOf(m).state).toBe('unavailable');
    kinds = ['audiooutput', 'audioinput'];
    await act(async () => { changed!(); });
    await settle();
    expect(m.result.current.readiness).toEqual(READY);
  });

  it('on a phone nothing is composed: the host has the only say, start() opens no microphone, and an empty result only says no words', async () => {
    stubDevices([]);
    const m = await mount({ desktop: false });
    expect(m.result.current.readiness).toEqual(READY);
    expect(m.result.current.supported).toBe(true);
    await m.start();
    expect(cap.open).not.toHaveBeenCalled();
    expect(m.fn('start')).toHaveBeenCalledTimes(1);
    expect(m.result.current.phase).toBe('listening');
    act(() => m.emit({ type: 'final', text: '' }));
    expect(m.result.current.notice).toBe('no-words'); // the phone owns the sound: it cannot say "no sound"
  });

  it('the design workbench is not a desktop: its fake offers both members and still opens no microphone', async () => {
    window.history.replaceState({}, '', '/?mode=workbench');
    const m = await mount({ desktop: true, access: 'denied' });
    expect(m.result.current.readiness).toEqual(READY); // its scripted readiness is what is reviewed
    await m.start();
    expect(cap.open).not.toHaveBeenCalled();
  });
});

describe('tapping the mic', () => {
  it('opens the microphone, only then says listening, and each slice\'s loudness goes to the host and drives the meter', async () => {
    const mic = feedableMic();
    const m = await mount();
    await m.start();
    expect(cap.open).toHaveBeenCalledTimes(1);
    expect(m.result.current.phase).toBe('listening');
    const chunk = new ArrayBuffer(3200);
    act(() => mic.feed!(chunk, 0.05));
    expect(m.fn('sendAudio')).toHaveBeenCalledWith(chunk, 0.05);
    expect(m.result.current.level).toBeGreaterThan(0); // moved without a round trip to the host
    await m.start();                                    // a second tap while listening is not a second microphone
    expect(cap.open).toHaveBeenCalledTimes(1);

    // The host ending the dictation (words or error) lets the mic go and a new tap starts clean.
    act(() => m.emit({ type: 'error', message: 'engine fell over' }));
    expect(cap.closes).toBe(1);
    expect(m.result.current.error).toBe('engine fell over');
    expect(m.result.current.phase).toBe('idle');
    await m.start();
    expect(m.result.current.error).toBeNull();
    act(() => m.emit({ type: 'final', text: 'words' }));
    expect(cap.closes).toBe(2);
    expect(m.result.current.phase).toBe('idle');
  });

  it.each([
    ['refused', namedError('NotAllowedError', 'Permission denied'), (r: { reason: string }) => expect(r.reason).toBe(MIC_REFUSED_SENTENCE)],
    ['unplugged', namedError('NotFoundError', 'Requested device not found'), (r: { reason: string }) => expect(r.reason).toMatch(/no microphone/i)],
    ['anything else, naming the real error', namedError('NotReadableError', 'Could not start audio source'), (r: { reason: string }) => {
      expect(r.reason).toMatch(/microphone/i);
      expect(r.reason).toContain('NotReadableError: Could not start audio source');
    }],
  ])('a microphone that fails to open (%s) is the check-again card, never the error card, and the host is told to forget the start', async (_n, err, verifyReason) => {
    const m = await mount();
    cap.open.mockRejectedValueOnce(err);
    await m.start();
    expect(readinessOf(m).state).toBe('unavailable');
    verifyReason(readinessOf(m));
    expect(m.result.current.error).toBeNull();
    expect(m.result.current.phase).toBe('idle'); // the strip never flashed
    expect(m.result.current.refused).toBe(1);    // each press that could not open the mic is counted, so the card shows again
    expect(m.fn('cancel')).toHaveBeenCalledTimes(1);
  });

  // WHY: the host's refusal arrives wrapped by Electron ("Error invoking remote method…"); the careful sentence used to reach the
  // person with that bolted on, and the first-tap-then-decline flow landed on the "voice stopped" card.
  it.each([
    ['the system refusing the microphone opens the check-again card', MIC_REFUSED_SENTENCE, (m: Mounted) => {
      expect(m.result.current.error).toBeNull();
      expect(m.result.current.readiness).toEqual(REFUSED);
    }],
    ['any other host failure shows its own words with no wrapper', 'the engine fell over', (m: Mounted) => expect(m.result.current.error).toBe('the engine fell over')],
  ])('%s', async (_name, reason, verify) => {
    const m = await mount();
    m.fn('start').mockRejectedValueOnce(new Error(`Error invoking remote method 'voice:start': Error: ${reason}`));
    await m.start();
    verify(m);
  });

  // WHY: opening the microphone had no time limit; one that never answered left the composer "starting" forever.
  it('a microphone that never opens gives up after ten seconds, closes it if it ever does open, and the next tap works', async () => {
    vi.useFakeTimers();
    const m = await mount();
    let lateOpen: (h: Handle) => void = () => {};
    cap.open.mockImplementationOnce(() => new Promise((r) => { lateOpen = r; }));
    let starting!: Promise<void>;
    act(() => { starting = m.result.current.start(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); await starting; });
    expect(m.result.current.phase).toBe('idle');
    expect(readinessOf(m).reason).toMatch(/TimeoutError/);
    expect(m.fn('cancel')).toHaveBeenCalledTimes(1);
    let lateClosed = 0;
    await act(async () => { lateOpen({ close: () => { lateClosed += 1; }, finish: async () => {} }); await Promise.resolve(); });
    expect(lateClosed).toBe(1);
    await act(async () => { await m.result.current.recheck(); });
    expect(m.result.current.readiness).toEqual(READY); // Check again forgets the stale card
    await m.start();
    expect(m.result.current.phase).toBe('listening');
  });

  it('a microphone that stops by itself ends the dictation like Stop (words kept) and says why', async () => {
    const mic = feedableMic();
    const m = await mount();
    await m.start();
    await act(async () => { mic.lost!(); await Promise.resolve(); });
    expect(m.fn('stop')).toHaveBeenCalledTimes(1);
    expect(m.fn('cancel')).not.toHaveBeenCalled();
    expect(m.result.current.phase).toBe('finishing');
    expect(m.result.current.error).toMatch(/microphone/i);
  });

  it('a start that unwinds late (its composer left mid-start) does not cancel the newer composer\'s dictation', async () => {
    const m = await mount();
    let releaseFirst: () => void = () => {};
    m.fn('start').mockImplementationOnce(() => new Promise<void>((r) => { releaseFirst = r; }));
    let aStarting!: Promise<void>;
    act(() => { aStarting = m.result.current.start(); });
    m.unmount();                                       // composer A leaves mid-start
    const b = renderHook(() => useVoiceInput({ onPartial: vi.fn(), onFinal: vi.fn() })); // composer B, same window
    await settle();
    await act(async () => { await b.result.current.start(); });
    expect(b.result.current.phase).toBe('listening');
    await act(async () => { releaseFirst(); await aStarting; });
    expect(m.fn('cancel')).not.toHaveBeenCalled();
    expect(b.result.current.phase).toBe('listening');
  });
});

describe('letting go, and what happens to the last words', () => {
  // WHY (Destin, 2026-09-05: "the last bit of whatever I said doesn't get transcribed when I let go of spacebar"): the drain must
  // finish BEFORE the host is told to stop, or it decodes without the last words.
  it('drains the microphone before telling the host to stop; cancelling does not wait', async () => {
    const order: string[] = [];
    let releaseDrain!: () => void;
    const drained = new Promise<void>((r) => { releaseDrain = r; });
    cap.open.mockImplementation(async () => ({
      close: () => { order.push('close'); },
      finish: async () => { order.push('finish-start'); await drained; order.push('finish-done'); },
    }));
    const m = await mount();
    m.fn('stop').mockImplementation(async () => { order.push('host-stop'); });
    await m.start();
    let stopping!: Promise<void>;
    await act(async () => { stopping = m.result.current.stop(); await Promise.resolve(); });
    expect(m.result.current.phase).toBe('finishing');
    expect(order).toEqual(['finish-start']);   // the host has NOT been told to stop yet
    await act(async () => { releaseDrain(); await stopping; });
    expect(order).toEqual(['finish-start', 'finish-done', 'host-stop']);

    order.length = 0;
    act(() => m.emit({ type: 'final', text: 'done' }));
    await m.start();
    await act(async () => { await m.result.current.cancel(); });
    expect(order).toEqual(['close']);           // the blunt close, not the drain: a cancelled turn keeps no words
  });

  // WHY: on macOS the host call sits on the system permission dialog, so the key could come up while nothing was open yet; the mic
  // then opened with nobody holding the key and nothing shut it. Both windows are held open here: the host slow, then the mic slow.
  it.each(['the host', 'the microphone'])('never leaves a microphone open when the key comes up while %s is still answering', async (which) => {
    const m = await mount();
    let release: () => void = () => {};
    if (which === 'the host') m.fn('start').mockImplementation(() => new Promise<void>((r) => { release = r; }));
    else cap.open.mockImplementation(() => new Promise((r) => { release = () => r(goodMic()); }));
    let started!: Promise<void>;
    await act(async () => { started = m.result.current.start(); await Promise.resolve(); });
    expect(m.result.current.phase).toBe('idle');
    await m.stop();                              // key up
    await act(async () => { release(); await started; });
    if (which === 'the host') expect(cap.open).not.toHaveBeenCalled();
    else expect(cap.closes).toBe(1);
    expect(m.fn('cancel')).toHaveBeenCalled();
    expect(m.result.current.phase).toBe('idle');
  });

  it.each(['error', 'final'] as const)('closes a microphone that finishes opening after a terminal %s from the host during start', async (type) => {
    const m = await mount();
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    cap.open.mockImplementationOnce(async () => { await held; return goodMic(); });
    let started!: Promise<void>;
    await act(async () => { started = m.result.current.start(); await Promise.resolve(); });
    act(() => m.emit(type === 'error' ? { type, message: 'checksum does not match' } : { type, text: '' }));
    await act(async () => { release(); await started; });
    expect(cap.closes).toBe(1);
    expect(m.result.current.phase).toBe('idle');
    if (type === 'error') expect(m.result.current.error).toBe('checksum does not match');
  });

  it('does not open the microphone when a vocabulary engine replacement times out, and says the old engine did not close', async () => {
    vi.useFakeTimers();
    const m = await mount();
    const installed = { voiceRoot: '', addonPath: '', wrapperEntryPath: '', modelDir: '' };
    const service = new VoiceService({
      assets: { installed: () => installed, install: async () => installed },
      platform: 'linux', arch: 'x64',
      isWindowAlive: () => true, onWindowGone: () => () => {},
      deliver: (_id, event) => m.emit(event),
      // WHY: no exit acknowledgment models the real stalled retirement path rather than a mocked rejection.
      spawnWorker: () => ({ send: () => {}, kill: () => {}, onMessage: () => {}, onExit: () => {}, onStderr: () => {} }),
    });
    try {
      await service.start(1, ['Old name']);
      service.cancel();
      m.bridge.start = () => service.start(1, ['New name']);
      let started!: Promise<void>;
      await act(async () => { started = m.result.current.start(); await Promise.resolve(); });
      await act(async () => { vi.advanceTimersByTime(60_000); await started; });
      expect(cap.open).not.toHaveBeenCalled();
      expect(m.result.current.phase).toBe('idle');
      expect(m.result.current.error).toMatch(/closing/);
    } finally { service.shutdown(); }
  });

  it('taking the composer off screen mid-dictation lets the host go and closes the mic; an idle composer leaving says nothing', async () => {
    const idle = await mount();
    idle.unmount();
    expect(idle.fn('cancel')).not.toHaveBeenCalled();

    const m = await mount();
    await m.start();
    m.unmount();
    expect(m.fn('cancel')).toHaveBeenCalledTimes(1); // else the host kept a session and refused every later tap
    expect(cap.closes).toBe(1);
  });
});

describe('the give-up clock', () => {
  const GIVE_UP_MS = 13_000;
  /** A started dictation with fake time, and one sign of life from the host. */
  async function answered() {
    vi.useFakeTimers();
    const m = await mount();
    await m.start();
    act(() => m.emit({ type: 'heartbeat' }));
    return m;
  }

  it('is restarted by every still-working ping, fires only when they stop, lets the mic go, tells the host, and late words still land', async () => {
    const m = await answered();
    for (let i = 0; i < 5; i += 1) { m.advance(10_000); act(() => m.emit({ type: 'heartbeat' })); } // far past the window
    expect(m.result.current.error).toBeNull();
    expect(m.result.current.phase).toBe('listening');

    m.advance(GIVE_UP_MS);
    expect(m.result.current.error).toBeTruthy();
    expect(m.result.current.phase).toBe('idle');
    expect(cap.closes).toBe(1);                 // let go, not left open behind an error
    expect(m.fn('cancel')).toHaveBeenCalled();  // else the host refused the NEXT tap as "already listening"

    act(() => m.emit({ type: 'final', text: 'the late sentence' }));
    expect(m.onFinal).toHaveBeenCalledWith('the late sentence');
    expect(m.result.current.error).toBeNull();  // the error it contradicts is gone
  });

  // WHY: the clock used to start at start(), making it a LOAD timer five times shorter than the minute the host allows for loading.
  it('does not fire before the engine has answered once, on a phone, or from a heartbeat while nothing is listening', async () => {
    vi.useFakeTimers();
    const m = await mount();
    act(() => m.emit({ type: 'heartbeat' }));   // nothing listening: arms nothing
    m.advance(30_000);
    expect(m.result.current.error).toBeNull();
    await m.start();
    m.advance(45_000);                           // loading: nothing has gone quiet because nothing has answered
    expect(m.result.current.error).toBeNull();
    expect(m.result.current.phase).toBe('listening');

    const phone = await mount({ desktop: false });
    await phone.start();
    act(() => phone.emit({ type: 'heartbeat' }));
    phone.advance(60_000);
    expect(phone.result.current.error).toBeNull();
    expect(phone.result.current.phase).toBe('listening');
  });
});

describe('events that arrive when they should not', () => {
  it('a stray partial, final or level after the mic closed changes nothing', async () => {
    const m = await mount();
    act(() => {
      m.emit({ type: 'partial', committed: 'ghost.', tail: 'words' });
      m.emit({ type: 'final', text: 'ghost words' });
      m.emit({ type: 'level', value: 0.9 });
    });
    expect(m.onPartial).not.toHaveBeenCalled();
    expect(m.onFinal).not.toHaveBeenCalled();
    expect(m.result.current.level).toBe(0);
    expect(m.result.current.phase).toBe('idle');
  });

  it('live partials reach the box while listening', async () => {
    const m = await mount();
    await m.start();
    act(() => m.emit({ type: 'partial', committed: 'One.', tail: 'two' }));
    expect(m.onPartial).toHaveBeenCalledWith('One.', 'two');
  });
});

describe('a microphone that hears nothing says so', () => {
  // A muted microphone still opens and sends slices, every one of them silent: the strip used to say "Listening" over it.
  async function listen() {
    const mic = feedableMic();
    const m = await mount();
    await m.start();
    return { ...m, slices: (n: number, rms: number) => act(() => { for (let i = 0; i < n; i += 1) mic.feed!(new ArrayBuffer(3200), rms); }) };
  }

  it('three seconds of pure silence turns the strip to a warning and sound turns it back; a quiet room is not silence', async () => {
    const m = await listen();
    m.slices(29, 0);
    expect(m.result.current.micSilent).toBe(false);
    m.slices(1, 0);
    expect(m.result.current.micSilent).toBe(true);
    m.slices(1, 0.003);
    expect(m.result.current.micSilent).toBe(false);
    m.slices(20, 0);
    m.slices(1, 0.003); // a sound in the middle restarts the count
    m.slices(20, 0);
    expect(m.result.current.micSilent).toBe(false);
    m.slices(60, 0.001); // faint hiss
    expect(m.result.current.micSilent).toBe(false);
  });

  it.each([
    [0, 'no-sound'],
    [0.004, 'too-quiet'],
    [0.05, 'no-words'],
  ] as const)('an empty result after a loudest slice of %s says %s', async (rms, notice) => {
    const m = await listen();
    m.slices(10, rms);
    act(() => m.emit({ type: 'final', text: '' }));
    expect(m.result.current.notice).toBe(notice);
    expect(m.result.current.phase).toBe('idle');
  });

  it('words in the result raise no notice, a blank one does, and Dismiss clears it', async () => {
    const m = await listen();
    m.slices(10, 0.05);
    act(() => m.emit({ type: 'final', text: 'hello there' }));
    expect(m.result.current.notice).toBeNull();
    await m.start();
    act(() => m.emit({ type: 'final', text: ' ' }));
    expect(m.result.current.notice).toBe('no-sound');
    act(() => m.result.current.clearError());
    expect(m.result.current.notice).toBeNull();
  });
});
