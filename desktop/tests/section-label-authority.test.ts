import { readdirSync, statSync } from 'fs';
import { join, relative } from 'path';
import { describe, it, expect } from 'vitest';
import { readStripped, RENDERER } from './helpers/guard-scope';

// No spaced-capitals labels on real screens: a closed allowlist of the files still using the recipe
// (design-guide exemptions and dev/**). The class recipe itself is pinned by the ast-grep rules
// section-label-canonical-classes.

const CANONICAL = 'text-3xs font-medium text-fg-muted tracking-wider uppercase';

// Every current adopter, relative to src/renderer.
const ALLOWED_ADOPTERS = new Set([
  // Tool cards — exempt (owner's decision; not yet redesigned).
  'components/tool-views/ToolBody.tsx',
  // dev/** is workbench-only, never shipped. The list may only shrink.
  'dev/workbench/WorkbenchToolbar.tsx',
]);

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return walk(full);
    return /\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry) ? [full] : [];
  });
}

const FILES = walk(RENDERER).map((path) => ({ path, src: readStripped(path) }));

describe('section label authority', () => {
  it('the spaced-caps recipe never adopts a new, non-exempt site', () => {
    const users = FILES
      .filter(({ src }) => src.includes(CANONICAL))
      .map(({ path }) => relative(RENDERER, path).split('\\').join('/'));
    const unexpected = users.filter((p) => !ALLOWED_ADOPTERS.has(p));
    expect(unexpected).toEqual([]);
  });

  it('the allowlist itself still names real files (non-vacuity)', () => {
    // Cheapest proof the walk still reaches real files — a guard scanning
    // nothing passes and reads as clean (global.md's non-vacuity rule).
    const users = new Set(
      FILES
        .filter(({ src }) => src.includes(CANONICAL))
        .map(({ path }) => relative(RENDERER, path).split('\\').join('/')),
    );
    for (const allowed of ALLOWED_ADOPTERS) {
      expect(users.has(allowed)).toBe(true);
    }
  });
});
