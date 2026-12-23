// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { sentencesOf, speakableFromElement } from '../src/renderer/components/read-aloud/speakable';
import { createReadAloudStore, effectiveTier, type ReadAloudPlayer } from '../src/renderer/components/read-aloud/store';
import type { TtsBridge, TtsEvent, DeviceTtsEvent, TtsStatus, TtsSpeakResult, ReadAloudSettings, DeviceVoiceStatus } from '../src/shared/tts-types';
import type { DeviceVoice } from '../src/renderer/components/read-aloud/device-voice';

describe('what is read out of a message', () => {
  it('splits into sentences and keeps short ones together with their neighbours’ endings', () => {
    expect(sentencesOf('Hello there. How are you? Fine!')).toEqual(['Hello there.', 'How are you?', 'Fine!']);
  });
  it('does not split on decimals or abbreviations like e.g.', () => {
    expect(sentencesOf('It costs 3.50 dollars today.')).toEqual(['It costs 3.50 dollars today.']);
  });
  it('replaces a code block and a table with a short note, and drops nothing else', () => {
    const el = document.createElement('div');
    el.innerHTML = '<p>Run this.</p><pre><code>rm -rf x</code></pre><table><tr><td>a</td></tr></table><p>Done.</p>';
    expect(sentencesOf(speakableFromElement(el))).toEqual(['Run this.', 'Code skipped.', 'Table skipped.', 'Done.']);
  });
});

const prefs = (over: Partial<ReadAloudSettings> = {}): ReadAloudSettings => ({ mode: null, makerId: null, voice: null, deviceVoice: null, basicVoice: null, basicByLang: {}, speed: 1, ...over });
const status = (over: Partial<TtsStatus> = {}): TtsStatus => ({
  settings: prefs(), basic: { state: 'ready' }, basicLangs: null, defaultTier: 'basic',
  cloud: { ready: false, reason: 'No cloud voice is connected. Connect a Google, OpenAI or OpenRouter key in Cloud providers.' }, makers: [], ...over,
});

function setup(st: TtsStatus, speak?: (req: any) => Promise<TtsSpeakResult>, opts: { prefs?: Partial<ReadAloudSettings>; device?: DeviceVoiceStatus } = {}) {
  let handler: (e: TtsEvent | DeviceTtsEvent) => void = () => {};
  let deviceHandler: (e: DeviceTtsEvent) => void = () => {};
  const bridge: TtsBridge = {
    status: vi.fn(async () => st),
    download: vi.fn(async () => ({ ok: true })),
    cancelDownload: vi.fn(async () => ({ ok: true })),
    speak: vi.fn(speak ?? (async () => ({ ok: true as const, via: 'builtin' as const }))),
    stop: vi.fn(async () => ({ ok: true as const })),
    ack: vi.fn(),
    onEvent: (cb) => { handler = cb; return () => {}; },
  };
  const played: Array<{ onEnd: () => void; onNearEnd?: () => void }> = [];
  const player: ReadAloudPlayer = {
    schedule: vi.fn(async (_b, onEnd, onNearEnd) => { played.push({ onEnd, onNearEnd }); }),
    prime: vi.fn(), pause: vi.fn(), resume: vi.fn(), stop: vi.fn(),
  };
  const device: DeviceVoice = {
    status: vi.fn(async () => opts.device ?? { available: true, voices: [{ id: 'v1', name: 'Voice One', lang: 'en-US' }] }),
    speak: vi.fn(async () => ({ ok: true as const })),
    stop: vi.fn(async () => {}),
    prime: vi.fn(),
    onEvent: (cb) => { deviceHandler = cb; return () => {}; },
  };
  const store = createReadAloudStore({ bridge, player, device, prefs: { get: async () => prefs(opts.prefs) } });
  return { store, bridge, player, played, device, emit: (e: TtsEvent | DeviceTtsEvent) => handler(e), emitDevice: (e: DeviceTtsEvent) => deviceHandler(e) };
}

describe('the read-aloud store', () => {
  beforeEach(() => vi.useRealTimers());

  it('starts reading a message with the basic voice and shows it as reading', async () => {
    const t = setup(status());
    await t.store.start('m1', 'One. Two.');
    expect(t.store.get().phase).toBe('reading');
    expect(t.store.readingKey()).toBe('m1');
    expect(t.bridge.speak).toHaveBeenCalledWith(expect.objectContaining({ sentences: ['One.', 'Two.'], from: 0 }));
  });

  // A saved 'builtin' choice (a dropped voice) reads as the basic voice with speaker "1", never as a backend tier.
  it("a choice saved as 'builtin' (the dropped Kokoro) reads with the basic voice, not as a missing voice", async () => {
    const t = setup(status(), undefined, { prefs: { mode: 'builtin' as any, builtinVoice: 9 } as any });
    await t.store.start('m1', 'One.');
    const sent = (t.bridge.speak as any).mock.calls[0][0];
    expect(sent.tier).toBe('basic');
    expect(sent).not.toHaveProperty('builtinVoice');
  });
  it("a saved 'builtin' with the basic voice not downloaded gets the normal first-time offer for the basic voice (its size, then Download)", async () => {
    const t = setup(status({ basic: { state: 'needs-download', sizeMb: 64 } }), undefined, { prefs: { mode: 'builtin' as any } });
    await t.store.start('m1', 'One.');
    expect(t.store.get().phase).toBe('offer');
    expect(t.store.get().offer).toEqual({ engine: 'basic', lang: 'en', sizeMb: 64, instead: null });
    expect(t.bridge.speak).not.toHaveBeenCalled();
  });
  it('the tier a device reads with is never "builtin", whatever was saved', () => {
    for (const mode of [null, 'device', 'basic', 'cloud', 'builtin'] as any[]) for (const d of ['basic', 'device'] as const) expect(effectiveTier(mode, d)).not.toBe('builtin');
    expect(effectiveTier('builtin' as any, 'device')).toBe('basic');
  });
  it('asks first when the basic voice is not downloaded, and reads after the download', async () => {
    const t = setup(status({ basic: { state: 'needs-download', sizeMb: 65 } }), undefined, { prefs: { mode: 'basic' } });
    await t.store.start('m1', 'One.');
    expect(t.store.get().phase).toBe('offer');
    expect(t.store.get().offer).toEqual({ engine: 'basic', lang: 'en', sizeMb: 65, instead: null });
    expect(t.bridge.speak).not.toHaveBeenCalled();
    await t.store.download();
    expect(t.bridge.download).toHaveBeenCalled();
    expect(t.bridge.speak).toHaveBeenCalled();
    expect(t.store.get().phase).toBe('reading');
  });

  it('Cancel on the download card stops the download itself and reads nothing', async () => {
    const t = setup(status({ basic: { state: 'needs-download', sizeMb: 65 } }));
    let done!: (r: { ok: boolean }) => void;
    (t.bridge.download as any).mockImplementation(() => new Promise((res) => { done = res; }));
    await t.store.start('m1', 'One.');
    const running = t.store.download();
    t.store.cancelDownload();
    done({ ok: true }); await running;
    expect(t.bridge.cancelDownload).toHaveBeenCalledWith('en');
    expect(t.store.get().phase).toBe('idle');
    expect(t.bridge.speak).not.toHaveBeenCalled();
  });

  it('Not now drops the offer and reads nothing', async () => {
    const t = setup(status({ basic: { state: 'needs-download', sizeMb: 65 } }));
    await t.store.start('m1', 'One.');
    t.store.dismissOffer();
    expect(t.store.get().phase).toBe('idle');
  });

  it('reading another message stops the first: one reading at a time', async () => {
    const t = setup(status());
    await t.store.start('m1', 'One.');
    await t.store.start('m2', 'Two.');
    expect(t.store.readingKey()).toBe('m2');
    expect(t.bridge.stop).toHaveBeenCalledTimes(1);
  });

  it('pause stops the sound and play carries on; Stop returns to idle', async () => {
    const t = setup(status());
    await t.store.start('m1', 'One.');
    t.store.toggle();
    expect(t.store.get().playing).toBe(false);
    expect(t.player.pause).toHaveBeenCalled();
    t.store.toggle();
    expect(t.store.get().playing).toBe(true);
    expect(t.player.resume).toHaveBeenCalled();
    await t.store.stop();
    expect(t.store.get().phase).toBe('idle');
  });

  it('built-in sound arrives in chunks, each acknowledged when played, and the reading ends after the last', async () => {
    const t = setup(status());
    await t.store.start('m1', 'One. Two.');
    const id = (t.bridge.speak as any).mock.calls[0][0].readId;
    t.emit({ type: 'chunk', readId: id, seq: 0, sentence: 0, sampleRate: 22050, samples: new Float32Array(4).buffer });
    t.emit({ type: 'chunk', readId: id, seq: 1, sentence: 1, sampleRate: 22050, samples: new Float32Array(4).buffer });
    t.emit({ type: 'done', readId: id });
    await vi.waitFor(() => expect(t.played).toHaveLength(2));
    t.played[0].onEnd();
    expect(t.bridge.ack).toHaveBeenCalledWith(id, 0);
    expect(t.store.get().phase).toBe('reading');
    t.played[1].onEnd();
    expect(t.store.get().phase).toBe('idle');
  });

  it('asking again while the voice is already downloading shows that download and reads when it is done', async () => {
    const t = setup(status({ basic: { state: 'downloading', percent: 30 } }), undefined, { prefs: { mode: 'basic' } });
    let done!: () => void;
    (t.bridge.download as any).mockImplementation(() => new Promise((res) => { done = () => res({ ok: true }); }));
    const started = t.store.start('m1', 'One.');
    await vi.waitFor(() => expect(t.bridge.download).toHaveBeenCalledWith('en'));
    expect(t.store.get().phase).toBe('downloading');
    t.emit({ type: 'readiness', lang: 'en', state: { state: 'downloading', percent: 60 } });
    expect(t.store.get().percent).toBe(60);
    done(); await started;
    expect(t.store.get().phase).toBe('reading');
  });

  it('a request that never comes back ends with a notice, not a chip stuck on Reading', async () => {
    const lost = async (): Promise<TtsSpeakResult> => { throw new Error('the connection to your computer timed out'); };
    for (const over of [{}, { prefs: { mode: 'cloud' as const } }]) {
      const t = setup(status({ cloud: { ready: true } as any }), lost, over);
      await t.store.start('m1', 'One.');
      await vi.waitFor(() => expect(t.store.get().phase).toBe('failed'));
      expect(t.store.get().error).toContain('timed out');
      expect(t.bridge.speak).toHaveBeenCalledTimes(1); // a paid part is never sent again by itself
    }
  });

  it('events from an older reading are ignored', async () => {
    const t = setup(status());
    await t.store.start('m1', 'One.');
    t.emit({ type: 'chunk', readId: 'someone-else', seq: 0, sentence: 0, sampleRate: 22050, samples: new Float32Array(4).buffer });
    await Promise.resolve();
    expect(t.played).toHaveLength(0);
  });

  it('lets go of the woken sound output when nothing is going to be read', async () => {
    for (const st of [status({ basic: { state: 'needs-download', sizeMb: 64 } }), status({ basic: { state: 'unavailable', reason: 'no' } }), status({ defaultTier: 'device' })]) {
      const t = setup(st, undefined, st.defaultTier === 'device' ? { prefs: { mode: 'cloud' } } : {});
      await t.store.start('m1', 'One.');
      expect(t.store.get().phase).not.toBe('reading');
      expect((t.player.stop as any).mock.invocationCallOrder.at(-1)).toBeGreaterThan((t.player.prime as any).mock.invocationCallOrder.at(-1));
    }
  });

  it('wakes the sound output inside the tap, after ending the reading before it and before anything is awaited', async () => {
    const t = setup(status());
    const first = t.store.start('m1', 'One.');
    expect(t.player.prime).toHaveBeenCalledTimes(1);
    await first;
    const second = t.store.start('m2', 'Two.');
    expect(t.player.prime).toHaveBeenCalledTimes(2);
    expect((t.player.prime as any).mock.invocationCallOrder[1]).toBeGreaterThan((t.player.stop as any).mock.invocationCallOrder.at(-1));
    await second;
  });

  it('a free voice that stops once carries on from the sentence being heard, without a notice', async () => {
    const t = setup(status());
    await t.store.start('m1', 'One. Two. Three.');
    const sent = () => (t.bridge.speak as any).mock.calls.map((c: any) => c[0]);
    const id = sent()[0].readId;
    for (const n of [0, 1]) t.emit({ type: 'chunk', readId: id, seq: n, sentence: n, sampleRate: 22050, samples: new Float32Array(4).buffer });
    await vi.waitFor(() => expect(t.played).toHaveLength(2));
    t.played[0].onEnd(); // "One." was heard; "Two." was playing
    t.emit({ type: 'error', readId: id, message: 'The voice stopped.' });
    expect(t.store.get().phase).toBe('reading');
    expect(sent()[1]).toMatchObject({ from: 1 });
    expect(sent()[1].readId).not.toBe(id);
  });

  it('a voice that stops twice shows the reason and stops', async () => {
    const t = setup(status());
    await t.store.start('m1', 'One.');
    const sent = () => (t.bridge.speak as any).mock.calls.map((c: any) => c[0]);
    t.emit({ type: 'error', readId: sent()[0].readId, message: 'The voice stopped.' });
    t.emit({ type: 'error', readId: sent()[1].readId, message: 'The voice stopped.' });
    expect(t.store.get().phase).toBe('failed');
    expect(t.store.get().error).toBe('The voice stopped.');
  });

  it('a cloud reading asks group by group and plays each answer until the last', async () => {
    const answers: TtsSpeakResult[] = [
      { ok: true, via: 'cloud', audio: { mime: 'audio/wav', base64: 'AAAA' }, from: 0, to: 0, done: false, voiceLabel: 'Kore' },
      { ok: true, via: 'cloud', audio: { mime: 'audio/wav', base64: 'AAAA' }, from: 1, to: 1, done: true, voiceLabel: 'Kore' },
    ];
    const t = setup(status({ cloud: { ready: true, makerLabel: 'x', service: 'Google', voice: 'Kore' } }), async () => answers.shift()!, { prefs: { mode: 'cloud' } });
    await t.store.start('m1', 'One. Two.', 's1');
    await vi.waitFor(() => expect(t.played).toHaveLength(1));
    // the next part is not asked for (not paid for) until the one playing is nearly finished
    await Promise.resolve(); await Promise.resolve();
    expect(t.bridge.speak).toHaveBeenCalledTimes(1);
    t.played[0].onNearEnd!();
    await vi.waitFor(() => expect(t.played).toHaveLength(2));
    expect((t.bridge.speak as any).mock.calls.map((c: any) => c[0].from)).toEqual([0, 1]);
    expect((t.bridge.speak as any).mock.calls.map((c: any) => c[0].tier)).toEqual(['cloud', 'cloud']); // every paid part says it is paid
    t.played[0].onEnd(); t.played[1].onEnd();
    expect(t.store.get().phase).toBe('idle');
  });

  it('a next cloud part that fails waits for the one playing to be heard before saying so', async () => {
    const answers: TtsSpeakResult[] = [
      { ok: true, via: 'cloud', audio: { mime: 'audio/wav', base64: 'AAAA' }, from: 0, to: 0, done: false, voiceLabel: 'Kore' },
      { ok: false, error: 'Google is busy.', kind: 'failed' },
    ];
    const t = setup(status({ cloud: { ready: true, makerLabel: 'x', service: 'Google', voice: 'Kore' } }), async () => answers.shift()!, { prefs: { mode: 'cloud' } });
    await t.store.start('m1', 'One. Two.', 's1');
    await vi.waitFor(() => expect(t.played).toHaveLength(1));
    t.played[0].onNearEnd!();
    await vi.waitFor(() => expect(t.bridge.speak).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 0));
    expect(t.store.get().phase).toBe('reading');
    t.played[0].onEnd();
    await vi.waitFor(() => expect(t.store.get().phase).toBe('failed'));
    expect(t.store.get().error).toBe('Google is busy.');
  });

  it('Try again after a failed cloud part asks only for what was not heard', async () => {
    const part = (n: number): TtsSpeakResult => ({ ok: true, via: 'cloud', audio: { mime: 'audio/wav', base64: 'AAAA' }, from: n, to: n, done: false, voiceLabel: 'Kore' });
    const failure: TtsSpeakResult = { ok: false, error: 'Google is busy.', kind: 'failed' };
    const answers = [part(0), failure, part(0), failure, part(0), part(0)];
    const t = setup(status({ cloud: { ready: true, makerLabel: 'x', service: 'Google', voice: 'Kore' } }), async () => answers.shift()!, { prefs: { mode: 'cloud' } });
    const sent = () => (t.bridge.speak as any).mock.calls.map((c: any) => c[0].sentences);
    const hearOneThenFail = async (n: number) => {
      await vi.waitFor(() => expect(t.played).toHaveLength(n));
      t.played[n - 1].onNearEnd!(); t.played[n - 1].onEnd();
      await vi.waitFor(() => expect(t.store.get().phase).toBe('failed'));
    };
    await t.store.start('m1', 'One. Two. Three.', 's1');
    await hearOneThenFail(1);
    await t.store.retry();
    await hearOneThenFail(2);
    expect(sent().at(-1)).toEqual(['Two.', 'Three.']);
    await t.store.retry();
    await vi.waitFor(() => expect(t.played).toHaveLength(3));
    expect(sent().at(-1)).toEqual(['Three.']);
    await t.store.start('m1', 'One. Two. Three.', 's1'); // asked for afresh from the menu: the whole message
    expect(sent().at(-1)).toEqual(['One.', 'Two.', 'Three.']);
  });

  it('a cloud voice that is not connected says so instead of reading', async () => {
    const t = setup(status(), undefined, { prefs: { mode: 'cloud' } });
    await t.store.start('m1', 'One.');
    expect(t.store.get().phase).toBe('failed');
    expect(t.store.get().error).toContain('No cloud voice is connected');
    expect(t.bridge.speak).not.toHaveBeenCalled();
  });

  it('the basic voice is asked for by name, with the speaker chosen on this device', async () => {
    const t = setup(status(), undefined, { prefs: { mode: 'basic', basicVoice: '5' } });
    await t.store.start('m1', 'One.');
    expect((t.bridge.speak as any).mock.calls[0][0]).toMatchObject({ tier: 'basic', basicVoice: '5' });
  });

  it('a device that never chose reads with the YouCoded basic voice on a Linux computer, its own voice on any other computer, and its own voice anywhere the built-in voices cannot run', async () => {
    const onLinux = setup(status());
    await onLinux.store.start('m1', 'One.');
    expect((onLinux.bridge.speak as any).mock.calls[0][0].tier).toBe('basic');
    expect(onLinux.device.speak).not.toHaveBeenCalled();
    const onWindows = setup(status({ defaultTier: 'device' }));
    await onWindows.store.start('m1', 'One.');
    expect(onWindows.bridge.speak).not.toHaveBeenCalled();
    expect(onWindows.device.speak).toHaveBeenCalled();
    const onPhone = setup(status({ basic: null, defaultTier: 'device' }));
    await onPhone.store.start('m1', 'One.');
    expect(onPhone.bridge.speak).not.toHaveBeenCalled();
    expect(onPhone.device.speak).toHaveBeenCalledWith(expect.objectContaining({ sentences: ['One.'], from: 0, voice: null }));
  });

  it('a saved basic voice on a device that cannot run it (the Android app) says so and never switches to the device voice behind the user\'s back', async () => {
    const t = setup(status({ basic: null }), undefined, { prefs: { mode: 'basic' } });
    await t.store.start('m1', 'One.');
    expect(t.store.get().phase).toBe('failed');
    expect(t.store.get().error).toContain("basic voice isn't available on this device");
    expect(t.store.get().error).toContain('Settings');
    expect(t.device.speak).not.toHaveBeenCalled();
    expect(t.bridge.speak).not.toHaveBeenCalled();
  });

  it('a saved "device" choice on a device that now has no voices shows the reason and points to the voice setting, and does not fall to another voice', async () => {
    const none: DeviceVoiceStatus = { available: false, reason: 'This device has no voices installed.', voices: [] };
    const t = setup(status(), undefined, { prefs: { mode: 'device' }, device: none });
    await t.store.start('m1', 'One.');
    expect(t.store.get().phase).toBe('failed');
    expect(t.store.get().error).toContain('This device has no voices installed.');
    expect(t.store.get().error).toContain('Settings');
    expect(t.bridge.speak).not.toHaveBeenCalled();
  });

  it('a saved basic voice whose voice cannot run here shows its reason and never switches', async () => {
    const t = setup(status({ basic: { state: 'unavailable', reason: 'The speech engine is missing.' } }), undefined, { prefs: { mode: 'basic' } });
    await t.store.start('m1', 'One.');
    expect(t.store.get().error).toContain('The speech engine is missing.');
    expect(t.device.speak).not.toHaveBeenCalled();
  });

  describe('this device\'s own voice', () => {
    it('speaks through the device engine with the voice chosen here, never touching the backend or the cloud', async () => {
      const t = setup(status(), undefined, { prefs: { mode: 'device', deviceVoice: 'v1' } });
      await t.store.start('m1', 'One. Two.', 's1');
      expect(t.store.get().phase).toBe('reading');
      expect(t.device.speak).toHaveBeenCalledWith(expect.objectContaining({ sentences: ['One.', 'Two.'], from: 0, voice: 'v1' }));
      expect(t.bridge.speak).not.toHaveBeenCalled();
      expect(t.bridge.status).not.toHaveBeenCalled(); // a device voice needs nothing from the computer
    });
    it('pause stops the device voice and play resumes from the sentence it was on; Stop never calls the backend', async () => {
      const t = setup(status(), undefined, { prefs: { mode: 'device' } });
      await t.store.start('m1', 'One. Two. Three.');
      const id = (t.device.speak as any).mock.calls[0][0].readId;
      t.emitDevice({ type: 'device-sentence', readId: id, sentence: 1 });
      t.store.toggle();
      expect(t.device.stop).toHaveBeenCalledWith(id);
      expect(t.store.get().playing).toBe(false);
      t.store.toggle();
      await vi.waitFor(() => expect((t.device.speak as any).mock.calls[1][0].from).toBe(1));
      await t.store.stop();
      expect(t.store.get().phase).toBe('idle');
      expect(t.bridge.stop).not.toHaveBeenCalled();
    });
    it('the host app\'s own events (pushed through the bridge) drive it too, and done ends the reading', async () => {
      const t = setup(status(), undefined, { prefs: { mode: 'device' } });
      await t.store.start('m1', 'One. Two.');
      const id = (t.device.speak as any).mock.calls[0][0].readId;
      t.emit({ type: 'device-sentence', readId: id, sentence: 1 });
      t.emit({ type: 'device-done', readId: id });
      expect(t.store.get().phase).toBe('idle');
    });
    it('events of an older reading are ignored, and an error shows its words', async () => {
      const t = setup(status(), undefined, { prefs: { mode: 'device' } });
      await t.store.start('m1', 'One.');
      t.emitDevice({ type: 'device-done', readId: 'old' });
      expect(t.store.get().phase).toBe('reading');
      const id = (t.device.speak as any).mock.calls[0][0].readId;
      t.emitDevice({ type: 'device-error', readId: id, message: 'The voice stopped.' });
      // Tried once more by itself; a second stop is shown.
      const again = (t.device.speak as any).mock.calls[1][0].readId;
      t.emitDevice({ type: 'device-error', readId: again, message: 'The voice stopped.' });
      expect(t.store.get().phase).toBe('failed');
      expect(t.store.get().error).toBe('The voice stopped.');
    });
    it('says plainly when the device has no voice, and does not start', async () => {
      const t = setup(status(), undefined, { prefs: { mode: 'device' }, device: { available: false, reason: 'This device has no voices installed.', voices: [] } });
      await t.store.start('m1', 'One.');
      expect(t.store.get().phase).toBe('failed');
      expect(t.store.get().error).toBe('This device has no voices installed. You can choose another voice in Settings.');
      expect(t.device.speak).not.toHaveBeenCalled();
    });
    it('is primed at the click (before anything is awaited) so a phone browser lets it speak', async () => {
      const t = setup(status(), undefined, { prefs: { mode: 'device' } });
      const p = t.store.start('m1', 'One.');
      expect(t.device.prime).toHaveBeenCalledTimes(1); // synchronously, inside the click
      await p;
    });
    it('reading another message with another voice kind stops the device voice first: one reading at a time', async () => {
      const t = setup(status(), undefined, { prefs: { mode: 'device' } });
      await t.store.start('m1', 'One.');
      await t.store.start('m2', 'Two.');
      expect(t.device.stop).toHaveBeenCalledTimes(1);
      expect(t.store.readingKey()).toBe('m2');
    });
  });

  it('stopping when the chat changes ends the reading', async () => {
    const t = setup(status());
    await t.store.start('m1', 'One.', 's1');
    t.store.onChatHidden('other-chat');
    expect(t.store.get().phase).toBe('reading');
    t.store.onChatHidden('s1');
    await vi.waitFor(() => expect(t.store.get().phase).toBe('idle'));
  });

  it('hiding the chat a first-time card belongs to takes the card away', async () => {
    const t = setup(status({ basic: { state: 'needs-download', sizeMb: 65 } }), undefined, { prefs: { mode: 'basic' } });
    await t.store.start('m1', 'One.', 's1');
    expect(t.store.get().phase).toBe('offer');
    t.store.onChatHidden('s1');
    await vi.waitFor(() => expect(t.store.get().phase).toBe('idle'));
  });

  it('every request carries the chat the message belongs to', async () => {
    const t = setup(status());
    await t.store.start('m1', 'One.', 's1');
    expect((t.bridge.speak as any).mock.calls[0][0].sessionId).toBe('s1');
  });

  it('the reading\'s sound is let go when it ends', async () => {
    const t = setup(status());
    await t.store.start('m1', 'One.', 's1');
    const id = (t.bridge.speak as any).mock.calls[0][0].readId;
    t.emit({ type: 'chunk', readId: id, seq: 0, sentence: 0, sampleRate: 22050, samples: new Float32Array(4).buffer });
    t.emit({ type: 'done', readId: id });
    await vi.waitFor(() => expect(t.played).toHaveLength(1));
    (t.player.stop as any).mockClear();
    t.played[0].onEnd();
    expect(t.player.stop).toHaveBeenCalled();
  });
});

describe('a basic-voice reading is never ended by the device engine (owner run, Linux without speech voices)', () => {
  const noVoices: DeviceVoiceStatus = { available: false, reason: 'This device has no voices installed.', voices: [] };
  it('plays with the built-in voice after the first-time download even though the device engine has no voices', async () => {
    const t = setup(status({ basic: { state: 'needs-download', sizeMb: 104 } }), undefined, { prefs: { mode: 'basic' }, device: noVoices });
    await t.store.start('m1', 'One.');
    await t.store.download();
    expect(t.store.get().phase).toBe('reading');
    expect(t.bridge.speak).toHaveBeenCalledWith(expect.objectContaining({ tier: 'basic' }));
    expect(t.device.status).not.toHaveBeenCalled();
  });
  it('ignores a device-engine failure that arrives during a Built-in reading', async () => {
    const t = setup(status(), undefined, { prefs: { mode: 'basic' }, device: noVoices });
    await t.store.start('m1', 'One.');
    const id = (t.bridge.speak as any).mock.calls[0][0].readId;
    t.emitDevice({ type: 'device-error', readId: id, message: "This device's voice stopped." });
    t.emit({ type: 'device-error', readId: id, message: "This device's voice stopped." } as any);
    expect(t.store.get().phase).toBe('reading');
  });
  it('warms the device engine only when the device voice may be the one used (not once a Built-in or Cloud choice is known)', async () => {
    const t = setup(status(), undefined, { prefs: { mode: 'basic' }, device: noVoices });
    await t.store.start('m1', 'One.');
    await t.store.start('m2', 'Two.');
    expect(t.device.prime).toHaveBeenCalledTimes(1); // only the very first tap, before the choice is known
  });
  it('a device-engine event is ignored on a Cloud reading too', async () => {
    const t = setup(status({ cloud: { ready: true, makerLabel: 'G', service: 'Google', voice: 'Kore' } }), async () => ({ ok: true as const, via: 'cloud' as const, audio: { mime: 'audio/wav', base64: 'AAAA' }, from: 0, to: 0, done: false, voiceLabel: 'Kore' }), { prefs: { mode: 'cloud' } });
    await t.store.start('m1', 'One.');
    const id = (t.bridge.speak as any).mock.calls[0][0].readId;
    t.emitDevice({ type: 'device-done', readId: id });
    expect(t.store.get().phase).toBe('reading');
  });
});

// The YouCoded basic voice, and the setting card's per-voice sample (a voice that is not saved).
describe('the YouCoded basic voice and voice samples', () => {
  it('reads with the basic voice and the saved speaker when basic is chosen', async () => {
    const t = setup(status(), undefined, { prefs: { mode: 'basic', basicVoice: '6' } });
    await t.store.start('m1', 'One.');
    expect((t.bridge.speak as any).mock.calls[0][0]).toMatchObject({ tier: 'basic', basicVoice: '6' });
    expect((t.bridge.speak as any).mock.calls[0][0]).not.toHaveProperty('builtinVoice'); // the dropped Kokoro speaker is never sent
  });
  it('asks first when the basic voice is not downloaded, names its small size, and downloads it', async () => {
    const t = setup(status({ basic: { state: 'needs-download', sizeMb: 64 } }), undefined, { prefs: { mode: 'basic' } });
    await t.store.start('m1', 'One.');
    expect(t.store.get().phase).toBe('offer');
    expect(t.store.get().offer).toEqual({ engine: 'basic', lang: 'en', sizeMb: 64, instead: null });
    await t.store.download();
    expect(t.bridge.download).toHaveBeenCalledWith('en');
    expect((t.bridge.speak as any).mock.calls[0][0].tier).toBe('basic');
  });
  it('a saved "basic" on a device that cannot run it says so and never switches voice behind the user\'s back', async () => {
    const t = setup(status({ basic: null, defaultTier: 'device' }), undefined, { prefs: { mode: 'basic' } });
    await t.store.start('m1', 'One.');
    expect(t.store.get().phase).toBe('failed');
    expect(t.store.get().error).toContain('basic voice');
    expect(t.store.get().error).toContain('Settings');
    expect(t.device.speak).not.toHaveBeenCalled(); expect(t.bridge.speak).not.toHaveBeenCalled();
  });
  it('a sample reads with the voice it was asked for, whatever is saved, and saves nothing', async () => {
    const t = setup(status(), undefined, { prefs: { mode: 'device' } });
    await t.store.start('sample', 'Hi.', null, { mode: 'basic', basicVoice: '7' });
    expect((t.bridge.speak as any).mock.calls[0][0]).toMatchObject({ tier: 'basic', basicVoice: '7' });
    expect(t.device.speak).not.toHaveBeenCalled();
  });
  it('playing another voice\'s sample stops the first one', async () => {
    const t = setup(status());
    await t.store.start('sample', 'Hi.', null, { mode: 'basic', basicVoice: '1' });
    const first = (t.bridge.speak as any).mock.calls[0][0].readId;
    await t.store.start('sample', 'Hi.', null, { mode: 'basic', basicVoice: '3' });
    expect(t.bridge.stop).toHaveBeenCalledWith(first);
    expect((t.bridge.speak as any).mock.calls[1][0]).toMatchObject({ tier: 'basic', basicVoice: '3' });
  });
});

// Talking speed is saved per device and goes with every reading, samples included.
describe('talking speed', () => {
  it('reads every kind of voice at the saved speed (1 when never set), samples too', async () => {
    const t = setup(status(), undefined, { prefs: { mode: 'basic', speed: 1.8 } });
    await t.store.start('m1', 'One.');
    expect((t.bridge.speak as any).mock.calls[0][0]).toMatchObject({ tier: 'basic', speed: 1.8 });
    await t.store.start('sample', 'Hi.', null, { mode: 'basic', basicVoice: '3' });
    expect((t.bridge.speak as any).mock.calls[1][0]).toMatchObject({ tier: 'basic', speed: 1.8 });
    const d = setup(status(), undefined, { prefs: { mode: 'device', speed: 2.5 } });
    await d.store.start('m1', 'One.');
    expect((d.device.speak as any).mock.calls[0][0]).toMatchObject({ speed: 2.5 });
    const n = setup(status(), undefined, { prefs: { mode: 'basic' } });
    await n.store.start('m1', 'One.');
    expect((n.bridge.speak as any).mock.calls[0][0]).toMatchObject({ speed: 1 });
  });
  it('a stray saved value is held inside 0.5-3 before it is sent', async () => {
    const t = setup(status(), undefined, { prefs: { mode: 'basic', speed: 99 } });
    await t.store.start('m1', 'One.');
    expect((t.bridge.speak as any).mock.calls[0][0]).toMatchObject({ speed: 3 });
  });
});

describe('a message in another language (picked automatically)', () => {
  const ES = 'He revisado tu presupuesto y encontré tres gastos que puedes recortar este mes. ¿Quieres que te prepare una lista?';
  const langs = (es: any) => status({ basicLangs: { en: { state: 'ready' }, es } });
  const sent = (t: ReturnType<typeof setup>) => (t.bridge.speak as any).mock.calls[0][0];

  it('is read by that language\'s voice: the one last chosen for it, else its first', async () => {
    const a = setup(langs({ state: 'ready' })); await a.store.start('m', ES);
    expect(sent(a)).toMatchObject({ basicVoice: 'es/sofia', sentences: [ES.split(' ¿')[0], '¿Quieres que te prepare una lista?'] });
    const b = setup(langs({ state: 'ready' }), undefined, { prefs: { basicVoice: '3', basicByLang: { en: '3', es: 'es/mateo' } } }); await b.store.start('m', ES);
    expect(sent(b).basicVoice).toBe('es/mateo');
  });
  it('an English message keeps its English voice when a Spanish one is the chosen voice', async () => {
    const t = setup(langs({ state: 'ready' }), undefined, { prefs: { basicVoice: 'es/pablo', basicByLang: { en: '3', es: 'es/pablo' } } });
    await t.store.start('m', 'I went through the budget and found three things that you can cut this month.');
    expect(sent(t).basicVoice).toBe('3');
  });
  it('says the skipped-code note in the voice\'s language', async () => {
    const t = setup(langs({ state: 'ready' })); await t.store.start('m', `${ES}\nCode skipped.`);
    expect(sent(t).sentences.at(-1)).toBe('Código omitido.');
  });
  it('offers only that language when it is not downloaded, and downloads it', async () => {
    const t = setup(langs({ state: 'needs-download', sizeMb: 20 })); await t.store.start('m', ES);
    expect(t.store.get().offer).toEqual({ engine: 'basic', lang: 'es', sizeMb: 20, instead: '1' });
    expect(t.bridge.speak).not.toHaveBeenCalled();
    await t.store.download();
    expect(t.bridge.download).toHaveBeenCalledWith('es');
    expect(sent(t).basicVoice).toBe('es/sofia');
  });
  it('a wrong guess has a way out: the person\'s own voice reads it, and nothing is downloaded', async () => {
    const t = setup(langs({ state: 'needs-download', sizeMb: 20 })); await t.store.start('m', `${ES}\nCode skipped.`);
    await t.store.readWithOwnVoice();
    expect(sent(t)).toMatchObject({ basicVoice: '1' });
    expect(sent(t).sentences.at(-1)).toBe('Code skipped.');
    expect(t.bridge.download).not.toHaveBeenCalled();
  });
  it('a download that ends after another message asked for another language starts nothing in its place', async () => {
    const t = setup(status({ basicLangs: { en: { state: 'ready' }, es: { state: 'needs-download', sizeMb: 20 }, fr: { state: 'needs-download', sizeMb: 20 } } }));
    const ends: Array<() => void> = [];
    (t.bridge.download as any).mockImplementation(() => new Promise((r) => ends.push(() => r({ ok: true }))));
    await t.store.start('m1', ES); const first = t.store.download();
    await t.store.start('m2', "J'ai vérifié ton budget et j'ai trouvé trois dépenses que tu peux réduire ce mois-ci."); const second = t.store.download();
    ends[0](); await first;
    expect(t.bridge.speak).not.toHaveBeenCalled();
    expect(t.store.get()).toMatchObject({ phase: 'downloading', key: 'm2' });
    ends[1](); await second;
    expect(sent(t)).toMatchObject({ basicVoice: 'fr/juliette' });
  });
  it('a sample is always the voice that was pressed', async () => {
    const t = setup(langs({ state: 'ready' })); await t.store.start('s', ES, null, { mode: 'basic', basicVoice: '5' });
    expect(sent(t).basicVoice).toBe('5');
  });
});
