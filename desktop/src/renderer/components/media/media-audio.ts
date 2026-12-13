// The wave in the sound box (card #267 task 8). Pure: no React, no bridge.
//
// WHY the wave is read from the WAV's own samples and not from the browser's audio decoder: both sound makers send WAV, so the bytes already in hand
// (media-file.ts has just turned the base64 into them) hold the loudness; decoding through an AudioContext would build a decoder and a second copy of
// the audio per sound, at the moment the chat is drawing (performance rule 10). Anything that is not a plain 16-bit WAV gives null and the box draws an
// even row of bars instead of guessing a shape.

/** How many bars a sound is analysed into once; a phone draws every other one's loudest (`downsamplePeaks`). */
export const WAVE_BARS = 64;

const tag = (b: Uint8Array, at: number) => String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);

/** `count` loudness values from 0 to 1 (the loudest sample of each slice, scaled so the loudest slice of the whole sound is 1), or null when this is not a 16-bit PCM WAV. */
export function wavPeaks(bytes: Uint8Array, count: number = WAVE_BARS): number[] | null {
  if (bytes.length < 44 || tag(bytes, 0) !== 'RIFF' || tag(bytes, 8) !== 'WAVE') return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let channels = 0, bits = 0, format = 0, dataAt = -1, dataLen = 0;
  // WHY walk the chunks: the header is not always 44 bytes (a LIST chunk or the AI label can sit before the audio).
  for (let at = 12; at + 8 <= bytes.length;) {
    const id = tag(bytes, at); const size = view.getUint32(at + 4, true);
    if (id === 'fmt ' && at + 24 <= bytes.length) { format = view.getUint16(at + 8, true); channels = view.getUint16(at + 10, true); bits = view.getUint16(at + 22, true); }
    if (id === 'data') { dataAt = at + 8; dataLen = Math.min(size, bytes.length - dataAt); break; }
    at += 8 + size + (size & 1);
  }
  if (dataAt < 0 || format !== 1 || bits !== 16 || channels < 1) return null;
  const frameBytes = 2 * channels; const frames = Math.floor(dataLen / frameBytes);
  if (frames < count) return null;
  const out = new Array<number>(count).fill(0);
  for (let i = 0; i < count; i++) {
    const from = Math.floor((i * frames) / count), to = Math.floor(((i + 1) * frames) / count);
    // WHY at most ~200 samples looked at per bar: the loudest of an evenly spaced few is plenty for a 20-pixel-high bar, and a minute of audio stays a few thousand reads.
    const step = Math.max(1, Math.floor((to - from) / 200));
    let peak = 0;
    for (let f = from; f < to; f += step) { const v = Math.abs(view.getInt16(dataAt + f * frameBytes, true)); if (v > peak) peak = v; }
    out[i] = peak / 32768;
  }
  const top = Math.max(...out);
  return top > 0 ? out.map((v) => v / top) : out;
}

/** Fewer bars: each new bar is the loudest of the old ones it covers. Asking for more than there are returns them unchanged. */
export function downsamplePeaks(peaks: readonly number[], count: number): number[] {
  if (count >= peaks.length) return [...peaks];
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    const from = Math.floor((i * peaks.length) / count), to = Math.floor(((i + 1) * peaks.length) / count);
    out.push(Math.max(...peaks.slice(from, Math.max(to, from + 1))));
  }
  return out;
}
