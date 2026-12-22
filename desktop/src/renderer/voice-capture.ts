// The microphone itself, DESKTOP ONLY: probe() (could this computer listen?) and open()
// (100 ms slices of sound plus loudness). No React, engine or Node APIs: web page only.
// Design: docs/archive/specs/2026-09-05-voice-prompting-technical-design.md ("Renderer").

export type MicAccess = 'granted' | 'denied' | 'not-determined' | 'unknown';

export interface MicProbe {
  hasAudioInput: boolean;
  access: MicAccess;
}

/** How long the mic stays open after release, so sound still in the browser's pipeline arrives. */
const RUN_OUT_MS = 200;

/** How long to wait for the worklet's part-filled bucket; it answers in ~3 ms or never. */
const FLUSH_REPLY_MS = 60;

/** No slice for this long means the mic is gone (a quiet room still sends slices), e.g. a
*  headset switching off. Wall clock, so a throttled background timer cannot false-alarm. */
const STALL_MS = 4_000;
const STALL_CHECK_MS = 1_000;

export interface CaptureHandle {
  close: () => void;
  /** Close, but let the last words out first. */
  finish: () => Promise<void>;
}

/** One 100 ms slice of sound: the raw samples, and how loud that slice was (0..1). */
export type ChunkHandler = (chunk: ArrayBuffer, rms: number) => void;

/** Called at most once if the mic stops on its own (already closed by then); never after
*  `close()` or `finish()`. */
export type LostHandler = () => void;

// The audio worklet's source. A string served from a Blob URL, not a file: resolving a file
// URL inside a packaged app (asar, file://, chunk names) breaks only when installed.
// Slice and loudness go in ONE message: main needs the loudness with its own audio.
const WORKLET_SOURCE = `
class YouCodedVoiceCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    // A tenth of a second's worth of samples. Derived from the REAL sample rate
    // rather than hardcoded at 1600, because a browser is allowed to ignore the
    // 16 kHz hint the page asked for — if it does, we still want 100 ms slices
    // rather than slices of the wrong length.
    this.size = Math.round(sampleRate / 10);
    this.buf = new Int16Array(this.size);
    this.n = 0;
    this.energy = 0;
    // "Hand back whatever you are holding, right now."
    //
    // WHY this exists: the bucket only empties when it is FULL, so at any moment
    // it holds up to a tenth of a second of sound that has not been sent
    // anywhere. Closing the microphone used to throw that away — along with the
    // last word it usually contained. This is asked for once, on the way out.
    this.port.onmessage = (e) => {
      if (!e.data || e.data.type !== 'flush') return;
      if (this.n > 0) {
        const partial = this.buf.slice(0, this.n).buffer;
        const rms = Math.sqrt(this.energy / this.n);
        this.port.postMessage({ chunk: partial, rms }, [partial]);
        this.n = 0;
        this.energy = 0;
      }
      this.port.postMessage({ flushed: true });
    };
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    // No input yet (the microphone is still warming up) — stay alive and wait.
    if (!ch) return true;
    for (let i = 0; i < ch.length; i += 1) {
      let s = ch[i];
      if (s > 1) s = 1; else if (s < -1) s = -1;
      this.energy += s * s;
      // -1..1 becomes a whole number the speech engine understands. The two
      // limits are not symmetrical, which is why the sign is checked.
      this.buf[this.n] = s < 0 ? s * 0x8000 : s * 0x7fff;
      this.n += 1;
      if (this.n === this.size) {
        const rms = Math.sqrt(this.energy / this.size);
        const out = this.buf.buffer;
        // The buffer is TRANSFERRED, not copied — it stops belonging to the
        // worklet the moment it is posted, so a fresh one is made below.
        this.port.postMessage({ chunk: out, rms }, [out]);
        this.buf = new Int16Array(this.size);
        this.n = 0;
        this.energy = 0;
      }
    }
    return true;
  }
}
registerProcessor('youcoded-voice-capture', YouCodedVoiceCapture);
`;

const PROCESSOR_NAME = 'youcoded-voice-capture';

/** Loudness as 0..1 for the meter, on a decibel scale: raw speech (~0.05) would look dead.
*  Main gets the untouched number; its silence rule is tuned on real loudness. */
export function meterLevel(rms: number): number {
  if (!(rms > 0)) return 0;
  const db = 20 * Math.log10(rms);
  const t = (db + 60) / 50; // -60 dB (near silence) → 0, -10 dB (loud) → 1
  return Math.max(0, Math.min(1, t));
}

/** Is there a microphone, and may we use it? */
export async function probe(micAccess: () => Promise<MicAccess>): Promise<MicProbe> {
  let hasAudioInput = true;
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    hasAudioInput = devices.some((d) => d.kind === 'audioinput');
  } catch {
    // Stays TRUE when the lookup fails: false means "No microphone was found", which we would
    // not have found out.
    hasAudioInput = true;
  }
  let access: MicAccess = 'unknown';
  try {
    access = await micAccess();
  } catch {
    access = 'unknown';
  }
  return { hasAudioInput, access };
}

/** Resolves once sound is flowing; rejects with the browser's error (its `name` tells
*  refused from none). */
export async function open(onChunk: ChunkHandler, onLost?: LostHandler): Promise<CaptureHandle> {
  // Browser clean-up: no speaker feedback, less hiss, evened-out level.
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });

  let ctx: AudioContext | undefined;
  let url: string | undefined;
  let source: MediaStreamAudioSourceNode | undefined;
  let node: AudioWorkletNode | undefined;
  let sink: GainNode | undefined;
  let closed = false;
  let flushedResolve: (() => void) | undefined;
  let lastSliceAt = Date.now();
  let stallTimer: ReturnType<typeof setInterval> | undefined;
  const track = stream.getAudioTracks()[0];

  const close = () => {
    if (closed) return;
    closed = true;
    if (stallTimer !== undefined) clearInterval(stallTimer);
    track?.removeEventListener('ended', lose);
    // Stop the hardware tracks first so the mic light goes off.
    try { stream.getTracks().forEach((t) => t.stop()); } catch { /* already gone */ }
    if (node) { node.port.onmessage = null; try { node.disconnect(); } catch { /* already gone */ } }
    try { source?.disconnect(); } catch { /* already gone */ }
    try { sink?.disconnect(); } catch { /* already gone */ }
    try { void ctx?.close(); } catch { /* already gone */ }
    if (url) { try { URL.revokeObjectURL(url); } catch { /* already gone */ } }
  };

  /** The mic went away by itself. */
  function lose() {
    if (closed) return;
    close();
    onLost?.();
  }

  try {
    // 16 kHz suits the engine; a convenience only, the worklet measures the real rate.
    ctx = new AudioContext({ sampleRate: 16000 });
    url = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: 'text/javascript' }));
    await ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    url = undefined;

    source = ctx.createMediaStreamSource(stream);
    node = new AudioWorkletNode(ctx, PROCESSOR_NAME);
    node.port.onmessage = (e: MessageEvent) => {
      const data = e.data as { chunk?: ArrayBuffer; rms?: number; flushed?: boolean } | undefined;
      if (!data) return;
      if (data.flushed) { flushedResolve?.(); return; }
      if (!data.chunk) return;
      lastSliceAt = Date.now();
      onChunk(data.chunk, data.rms ?? 0);
    };

    // The zero-volume gain node: a browser may never run a worklet wired to nothing.
    sink = ctx.createGain();
    sink.gain.value = 0;
    source.connect(node);
    node.connect(sink);
    sink.connect(ctx.destination);

    // A context can start suspended.
    if (ctx.state === 'suspended') await ctx.resume();

    // The track ends when the device disappears; the stall check covers silent failures.
    track?.addEventListener('ended', lose);
    lastSliceAt = Date.now();
    stallTimer = setInterval(() => {
      if (Date.now() - lastSliceAt >= STALL_MS) lose();
    }, STALL_CHECK_MS);
  } catch (err) {
    // A failure after opening must still release the hardware.
    close();
    throw err;
  }

  /**
  * Release the mic without eating the last words: keep it open RUN_OUT_MS (the browser's
  * pipeline lags), flush the worklet's bucket, and only then close(), which discards any
  * posted-but-unhandled slice. Safe to call twice or after close().
  */
  const finish = async (): Promise<void> => {
    if (closed) return;
    await new Promise<void>((r) => { setTimeout(r, RUN_OUT_MS); });
    if (closed) return;
    await new Promise<void>((resolve) => {
      let done = false;
      const finishOnce = () => { if (!done) { done = true; resolve(); } };
      flushedResolve = finishOnce;
      // A gone worklet never answers.
      setTimeout(finishOnce, FLUSH_REPLY_MS);
      try { node?.port.postMessage({ type: 'flush' }); } catch { finishOnce(); }
    });
    flushedResolve = undefined;
    close();
  };

  return { close, finish };
}
