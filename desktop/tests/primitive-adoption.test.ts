import { readdirSync, statSync } from 'fs';
import { join } from 'path';
import { describe, it, expect } from 'vitest';
import { readSource, readStripped, RENDERER } from './helpers/guard-scope';

// 1. Every components/ui/ primitive has at least one real consumer, so none sits unused while a
//    local copy drifts from it. 2. The retired idioms are ast-grep rules (youcoded-dev
//    scripts/ast-grep/rules/). The cases here read source as text because they cross files.

const UI_DIR = join(RENDERER, 'components', 'ui');

// Comments quote the idioms they replaced, so strip block and whole-line `//` comments before
// asserting: the invariant is about what ships in a class list.
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return walk(full);
    return /\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry) ? [full] : [];
  });
}

// Everything outside components/ui/ — the primitives referring to each other
// does not make either of them adopted.
const CONSUMERS = walk(RENDERER)
  .filter((f) => !f.startsWith(UI_DIR))
  .map((f) => ({ path: f, src: readStripped(f) }));

// Module scope, so the "does not rot" case reads the constant rather than matching this file's text.
// Do NOT add names here to make the bar green.
const INTENTIONALLY_UNADOPTED = new Set<string>([]);

describe('primitive adoption', () => {
  it('every slider is the shared Slider — no hand-made range input', () => {
    // The browser's range input is drawn ONLY inside ui/Slider.tsx, so there is one slider look. The
    // Pages kit's `.yc-range` is HTML in a user's page and is not scanned.
    const offenders = CONSUMERS.filter((f) => !f.path.includes(join('renderer', 'dev', '')) && /type=["']range["']/.test(f.src)).map((f) => f.path);
    expect(offenders).toEqual([]);
  });

  it('every ui/ primitive is used outside components/ui/', () => {
    // Scan EXPORTED COMPONENT NAMES, not filenames (`states.tsx` is lowercase and holds three), in both
    // forms: `export function X` and `export const X = forwardRef(...)`.
    const primitives = readdirSync(UI_DIR)
      .filter((f) => /\.tsx$/.test(f) && !/\.test\.tsx$/.test(f))
      .flatMap((f) => {
        const src = readSource(join(UI_DIR, f));
        return [...src.matchAll(/^export (?:function|const) ([A-Z][A-Za-z0-9]*)/gm)].map((m) => m[1]);
      })
      // Drop SCREAMING_CASE exports (FOCUS_RING) — shared class strings, not components.
      .filter((name) => !/^[A-Z0-9_]+$/.test(name));

    // Sanity: if this under-reads, the test goes quietly vacuous. 19 today.
    expect(primitives.length).toBeGreaterThan(15);

    // The exemptions (INTENTIONALLY_UNADOPTED) are declared at module scope, above.
    const unused = primitives.filter(
      (name) =>
        !INTENTIONALLY_UNADOPTED.has(name)
        && !CONSUMERS.some(({ src }) => src.includes(`<${name}`)),
    );
    expect(
      unused,
      'A primitive with no call site is a copy waiting to happen — see FirstRunView\'s '
        + 'local ProgressBar, which shadowed the shared one for weeks. Adopt it or delete it.',
    ).toEqual([]);
  });

  it('the intentionally-unadopted list does not rot', () => {
    // The exemption above is a liability once it stops being true: a primitive
    // that HAS been adopted but is still listed means the list is now hiding
    // whatever gets added next to it.
    for (const name of INTENTIONALLY_UNADOPTED) {
      expect(
        CONSUMERS.some(({ src: c }) => c.includes(`<${name}`)),
        `${name} is exempt as unadopted but now HAS call sites — remove it from the list.`,
      ).toBe(false);
    }
  });

  it('the settings drawer header keeps its macOS traffic-light clearance', () => {
    // The drawer header element and the padding rule must exist together, or on macOS the first row sits
    // under the native window buttons.
    const panel = readSource(join(RENDERER, 'components', 'SettingsPanel.tsx'));
    const css = readSource(join(RENDERER, 'styles', 'globals.css'));

    const anchor = panel.includes('settings-drawer-header')
      ? 'settings-drawer-header'
      : 'settings-drawer-body';
    expect(
      panel,
      'The drawer must carry one of the two clearance anchors.',
    ).toContain(anchor);
    expect(
      css.match(new RegExp(`\\.mac-titlebar-inset \\.${anchor}\\s*\\{\\s*padding-top`)),
      `SettingsPanel uses .${anchor}, so globals.css must pad THAT selector — `
        + 'otherwise macOS renders the drawer under the traffic lights.',
    ).not.toBeNull();
  });
});
