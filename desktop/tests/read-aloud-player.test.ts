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
