import { readdirSync, statSync } from 'fs';
import { join } from 'path';
import { describe, it, expect } from 'vitest';
import { readStripped, RENDERER } from './helpers/guard-scope';

// Guard: "pick one of N" has one implementation. Hand-rolled controls are banned by the ast-grep rule
// no-hand-rolled-segmented-control; this keeps what ast-grep cannot express, a cross-file count of
// SegmentedTabs consumers. >=4 is deliberately well above "not dead code".

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return walk(full);
    return /\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry) ? [full] : [];
  });
}

const FILES = walk(RENDERER).map((path) => ({
  path,
  src: readStripped(path),
}));

describe('choice group authority', () => {
  it('SegmentedTabs has real consumers', () => {
    const users = FILES.filter(
      ({ path, src }) => !path.includes(join('components', 'ui')) && src.includes('<SegmentedTabs'),
    );
    expect(users.length).toBeGreaterThanOrEqual(4);
  });
});
