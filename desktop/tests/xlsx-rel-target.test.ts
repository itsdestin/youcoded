import { describe, it, expect } from 'vitest';
import { resolveRelTarget } from '../src/main/doc-comments/xlsx-comments';

describe('resolveRelTarget', () => {
  it('treats a leading slash as package-root-relative', () => {
    expect(resolveRelTarget('xl', '/xl/worksheets/sheet1.xml')).toBe('xl/worksheets/sheet1.xml');
  });
  it('still resolves relative targets', () => {
    expect(resolveRelTarget('xl/worksheets', '../comments1.xml')).toBe('xl/comments1.xml');
    expect(resolveRelTarget('xl', 'worksheets/sheet2.xml')).toBe('xl/worksheets/sheet2.xml');
  });
});
