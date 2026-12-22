// @vitest-environment jsdom
// This device's own voice (card 267, read-aloud tiers): the page's engine over speechSynthesis (computer, phone/tablet browser, iPhone Safari)
// and the host engine over the speech:* calls (Android today, iOS the same way). Fakes only.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const host = vi.hoisted(() => ({ has: false, calls: [] as Array<[string, any]>, answers: {} as Record<string, any> }));
vi.mock('../src/renderer/android-local-bridge', () => ({
  hasAndroidHost: () => host.has,
  invokeAndroidHost: async (type: string, payload?: unknown) => { host.calls.push([type, payload]); const a = host.answers[type]; if (a instanceof Error) throw a; return a; },
}));

import { createWebDeviceVoice, createDeviceVoice, splitForSpeech } from '../src/renderer/components/read-aloud/device-voice';

class FakeUtterance { text: string; voice: any = null; onstart: any; onend: any; onerror: any; lang = ''; rate = 1; constructor(t: string) { this.text = t; } }
function fakeSynth(voices: any[]) {
  const spoken: FakeUtterance[] = [];
  const synth = {
    spoken, cancelled: 0, listeners: [] as any[],
    getVoices: () => voices,
    speak: vi.fn((u: FakeUtterance) => { spoken.push(u); }),
    cancel: vi.fn(function (this: any) { this.cancelled++; spoken.length = 0; }),
    addEventListener: (_e: string, cb: any) => { synth.listeners.push(cb); }, removeEventListener: () => {},
  };
  (globalThis as any).speechSynthesis = synth; (globalThis as any).SpeechSynthesisUtterance = FakeUtterance;
  (window as any).speechSynthesis = synth; (window as any).SpeechSynthesisUtterance = FakeUtterance;
  return synth;
}
afterEach(() => { delete (globalThis as any).speechSynthesis; delete (window as any).speechSynthesis; host.has = false; host.calls = []; host.answers = {}; });

const ua = (v: string) => Object.defineProperty(navigator, 'userAgent', { value: v, configurable: true });
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const LINUX_CHROME = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
describe('the silent warm-up utterance (prime)', () => {
  it('is spoken only where the browser needs it (iPhone Safari), never on a Chrome/Electron page', () => {
    const synth = fakeSynth([]);
    ua(LINUX_CHROME); createWebDeviceVoice().prime();
    expect(synth.speak).not.toHaveBeenCalled();
    ua(IPHONE); createWebDeviceVoice().prime();
    expect(synth.speak).toHaveBeenCalledTimes(1);
  });
  it('is not cancelled by the reading that follows it straight away', async () => {
    const synth = fakeSynth([{ voiceURI: 'a', name: 'A', lang: 'en' }]);
    ua(IPHONE);
    const dv = createWebDeviceVoice(); dv.prime();
    (synth as any).speaking = true; // the silent utterance is still pending
    await dv.speak({ readId: 'r1', sentences: ['Hello.'], from: 0, voice: null });
    expect(synth.cancel).not.toHaveBeenCalled();
  });
});

describe('the page\'s own engine (speechSynthesis)', () => {
  it('lists the voices the engine has, by name and language', async () => {
    fakeSynth([{ voiceURI: 'uri-a', name: 'Alice', lang: 'en-US' }, { voiceURI: 'uri-b', name: 'Bob', lang: 'en-GB' }]);
    const s = await createWebDeviceVoice().status();
    expect(s).toEqual({ available: true, voices: [{ id: 'uri-a', name: 'Alice', lang: 'en-US' }, { id: 'uri-b', name: 'Bob', lang: 'en-GB' }] });
  });
  it('says plainly when there is no speech engine at all, and when the engine lists no voices', async () => {
    delete (window as any).speechSynthesis; delete (globalThis as any).speechSynthesis;
    expect(await createWebDeviceVoice().status()).toMatchObject({ available: false, reason: expect.stringMatching(/does not have a built-in voice/i) });
    fakeSynth([]);
    expect(await createWebDeviceVoice({ waitMs: 5 }).status()).toMatchObject({ available: false, reason: expect.stringMatching(/no voices installed/i) });
  });
  it('speaks one utterance per sentence from the sentence asked, with the chosen voice, and reports each start and the end', async () => {
    const synth = fakeSynth([{ voiceURI: 'uri-a', name: 'Alice', lang: 'en-US' }, { voiceURI: 'uri-b', name: 'Bob', lang: 'en-GB' }]);
    const v = createWebDeviceVoice(); const ev: any[] = []; v.onEvent((e) => ev.push(e));
    expect(await v.speak({ readId: 'r1', sentences: ['One.', 'Two.', 'Three.'], from: 1, voice: 'uri-b' })).toEqual({ ok: true });
    expect(synth.spoken.map((u) => u.text)).toEqual(['Two.', 'Three.']);
    expect(synth.spoken[0].voice.name).toBe('Bob');
    synth.spoken[0].onstart(); synth.spoken[0].onend(); synth.spoken[1].onstart(); synth.spoken[1].onend();
    expect(ev).toEqual([{ type: 'device-sentence', readId: 'r1', sentence: 1 }, { type: 'device-sentence', readId: 'r1', sentence: 2 }, { type: 'device-done', readId: 'r1' }]);
  });
  it('speaks every utterance at the requested speed (1.75 when none, held inside 0.5-3), and sends the app host the same as `rate`', async () => {
    const synth = fakeSynth([{ voiceURI: 'a', name: 'A', lang: 'en' }]);
    const v = createWebDeviceVoice();
    await v.speak({ readId: 'r1', sentences: ['One.', 'Two.'], from: 0, voice: null, speed: 1.5 });
    expect(synth.spoken.map((u) => u.rate)).toEqual([1.5, 1.5]);
    await v.speak({ readId: 'r2', sentences: ['One.'], from: 0, voice: null });
    expect(synth.spoken.map((u) => u.rate)).toEqual([1.75]);
    await v.speak({ readId: 'r3', sentences: ['One.'], from: 0, voice: null, speed: 50 });
    expect(synth.spoken.map((u) => u.rate)).toEqual([3]);
    host.has = true; host.answers['speech:speak'] = { ok: true };
    await createDeviceVoice().speak({ readId: 'r4', sentences: ['A.'], from: 0, voice: null, speed: 2 });
    expect(host.calls.at(-1)).toEqual(['speech:speak', { readId: 'r4', sentences: ['A.'], from: 0, voice: null, rate: 2 }]);
  });
  it('a voice the device no longer has falls back to its default instead of failing', async () => {
    const synth = fakeSynth([{ voiceURI: 'uri-a', name: 'Alice', lang: 'en-US' }]);
    await createWebDeviceVoice().speak({ readId: 'r1', sentences: ['One.'], from: 0, voice: 'gone' });
    expect(synth.spoken[0].voice).toBeNull();
  });
  it('Stop cancels the speech and reports nothing; a cancel the engine reports as an error is not an error', async () => {
    const synth = fakeSynth([{ voiceURI: 'a', name: 'A', lang: 'en' }]);
    const v = createWebDeviceVoice(); const ev: any[] = []; v.onEvent((e) => ev.push(e));
    await v.speak({ readId: 'r1', sentences: ['One.'], from: 0, voice: null });
    const u = synth.spoken[0];
    await v.stop('r1');
    expect(synth.cancel).toHaveBeenCalled();
    u.onerror({ error: 'canceled' }); u.onerror({ error: 'interrupted' }); u.onend();
    expect(ev).toEqual([]);
  });
  it('a real engine failure is reported once with plain words', async () => {
    const synth = fakeSynth([{ voiceURI: 'a', name: 'A', lang: 'en' }]);
    const v = createWebDeviceVoice(); const ev: any[] = []; v.onEvent((e) => ev.push(e));
    await v.speak({ readId: 'r1', sentences: ['One.', 'Two.'], from: 0, voice: null });
    synth.spoken[0].onerror({ error: 'synthesis-failed' });
    expect(ev).toEqual([{ type: 'device-error', readId: 'r1', message: expect.stringMatching(/stopped/i) }]);
  });
  it('a new reading replaces an old one, and the old one\'s late reports mean nothing', async () => {
    const synth = fakeSynth([{ voiceURI: 'a', name: 'A', lang: 'en' }]);
    const v = createWebDeviceVoice(); const ev: any[] = []; v.onEvent((e) => ev.push(e));
    await v.speak({ readId: 'r1', sentences: ['One.'], from: 0, voice: null });
    const old = synth.spoken[0];
    await v.speak({ readId: 'r2', sentences: ['New.'], from: 0, voice: null });
    old.onstart(); old.onend();
    expect(ev).toEqual([]);
  });
  it('cuts a very long sentence at spaces so no engine is handed more than it takes at once', () => {
    const parts = splitForSpeech('word '.repeat(200).trim(), 100);
    expect(parts.every((p) => p.length <= 100)).toBe(true);
    expect(parts.join(' ')).toBe('word '.repeat(200).trim());
  });
});

describe('the app\'s own engine (speech:* host calls: Android TextToSpeech, iOS AVSpeechSynthesizer)', () => {
  it('is chosen when the app host is there, and asks it for status, voices, speaking and stopping with the documented payloads', async () => {
    host.has = true;
    host.answers['speech:status'] = { available: true, voices: [{ id: 'en-us-x-1', name: 'English (US)', lang: 'en-US' }] };
    host.answers['speech:speak'] = { ok: true }; host.answers['speech:stop'] = { ok: true };
    const v = createDeviceVoice();
    expect(await v.status()).toEqual({ available: true, voices: [{ id: 'en-us-x-1', name: 'English (US)', lang: 'en-US' }] });
    expect(await v.speak({ readId: 'r1', sentences: ['A.'], from: 0, voice: 'en-us-x-1' })).toEqual({ ok: true });
    await v.stop('r1');
    expect(host.calls).toEqual([
      ['speech:status', undefined],
      ['speech:speak', { readId: 'r1', sentences: ['A.'], from: 0, voice: 'en-us-x-1', rate: 1.75 }],
      ['speech:stop', { readId: 'r1' }],
    ]);
  });
  it('a host that says it has no voice gives its reason, and a host that fails to speak gives the failure', async () => {
    host.has = true;
    host.answers['speech:status'] = { available: false, reason: 'This phone has no text-to-speech engine installed.' };
    expect(await createDeviceVoice().status()).toEqual({ available: false, reason: 'This phone has no text-to-speech engine installed.', voices: [] });
    host.answers['speech:speak'] = new Error('The phone\'s voice would not start.');
    expect(await createDeviceVoice().speak({ readId: 'r', sentences: ['A.'], from: 0, voice: null })).toEqual({ ok: false, error: 'The phone\'s voice would not start.' });
  });
  it('without the app host it is the page\'s engine', async () => {
    fakeSynth([{ voiceURI: 'a', name: 'A', lang: 'en' }]);
    expect((await createDeviceVoice().status()).available).toBe(true);
    expect(host.calls).toEqual([]);
  });
});
