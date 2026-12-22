// The session strip must not force a style flush on every render.
//
// Two of its layout effects read getComputedStyle — one for the pill label's
// real font, one for the reveal duration off the stylesheet — and ran with NO
// dependency list, i.e. after every commit. Each such read in the layout phase
// is a forced style recalculation; with the shell re-rendering per streamed
// word (see root-selectors-skip-token-rerenders.test.tsx) that was ~120
// forced flushes a second for the length of a reply. Both values change only
// with the theme, so they now carry theme-keyed dependency lists.
//
// Guard: at most ONE useLayoutEffect in the strip runs without a
// dependency list — the drag-settle effect, which early-returns unless a drop
// just happened and reads nothing from the DOM otherwise.
import { join } from 'path';
import { describe, it, expect } from 'vitest';
import { readStripped, RENDERER } from './helpers/guard-scope';

// The strip and the two hooks that hold its effects, read as one.
const readStrip = () => ['SessionStrip.tsx', 'header/use-pill-drag.ts', 'header/use-pill-packing.ts']
  .map((f) => readStripped(join(RENDERER, 'components', f))).join('\n');

/** Every `useLayoutEffect(` call, with whether its closing line carries deps.
 *  The strip's effects are top-level statements of the component (one fixed
 *  indent), so an effect ends at the first line of the same indent that is
 *  `});` (no deps) or `}, [` (deps). Nested effects would have a deeper indent
 *  and are not something this file has today. */
function layoutEffects(src: string): Array<{ line: number; hasDeps: boolean }> {
  const out: Array<{ line: number; hasDeps: boolean }> = [];
  const re = /^([ \t]*)useLayoutEffect\(/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    const indent = m[1];
    const line = src.slice(0, m.index).split('\n').length;
    // One-liner: `useLayoutEffect(() => { ... }, [deps]);` on the same line.
    const eol = src.indexOf('\n', m.index);
    const firstLine = src.slice(m.index, eol === -1 ? undefined : eol);
    if (/\}\s*,\s*\[[^\]]*\]\s*\)\s*;?\s*$/.test(firstLine)) { out.push({ line, hasDeps: true }); continue; }
    if (/\}\s*\)\s*;?\s*$/.test(firstLine)) { out.push({ line, hasDeps: false }); continue; }
    const closer = new RegExp(`^${indent}\\}(\\)|, \\[)`, 'm');
    const rest = src.slice(eol + 1);
    const c = closer.exec(rest);
    if (!c) throw new Error(`could not find the end of the useLayoutEffect at line ${line}`);
    out.push({ line, hasDeps: c[1] === ', [' });
  }
  return out;
}

describe('SessionStrip layout effects', () => {
  it('at most one runs without a dependency list (the drag-settle effect)', () => {
    const effects = layoutEffects(readStrip());
    expect(effects.length).toBeGreaterThanOrEqual(4); // the file has several; a miscount means the parser broke
    const bare = effects.filter((e) => !e.hasDeps);
    expect(bare.map((e) => e.line), `dependency-less useLayoutEffect at lines ${bare.map((e) => e.line).join(', ')}`).toHaveLength(1);
  });

  it('the two getComputedStyle reads are keyed on themeApplied, not on the theme itself', () => {
    // WHY (review, 2026-09-16): keyed on `theme`, a layout effect runs in the
    // same commit as the theme change — BEFORE the provider's passive effect
    // has written the new theme to the DOM — and reads the OUTGOING theme.
    // `themeApplied` is bumped one render after the DOM is current.
    const src = readStrip();
    expect(src).toMatch(/getComputedStyle\(nameEl\)\.font[\s\S]{0,200}\}, \[themeApplied, hasPills\]\);/);
    expect(src).toMatch(/motionWindowMs\(pillBarRef\.current\)[\s\S]{0,120}\}, \[themeApplied\]\);/);
    expect(src).not.toMatch(/\}, \[[^\]]*\b(themeSlug|theme|reducedEffects)\b[^\]]*\]\);/);
  });

  // WHY (2026-10-05, perf-switch): repack depended on the active session id, so the
  // ResizeObserver effect re-subscribed on every switch (each observe() delivers an
  // initial callback = one more repack and render), and stripBudget — getComputedStyle
  // plus clientWidth — ran in the layout phase right after the commit: 1.2 s of forced
  // layout over ~200 switches in a real window. jsdom has no ResizeObserver or layout, so
  // the render-budget test cannot see the re-subscription; this pins its shape.
  it('repack is stable and the room is read in the observer, not on every switch', () => {
    const src = readStrip();
    // Behaviour-level: repack has no dependencies of its own (stable identity), and the observer effect is
    // not keyed on the active session — so a switch cannot tear the observer down.
    const repack = /const repack = useCallback\([\s\S]*?\}, (\[[^\]]*\])\);/.exec(src);
    expect(repack?.[1], 'repack deps').toBe('[]');
    const observer = /new ResizeObserver\([\s\S]*?\n  \}, (\[[^\]]*\])\);/.exec(src);
    expect(observer?.[1], 'observer effect deps').not.toMatch(/activeSessionId|measurementsOf/);
    expect(src).toMatch(/new ResizeObserver\([\s\S]{0,80}stripBudget\(/);
  });
});
