// The session strip must not force a style flush per render: a getComputedStyle read in a layout effect
// with no dependency list runs after every commit, many times a second while a reply streams. At most ONE
// useLayoutEffect in the strip (the drag-settle one, which returns early) has no dependency list.
import { join } from 'path';
import { describe, it, expect } from 'vitest';
import { readStripped, RENDERER } from './helpers/guard-scope';

// The strip and the two hooks that hold its effects, read as one.
const readStrip = () => ['SessionStrip.tsx', 'header/use-pill-drag.ts', 'header/use-pill-packing.ts']
  .map((f) => readStripped(join(RENDERER, 'components', f))).join('\n');

/** Every `useLayoutEffect(` call and whether it has deps. The strip's effects are top-level at one indent,
 *  so each ends at the first `});` or `}, [` at that indent. */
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
    // Keyed on `theme`, a layout effect reads the OUTGOING theme (the DOM is written by a later passive
    // effect); `themeApplied` bumps once the DOM is current.
    const src = readStrip();
    expect(src).toMatch(/getComputedStyle\(nameEl\)\.font[\s\S]{0,200}\}, \[themeApplied, hasPills\]\);/);
    expect(src).toMatch(/motionWindowMs\(pillBarRef\.current\)[\s\S]{0,120}\}, \[themeApplied\]\);/);
    expect(src).not.toMatch(/\}, \[[^\]]*\b(themeSlug|theme|reducedEffects)\b[^\]]*\]\);/);
  });

  // repack must not depend on the active session id: that re-subscribes the ResizeObserver on every switch
  // and forces layout. jsdom has no ResizeObserver, so only the source shape can pin it.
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
