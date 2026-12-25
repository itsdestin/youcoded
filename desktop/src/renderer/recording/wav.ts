// A recording is the microphone's own 100 ms slices (voice-capture.ts: 16 kHz, mono, 16-bit) written out as one WAV (card 267 task 10, design §10).
//
// WHY the same slices voice typing uses and no second recorder: one microphone path means one set of fixes (the lost-microphone watch, the last-words flush)
// and it already works in the Android WebView. WHY WAV: the chat's sound box draws its wave from a plain 16-bit WAV (media-audio.ts wavPeaks), and every
// model that can hear sound takes WAV.

/** voice-capture asks the browser for 16 kHz; the file says the same rate the slices were made at. */
export const RECORDING_RATE = 16000;

/** The slices joined behind a 44-byte header. Pure: no browser, no bridge. */
export function slicesToWav(slices: readonly ArrayBuffer[], rate: number = RECORDING_RATE): Uint8Array {
  let dataBytes = 0;
  for (const s of slices) dataBytes += s.byteLength - (s.byteLength % 2);
  const out = new Uint8Array(44 + dataBytes);
  const dv = new DataView(out.buffer);
  const tag = (at: number, text: string) => { for (let i = 0; i < 4; i++) out[at + i] = text.charCodeAt(i); };
  tag(0, 'RIFF'); dv.setUint32(4, 36 + dataBytes, true); tag(8, 'WAVE');
  tag(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
  dv.setUint32(24, rate, true); dv.setUint32(28, rate * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
  tag(36, 'data'); dv.setUint32(40, dataBytes, true);
  let at = 44;
  for (const s of slices) { const n = s.byteLength - (s.byteLength % 2); out.set(new Uint8Array(s, 0, n), at); at += n; }
  return out;
}

/** How long a WAV made by slicesToWav plays; 0 for anything else. */
export function wavSeconds(wav: Uint8Array): number {
  if (wav.length < 44) return 0;
  const dv = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  if (dv.getUint32(0, false) !== 0x52494646) return 0;
  const rate = dv.getUint32(24, true);
  return rate > 0 ? dv.getUint32(40, true) / 2 / rate : 0;
}
