// desktop/tests/field-error-adoption.test.ts
import { describe, it, expect } from 'vitest';
import { join } from 'path';
import { RENDERER, readSource } from './helpers/guard-scope';

// The general rule is ast-grep no-hand-rolled-field-error, whose `ignores:` exempts the two files below
// wholesale. This pins each one's exact allowed count, which ast-grep cannot express.
const EXEMPT: Record<string, { count: number; why: string }> = {
  // Kept at 0 rather than removed, since the ast-grep rule ignores these files.
  'GitReviewView.tsx': { count: 0, why: 'destructive text button — moved to Button variant="danger-outline" 2026-09-29' },
  'UpdateButton.tsx': { count: 0, why: 'role="status" by design — moved to FieldError 2026-09-29' },
};

function handRolledCount(src: string): number {
  return (src.match(/text-[23]xs text-destructive-fg(?![/\w-])/g) ?? []).length;
}

describe('FieldError adoption exemptions', () => {
  it('an exemption covers exactly the occurrences it was granted for', () => {
    const files = [
      join(RENDERER, 'components', 'git', 'GitReviewView.tsx'),
      join(RENDERER, 'components', 'marketplace', 'UpdateButton.tsx'),
    ];
    const counts = new Map(
      files.map((f) => [f.split(/[\\/]/).pop()!, handRolledCount(readSource(f))]),
    );
    for (const [name, { count, why }] of Object.entries(EXEMPT)) {
      expect(counts.get(name) ?? 0, `${name} (exempt: ${why})`).toBe(count);
    }
  });
});
