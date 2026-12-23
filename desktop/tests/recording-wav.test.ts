// Recordings (card 267 task 10): the sound the microphone sends (100 ms slices of 16-bit samples) becomes one WAV file the chat can play.
import { describe, it, expect } from 'vitest';
import { slicesToWav, wavSeconds, RECORDING_RATE } from '../src/renderer/recording/wav';
import { wavPeaks } from '../src/renderer/components/media/media-audio';

const slice = (n: number, v: number) => { const a = new Int16Array(n).fill(v); return a.buffer as ArrayBuffer; };

describe('slicesToWav', () => {
  it('writes a plain 16 kHz mono 16-bit WAV holding every slice in order', () => {
    const wav = slicesToWav([slice(1600, 1000), slice(800, -2000)]);
    const dv = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    expect(String.fromCharCode(...wav.slice(0, 4))).toBe('RIFF');
    expect(String.fromCharCode(...wav.slice(8, 12))).toBe('WAVE');
    expect(dv.getUint16(20, true)).toBe(1);               // PCM
    expect(dv.getUint16(22, true)).toBe(1);               // mono
    expect(dv.getUint32(24, true)).toBe(RECORDING_RATE);
    expect(dv.getUint16(34, true)).toBe(16);
    expect(dv.getUint32(40, true)).toBe(2400 * 2);        // data length
    expect(dv.getUint32(4, true)).toBe(36 + 2400 * 2);
    expect(dv.getInt16(44, true)).toBe(1000);
    expect(dv.getInt16(44 + 1600 * 2, true)).toBe(-2000);
  });
  it('reads back its own length, and the sound box can draw its wave', () => {
    const wav = slicesToWav(Array.from({ length: 50 }, () => slice(1600, 8000)));
    expect(wavSeconds(wav)).toBeCloseTo(5, 5);
    expect(wavPeaks(wav)).not.toBeNull();
  });
  it('an empty recording is a valid empty WAV (the caller decides not to send it)', () => {
    expect(wavSeconds(slicesToWav([]))).toBe(0);
  });
  it('wavSeconds is 0 for bytes that are not a WAV', () => { expect(wavSeconds(new Uint8Array(10))).toBe(0); });
});
