import { describe, it, expect } from 'vitest';
import { sanitizeUploadName } from '../src/main/upload-store';

describe('sanitizeUploadName byte limit', () => {
  it('keeps a long CJK name under the 255-byte file name limit with the timestamp prefix', () => {
    const out = sanitizeUploadName('文'.repeat(100) + '.pdf');
    expect(Buffer.byteLength(`${Date.now()}-${out}`)).toBeLessThanOrEqual(255);
  });
  it('does not split emoji and leaves short names alone', () => {
    const out = sanitizeUploadName('😀'.repeat(100));
    expect(Buffer.byteLength(`${Date.now()}-${out}`)).toBeLessThanOrEqual(255);
    expect(out).not.toContain('�');
    expect(sanitizeUploadName('a/b.txt')).toBe('a_b.txt');
  });
});
