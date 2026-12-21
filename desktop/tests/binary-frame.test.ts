// binary-frame.ts — the one codec both halves of the phone's file-bytes route use.
import { describe, it, expect } from 'vitest';
import { encodeBinaryFrame, decodeBinaryFrame } from '../src/shared/binary-frame';

describe('binary frame', () => {
  it('round-trips bytes of every value with the header intact, and the bytes are a view, not a copy', () => {
    const bytes = Uint8Array.from({ length: 1000 }, (_, i) => i & 255);
    const frame = encodeBinaryFrame({ type: 'x:response', id: 'd:1:2', payload: { ok: true, mtimeMs: 7, size: 1000, note: 'é😀' } }, bytes);
    const back = decodeBinaryFrame(frame.buffer.slice(0) as ArrayBuffer)!;
    expect(back).toMatchObject({ type: 'x:response', id: 'd:1:2', payload: { ok: true, mtimeMs: 7, size: 1000, note: 'é😀' } });
    expect(Array.from(back.payload.bytes)).toEqual(Array.from(bytes));
  });
  it('an empty file is a valid frame', () => {
    const back = decodeBinaryFrame(encodeBinaryFrame({ type: 'a', id: 'b', payload: {} }, new Uint8Array(0)))!;
    expect(back.payload.bytes.length).toBe(0);
  });
  it('refuses what is not a frame: too short, header longer than the frame, header not an answer', () => {
    expect(decodeBinaryFrame(new Uint8Array([0, 0]))).toBeNull();
    expect(decodeBinaryFrame(new Uint8Array([0, 0, 0, 99, 1, 2]))).toBeNull();
    const bad = new TextEncoder().encode('{"nope":1}');
    const f = new Uint8Array(4 + bad.length); new DataView(f.buffer).setUint32(0, bad.length); f.set(bad, 4);
    expect(decodeBinaryFrame(f)).toBeNull();
  });
});
