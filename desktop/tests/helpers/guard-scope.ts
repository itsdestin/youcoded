// desktop/tests/helpers/guard-scope.ts
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { expect } from 'vitest';

/**
 * Shared machinery for the `*-authority` source-text guards. One definition of scope and comment stripping: copies
 * drift, and a guard that cannot see part of its scope passes.
 */

export const RENDERER = join(__dirname, '..', '..', 'src', 'renderer');
const COMPONENTS = join(RENDERER, 'components');

/**
 * The settings / status-bar dialog family governed by the menu-internals kit: `App.tsx`, `components/*.tsx`,
 * `components/development`, `components/ui`. Other surfaces have their own visual language and are deliberately out.
 * Explicit directories, not a glob: a glob silently misses subdirectories.
 */
const IN_SCOPE_DIRS = ['', 'development', 'ui'];

export function inScopeFiles(exts: readonly string[] = ['.tsx']): string[] {
  const files = [join(RENDERER, 'App.tsx')];
  for (const dir of IN_SCOPE_DIRS) {
    const abs = join(COMPONENTS, dir);
    for (const f of readdirSync(abs)) {
      if (exts.some((e) => f.endsWith(e)) && !f.includes('.test.')) files.push(join(abs, f));
    }
  }
  return files;
}

/** File name without its directory — the key every exemption list is written in. */
export function baseName(path: string): string {
  return path.split(/[\\/]/).pop()!;
}

/** Path relative to `src/renderer`, for readable failure messages. */
export function relPath(path: string): string {
  return path.replace(RENDERER, '');
}

/**
 * Blank out comments, PRESERVING offsets and line count, so reported locations stay right. Every source-text guard
 * needs it: WHY comments quote the idiom they replaced. The `[^:]` before `//` spares `https://`.
 */
export function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:])\/\/[^\n]*/g, (m, p) => p + ' '.repeat(m.length - p.length));
}

/** Read a text file with line endings normalised (a Windows checkout is CRLF). Every text read in tests goes through here. */
export function readSource(path: string): string {
  return readFileSync(path, 'utf8').replace(/\r\n?/g, '\n');
}

/** Read a file with its comments blanked — what every guard actually wants. */
export function readStripped(path: string): string {
  return stripComments(readSource(path));
}

/** 1-indexed line of a character offset; correct only because `stripComments` preserves offsets. */
export function lineAt(src: string, index: number): number {
  return src.slice(0, index).split('\n').length;
}

// ── Non-vacuity ─────────────────────────────────────────────────────────────
// A source-text guard that matches nothing PASSES. These two helpers prove it can see.

/** Fails if the scope collapsed (bad glob, moved folder). */
export function assertScopeIsPopulated(files: string[], atLeast = 50): void {
  expect(
    files.length,
    `Guard scope collapsed to ${files.length} files. A guard scanning nothing passes and reads as clean.`,
  ).toBeGreaterThanOrEqual(atLeast);
}

/**
 * Fails if `pattern` cannot match a known positive, so zero offenders means clean, not broken (e.g. a pattern
 * expecting tint-then-`border` misses the border-first recipe).
 */
export function assertPatternMatches(pattern: RegExp, knownPositive: string, label: string): void {
  // A /g regex carries lastIndex between calls; test a fresh one.
  const fresh = new RegExp(pattern.source, pattern.flags.replace('g', ''));
  expect(
    fresh.test(knownPositive),
    `This guard's pattern cannot match ${label}, so a clean result proves nothing. `
      + `Pattern: ${pattern}`,
  ).toBe(true);
}
