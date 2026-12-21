import { describe, it, expect } from 'vitest';
import path from 'path';
import { isWithinRoot } from '../../src/main/artifacts/read-service';

describe('isWithinRoot', () => {
  it('accepts files under a drive-root project (posix)', () => {
    expect(isWithinRoot('/Users/me/notes.txt', '/', '/')).toBe(true);
  });
  it('accepts files under a drive-root project (windows)', () => {
    expect(isWithinRoot('C:\\Users\\me\\notes.txt', 'C:\\', '\\')).toBe(true);
  });
  it('still rejects siblings and escapes in ordinary roots', () => {
    expect(isWithinRoot('/a/bc/x', '/a/b', '/')).toBe(false);
    expect(isWithinRoot('/a/b/x', '/a/b', '/')).toBe(true);
    expect(isWithinRoot('/a/b', '/a/b', '/')).toBe(true);
  });
  it('uses the platform separator by default', () => {
    const root = path.resolve('/');
    expect(isWithinRoot(path.resolve(root, 'x', 'y'), root)).toBe(true);
  });
});
