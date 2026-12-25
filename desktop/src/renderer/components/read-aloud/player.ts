// Plays Read aloud's sound. Its own AudioContext, made at the click that starts a reading: the shared one
// (utils/sounds.ts, media-audio.ts) sleeps between uses, and Pause must hold its clock without touching theirs.
// Chunks are scheduled gapless, each starting where the last ends.
import type { ReadAloudPlayer, ReadAloudBuffer } from './store';

/** How long before the end a caller is told, so the next part can be fetched without a gap. */
const NEAR_END_S = 6;

export function createWebPlayer(): ReadAloudPlayer {
  let ctx: AudioContext | null = null;
  let nextAt = 0;
  let paused = false;
  const live = new Set<AudioBufferSourceNode>();
  const context = () => {
    if (!ctx || ctx.state === 'closed') {
      ctx = new AudioContext(); nextAt = 0;
      // Pause can be pressed while the voice is still loading, before there is a context to suspend.
      if (paused) void ctx.suspend().catch(() => {}); // benign: suspending a brand new context that the browser refuses is harmless
    }
    return ctx;
  };

  async function toBuffer(c: AudioContext, b: ReadAloudBuffer): Promise<AudioBuffer> {
    if (b.samples) {
      const buf = c.createBuffer(1, b.samples.length, b.sampleRate!);
      buf.copyToChannel(b.samples as Float32Array<ArrayBuffer>, 0);
      return buf;
    }
    const bin = atob(b.encoded!.base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return c.decodeAudioData(bytes.buffer);
  }

  return {
    async schedule(b, onEnd, onNearEnd) {
      const c = context();
      if (c.state === 'suspended' && !paused) void c.resume().catch(() => {}); // benign: resuming an audio context the browser refuses is harmless; the next tap resumes it
      const buf = await toBuffer(c, b);
      const src = c.createBufferSource();
      src.buffer = buf;
      src.connect(c.destination);
      const at = Math.max(nextAt, c.currentTime + 0.02);
      src.start(at);
      nextAt = at + buf.duration;
      live.add(src);
      src.onended = () => { live.delete(src); onEnd(); };
      if (!onNearEnd) return;
      if (nextAt - NEAR_END_S <= c.currentTime) { onNearEnd(); return; }
      // WHY a silent sound and not a timer: it runs on the audio clock, so Pause holds it and stop() cancels it.
      const mark = c.createBufferSource();
      mark.buffer = c.createBuffer(1, 1, c.sampleRate);
      mark.connect(c.destination);
      mark.start(nextAt - NEAR_END_S);
      live.add(mark);
      mark.onended = () => { live.delete(mark); onNearEnd(); };
    },
    prime() {
      // A wake-up must never stop a reading from starting: with no sound output at all, schedule() is where that shows.
      // benign: a browser that refuses (or has no AudioContext) is left for the next tap
      try { void context().resume().catch(() => {}); } catch {}
    },
    pause() { paused = true; void ctx?.suspend().catch(() => {}); }, // benign: pausing an audio context that is already closed is harmless
    resume() { paused = false; void ctx?.resume().catch(() => {}); }, // benign: resuming an audio context that is already closed is harmless
    stop() {
      paused = false;
      // onended must not fire the store's callbacks for a reading that was stopped: the store ignores them by readId, and closing drops the rest.
      for (const s of live) { s.onended = null; try { s.stop(); } catch { /* benign: already ended */ } }
      live.clear();
      const old = ctx; ctx = null; nextAt = 0;
      void old?.close().catch(() => {}); // benign: closing an old audio context; it may already be closed
    },
  };
}

