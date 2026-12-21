import { describe, it, expect } from 'vitest';
import { capContentMatches, restoreNulPaths } from '../src/main/harness/tools/grep';

// WHY: paths with dates/numbers/dots must not make real matches look like
// context lines (which skipped the 100-match cap). ripgrep --null puts a NUL
// after each path, so the classifier never has to guess.
const paths = [
  'docs/2026-04-21-plan.md',
  'docs/v1.2-3-x/foo.ts',
  'docs/2026-04-21/Makefile',
  'step-2-x/Makefile',
  'v1.2/step-2-x/README',
];

describe('capContentMatches with tricky paths', () => {
  for (const p of paths) {
    it(`counts real matches in ${p}`, () => {
      const out = Array.from({ length: 150 }, (_, i) => `${p}\0${i + 1}:hello`).join('\n');
      const r = capContentMatches(out, 100);
      expect(r.matchesTotal).toBe(150);
      expect(r.matchesShown).toBe(100);
      expect(r.truncated).toBe(true);
    });
    it(`still treats context lines in ${p} as context`, () => {
      const out = [`${p}\0${1}:hit`, `${p}\0${2}-ctx`].join('\n');
      expect(capContentMatches(out, 100).matchesTotal).toBe(1);
    });
  }
  it('restoreNulPaths gives back the normal ripgrep shape', () => {
    expect(restoreNulPaths('a-1-2/b.ts\x005:x\na-1-2/b.ts\x006-y\n--')).toBe('a-1-2/b.ts:5:x\na-1-2/b.ts-6-y\n--');
  });
});
