import { describe, expect, it } from 'vitest';
import { canonicalize } from '../../src/shared/artifacts/canonicalize';
import fixtures from '../../../shared-fixtures/artifacts/canonicalize-cases.json';

describe('canonicalize', () => {
  for (const c of fixtures.cases) {
    it(`${c.input} → ${c.expected}`, () => {
      const result = canonicalize(c.input, c.projectRoot);
      expect(result).toBe(c.expected);
    });
  }

  it('keeps the on-disk Unicode form so ids resolve back to real files', () => {
    const nfd = 'Resume/cafe\u0301 notes.md'; // e + combining acute, as a Mac writes it
    expect(canonicalize(nfd, null)).toBe(nfd);
    expect(canonicalize(nfd, '/proj')).toBe(nfd);
    expect(canonicalize('/proj/' + nfd, '/proj')).toBe(nfd);
  });
});
