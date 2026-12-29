// desktop/tests/no-youcoded-core-guard.test.ts
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative, sep } from 'path';

// The archived `youcoded-core` plugin name must not creep back into app code. Allowed, with a hit
// count per file: cleanup of the old plugin on users' machines, and `source: 'youcoded-core'`, which
// means "built-in theme" in the live registries and installed apps, so it cannot be renamed. Comments
// are scanned too. A new row needs a reason.

const DESKTOP = join(__dirname, '..');
const ROOTS = [
  join(DESKTOP, 'src'),
  join(DESKTOP, 'scripts'),
  join(DESKTOP, 'hook-scripts'),
  join(DESKTOP, '..', 'app', 'src'),
];
const NEEDLE = 'youcoded-core';
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.git']);

// path (relative to desktop/) -> [expected hit count, reason]
const ALLOWED: Record<string, [number, string]> = {
  // KEEPERS: cleanup of the old plugin on devices that still have it
  'src/main/legacy-cleanup.ts': [2, 'deletes the old ~/.claude/plugins/youcoded-core clone at launch'],
  'src/main/main.ts': [3, 'calls legacy-cleanup and logs its result'],
  'src/main/hook-reconciler.ts': [5, 'ownedLegacyRoots prunes stale hook entries left by the deleted clone'],
  'scripts/install-hooks.js': [1, 'statusline detect: user settings.json may still point into the old clone'],
  // History comments explaining keeper code
  'scripts/hygiene-check.mjs': [2, 'workspace sibling-repo names (the repo still exists, archived)'],
  // THEME VOCABULARY: source "youcoded-core" = built-in theme (registry-stamped, never rename)
  'src/shared/theme-marketplace-types.ts': [3, 'theme source vocabulary'],
  'src/renderer/themes/theme-types.ts': [2, 'theme source vocabulary'],
  'src/renderer/themes/theme-engine.ts': [2, 'built-in themes skip brand-colour adjustment'],
  'src/renderer/themes/theme-asset-resolver.ts': [2, 'built-in themes skip asset-path rewriting'],
  'src/renderer/themes/builtin/previews.ts': [1, 'built-in preview lookup'],
  'src/renderer/themes/builtin/youcoded.json': [1, 'built-in theme source'],
  'src/renderer/themes/builtin/youcoded-night.json': [1, 'built-in theme source'],
  'src/renderer/themes/builtin/light.json': [1, 'built-in theme source'],
  'src/renderer/themes/builtin/dark.json': [1, 'built-in theme source'],
  'src/renderer/themes/builtin/midnight.json': [1, 'built-in theme source'],
  'src/renderer/themes/builtin/creme.json': [1, 'built-in theme source'],
  'src/renderer/state/theme-context.tsx': [5, 'tags the bundled themes as built-in'],
  'src/renderer/state/marketplace-context.tsx': [2, 'lists built-in themes in the Marketplace'],
  'src/renderer/dev/workbench/fixtures/marketplace/registry.ts': [1, 'workbench fixture mirroring the live theme registry'],
};

/** A local Android build leaves the compiled page here (gitignored): a copy of what is scanned already. */
const ANDROID_WEB_BUNDLE = join(DESKTOP, '..', 'app', 'src', 'main', 'assets', 'web');

function walk(dir: string): string[] {
  let entries: string[];
  try { entries = readdirSync(dir); } catch { return []; }
  return entries.flatMap((name) => {
    if (SKIP_DIRS.has(name)) return [];
    const p = join(dir, name);
    if (p === ANDROID_WEB_BUNDLE) return [];
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

function count(text: string): number {
  return text.split(NEEDLE).length - 1;
}

describe('no new youcoded-core mentions', () => {
  const found: Record<string, number> = {};
  for (const root of ROOTS) {
    for (const f of walk(root)) {
      if (!/\.(ts|tsx|js|mjs|cjs|json|sh|kt|xml)$/.test(f)) continue;
      const n = count(readFileSync(f, 'utf8'));
      // WHY split/join: on Windows relative() gives backslashes, but ALLOWED keys use '/'.
      if (n > 0) found[relative(DESKTOP, f).split(sep).join('/')] = n;
    }
  }

  it('actually scanned the source tree', () => {
    // WHY a named keeper, not a count: a count still passes if most of the tree went unscanned.
    expect(found['src/main/legacy-cleanup.ts']).toBeGreaterThan(0);
  });

  it('every mention is in an allowed file, at the pinned count', () => {
    const problems: string[] = [];
    for (const [file, n] of Object.entries(found)) {
      const allowed = ALLOWED[file];
      if (!allowed) problems.push(`${file}: ${n} new mention(s) of '${NEEDLE}' (not allowed)`);
      else if (n !== allowed[0]) problems.push(`${file}: ${n} mention(s), expected ${allowed[0]} (${allowed[1]})`);
    }
    for (const file of Object.keys(ALLOWED)) {
      if (!(file in found)) problems.push(`${file}: allowlisted but no longer mentions it — remove the row`);
    }
    expect(problems).toEqual([]);
  });
});
