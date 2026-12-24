// The Read aloud player: Pause pressed while the voice is still loading holds the sound that arrives.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { createWebPlayer } from '../src/renderer/components/read-aloud/player';

afterEach(() => vi.unstubAllGlobals());

describe('pause before the first sound', () => {
  it('keeps the sound held when it arrives, until resume', async () => {
    let made: { state: string } | undefined;
    class Ctx {
      state = 'running'; currentTime = 0; destination = {};
      constructor() { made = this; }
      createBuffer() { return { duration: 1, copyToChannel() {} }; }
      createBufferSource() { return { connect() {}, start() {}, stop() {}, buffer: null, onended: null }; }
      suspend = async () => { this.state = 'suspended'; };
      resume = async () => { this.state = 'running'; };
      close = async () => { this.state = 'closed'; };
    }
    vi.stubGlobal('AudioContext', Ctx);
    const player = createWebPlayer();
    player.pause();
    await player.schedule({ samples: new Float32Array(4), sampleRate: 24000 }, () => {});
    expect(made!.state).toBe('suspended');
    player.resume();
    expect(made!.state).toBe('running');
  });
});

describe('priming in the tap', () => {
  it('makes and wakes the sound output before anything is awaited, and the sound that comes later uses it', async () => {
    const made: Array<{ resumed: number }> = [];
    class Ctx {
      state = 'suspended'; currentTime = 0; destination = {}; resumed = 0;
      constructor() { made.push(this); }
      createBuffer() { return { duration: 1, copyToChannel() {} }; }
      createBufferSource() { return { connect() {}, start() {}, stop() {}, buffer: null, onended: null }; }
      suspend = async () => {};
      resume = async () => { this.resumed++; this.state = 'running'; };
      close = async () => {};
    }
    vi.stubGlobal('AudioContext', Ctx);
    const player = createWebPlayer();
    player.prime!();
    expect(made).toHaveLength(1);
    expect(made[0].resumed).toBe(1);
    await player.schedule({ samples: new Float32Array(4), sampleRate: 24000 }, () => {});
    expect(made).toHaveLength(1);
  });
});


describe('nearly finished', () => {
  // Sources whose end the test fires by hand, as the audio clock would.
  function clocked(duration: number) {
    const sources: Array<{ at: number; onended: (() => void) | null; stopped: boolean; buffer: any }> = [];
    class Ctx {
      state = 'running'; currentTime = 0; sampleRate = 48000; destination = {};
      createBuffer(_c: number, length: number) { return { duration: length === 1 ? 1 / 48000 : duration, copyToChannel() {} }; }
      createBufferSource() {
        const s = { at: -1, onended: null as (() => void) | null, stopped: false, buffer: null as any, connect() {}, start(at: number) { this.at = at; }, stop() { this.stopped = true; } };
        sources.push(s); return s;
      }
      suspend = async () => {}; resume = async () => {}; close = async () => {};
    }
    vi.stubGlobal('AudioContext', Ctx);
    return sources;
  }
  const sound = { samples: new Float32Array(4), sampleRate: 24000 };

  it('is told a few seconds before the scheduled end, on the audio clock (so Pause holds it)', async () => {
    const sources = clocked(20);
    const near = vi.fn();
    await createWebPlayer().schedule(sound, () => {}, near);
    expect(near).not.toHaveBeenCalled();
    const marker = sources[1];
    expect(marker.at).toBeGreaterThan(12);
    expect(marker.at).toBeLessThan(18);
    marker.onended!();
    expect(near).toHaveBeenCalledTimes(1);
  });
  it('is told at once for a short piece', async () => {
    clocked(2);
    const near = vi.fn();
    await createWebPlayer().schedule(sound, () => {}, near);
    expect(near).toHaveBeenCalledTimes(1);
  });
  it('is never told after Stop', async () => {
    const sources = clocked(20);
    const near = vi.fn();
    const player = createWebPlayer();
    await player.schedule(sound, () => {}, near);
    player.stop();
    expect(sources[1].stopped).toBe(true);
    expect(sources[1].onended).toBeNull();
  });
});
