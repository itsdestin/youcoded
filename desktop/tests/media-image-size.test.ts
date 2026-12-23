// Reading width/height from the returned picture bytes (card 267 task 3, design §8 rule 12).
import { describe, it, expect } from 'vitest';
import { readImageInfo } from '../src/main/media/image-size';
import { pngBytes, jpegBytes, webpVp8Bytes, webpVp8lBytes, webpVp8xBytes } from './media-image-fixtures';

describe('readImageInfo', () => {
  it('reads PNG', () => expect(readImageInfo(pngBytes(1024, 768))).toEqual({ mime: 'image/png', width: 1024, height: 768 }));
  it('reads JPEG past an APP0 segment', () => expect(readImageInfo(jpegBytes(640, 480))).toEqual({ mime: 'image/jpeg', width: 640, height: 480 }));
  it('reads WebP VP8X', () => expect(readImageInfo(webpVp8xBytes(1200, 800))).toEqual({ mime: 'image/webp', width: 1200, height: 800 }));
  it('reads WebP VP8L', () => expect(readImageInfo(webpVp8lBytes(300, 200))).toEqual({ mime: 'image/webp', width: 300, height: 200 }));
  it('reads WebP VP8', () => expect(readImageInfo(webpVp8Bytes(320, 240))).toEqual({ mime: 'image/webp', width: 320, height: 240 }));
  it('returns null for unknown bytes', () => expect(readImageInfo(new Uint8Array([1, 2, 3, 4]))).toBeNull());
  it('returns null for a truncated PNG', () => expect(readImageInfo(pngBytes(5, 5).slice(0, 12))).toBeNull());
  it('returns null for a zero-size PNG', () => expect(readImageInfo(pngBytes(0, 0))).toBeNull());
  it('requires the first PNG chunk to be IHDR', () => {
    const b = Buffer.from(pngBytes(10, 10)); b.write('IDAT', 12, 'ascii');
    expect(readImageInfo(new Uint8Array(b))).toBeNull();
  });
  it('rejects absurd dimensions (over 16384)', () => {
    expect(readImageInfo(pngBytes(16385, 10))).toBeNull();
    expect(readImageInfo(pngBytes(16384, 16384))).not.toBeNull();
    expect(readImageInfo(jpegBytes(20000, 10))).toBeNull();
  });
});
