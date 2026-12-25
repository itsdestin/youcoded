// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// A stock chime starting while a longer custom file plays must not suspend the shared context mid-file.
const store = new Map<string, string>();
let state = 'running';
const resume = vi.fn(async () => { state = 'running'; });
const suspend = vi.fn(async () => { state = 'suspended'; });
class FakeCtx {
  currentTime = 0; destination = {};
  get state() { return state; }
  createGain() { return { connect() {}, gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} } }; }
  createOscillator() { return { type: '', frequency: { value: 0 }, connect() {}, start() {}, stop() {} }; }
  createBufferSource() { return { buffer: null, connect() {}, start() {}, onended: null }; }
  decodeAudioData = async () => ({ duration: 3 });
  resume = resume; suspend = suspend; close = vi.fn();
}

beforeEach(() => {
  state = 'running'; vi.resetModules(); vi.useFakeTimers();
  (globalThis as any).AudioContext = FakeCtx;
  resume.mockClear(); suspend.mockClear();
  vi.stubGlobal('fetch', async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) }));
  store.clear();
  vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, removeItem: (k: string) => { store.delete(k); } });
});
afterEach(() => { vi.useRealTimers(); });

describe('custom file vs stock chime sleep', () => {
  it('does not suspend the context 1.5 s after a stock chime while a 3 s custom file plays', async () => {
    const sounds = await import('../src/renderer/utils/sounds');
    sounds.setSelectedPresetId('ready', sounds.CUSTOM_SOUND_ID);
    sounds.setCustomSoundPath('ready', '/home/u/Sounds/long.mp3');
    sounds.playSound('ready');
    await vi.advanceTimersByTimeAsync(500);
    sounds.playSound('attention'); // stock preset, asks for sleep at +1.5 s
    await vi.advanceTimersByTimeAsync(1600); // t = 2.1 s, file still playing
    expect(suspend).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1500); // past the file's end
    expect(suspend).toHaveBeenCalledTimes(1);
  });
});

describe('a custom file that has gone', () => {
  it('plays the default chime instead of nothing', async () => {
    vi.stubGlobal('fetch', async () => { throw new TypeError('Failed to fetch'); });
    vi.stubGlobal('Audio', class { volume = 1; play = async () => { throw new Error('no supported source'); }; });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const chime = vi.spyOn(FakeCtx.prototype, 'createOscillator');
    const sounds = await import('../src/renderer/utils/sounds');
    sounds.setSelectedPresetId('attention', sounds.CUSTOM_SOUND_ID);
    sounds.setCustomSoundPath('attention', '/home/u/Sounds/moved.mp3');
    sounds.playSound('attention');
    await vi.advanceTimersByTimeAsync(100);
    expect(chime).toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
