import { describe, it, expect } from 'vitest';
import { truncateOutput, takeHeadLines, takeTailLines } from '../src/main/harness/tools/truncate';

// WHY: a cut between the halves of an emoji leaves a lone surrogate that strict providers reject.
const lone = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
describe('truncation never splits an emoji', () => {
  it('truncateOutput', () => {
    for (let pad = 0; pad < 4; pad++) {
      const t = 'a'.repeat(pad) + '😀'.repeat(200);
      const r = truncateOutput(t, { maxChars: 100 });
      expect(r.truncated).toBe(true);
      expect(lone.test(r.text)).toBe(false);
    }
  });
  it('single long line fallbacks', () => {
    for (let pad = 0; pad < 2; pad++) {
      const t = 'a'.repeat(pad) + '😀'.repeat(50);
      expect(lone.test(takeHeadLines(t, 11, 5).text)).toBe(false);
      expect(lone.test(takeTailLines(t, 11, 5).text)).toBe(false);
    }
  });
});
