import { describe, it, expect } from 'vitest';
import { sanitizeFileName } from '../src/main/assistant-browser/browser-service';

describe('sanitizeFileName byte cap', () => {
  it('keeps a long CJK name under the byte cap and keeps the extension', () => {
    const out = sanitizeFileName('漢'.repeat(100) + '.pdf');
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(200);
    expect(out.endsWith('.pdf')).toBe(true);
  });
  it('never splits an emoji', () => {
    const out = sanitizeFileName('😀'.repeat(100) + '.txt');
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(200);
    expect(out).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
    expect(out.endsWith('.txt')).toBe(true);
  });
  it('leaves short names alone', () => {
    expect(sanitizeFileName('a/b.pdf')).toBe('a_b.pdf');
  });
});
