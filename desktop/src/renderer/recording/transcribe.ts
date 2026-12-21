// Writes a finished recording out with the built-in speech to text (card 267 task 10, design §10), by feeding the saved slices to the same engine voice typing
// uses. No second engine, no new channel: the slices go through the voice bridge exactly as if they were being spoken, just quickly.
import type { VoiceEvent, VoiceReadiness } from '../../shared/voice-types';

export interface TranscribeBridge {
  status: () => Promise<VoiceReadiness>;
  start: () => Promise<void>;
  stop: () => Promise<void>;
  cancel: () => Promise<void>;
  sendAudio?: (chunk: ArrayBuffer, rms: number) => void;
  onEvent: (cb: (e: VoiceEvent) => void) => () => void;
}
export type Written =
  | { ok: true; text: string }
  | { ok: false; reason: 'not-ready' | 'unsupported' | 'busy' | 'failed' | 'timeout'; detail?: string };

const rmsOf = (chunk: ArrayBuffer): number => {
  const a = new Int16Array(chunk, 0, Math.floor(chunk.byteLength / 2));
  if (!a.length) return 0;
  let e = 0; for (let i = 0; i < a.length; i++) { const v = a[i] / 32768; e += v * v; }
  return Math.sqrt(e / a.length);
};

export async function transcribeSlices(bridge: TranscribeBridge, slices: readonly ArrayBuffer[], opts: { timeoutMs?: number } = {}): Promise<Written> {
  // WHY its own answer: the phone's recogniser owns the microphone there and takes no recorded sound, so "not set up yet" would be a wrong thing to tell it.
  if (!bridge.sendAudio) return { ok: false, reason: 'unsupported' };
  let ready: VoiceReadiness;
  try { ready = await bridge.status(); } catch (e) { return { ok: false, reason: 'failed', detail: String((e as Error)?.message ?? e) }; }
  if (ready.state !== 'ready') return { ok: false, reason: 'not-ready' };

  let settle!: (w: Written) => void;
  const answer = new Promise<Written>((r) => { settle = r; });
  const off = bridge.onEvent((e) => {
    if (e.type === 'final') settle({ ok: true, text: e.text });
    else if (e.type === 'error') settle({ ok: false, reason: 'failed', detail: e.message });
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // WHY start can fail as "busy": the engine serves one window at a time; voice typing may be holding it.
    try { await bridge.start(); } catch (e) { return { ok: false, reason: 'busy', detail: String((e as Error)?.message ?? e) }; }
    // WHY the deadline scales with the length: the engine reads a long recording in passes, and a fixed number would cut a long one off.
    const timeoutMs = opts.timeoutMs ?? 30_000 + slices.length * 200;
    const deadline = new Promise<Written>((r) => { timer = setTimeout(() => r({ ok: false, reason: 'timeout' }), timeoutMs); });
    for (let i = 0; i < slices.length; i++) {
      // A copy each time: a sent buffer must never be one the page still holds.
      bridge.sendAudio(slices[i].slice(0), rmsOf(slices[i]));
      // WHY a pause every 50 slices (5 seconds of sound): ten minutes is 6,000 messages, and the page must keep drawing while they go.
      if (i % 50 === 49) await new Promise<void>((r) => setTimeout(r, 0));
    }
    await bridge.stop().catch((e) => settle({ ok: false, reason: 'failed', detail: String((e as Error)?.message ?? e) }));
    const out = await Promise.race([answer, deadline]);
    if (!out.ok) await bridge.cancel().catch(() => {}); // benign: cancelling the engine after a failure is best effort
    return out;
  } finally {
    clearTimeout(timer); off();
  }
}
