import { describe, it, expect } from 'vitest';
import { mergeClasses, buttonClasses } from './Button';

// WHY: mergeClasses is a hand-rolled stand-in for tailwind-merge (see the long
// comment above CONFLICT_GROUPS in Button.tsx). A 2026-07-20 bug had its single
// padding group treating px- and py- as interchangeable, so the welcome CTAs
// (`<Button size="lg" className="px-8 ...">`) silently rendered with NO vertical
// padding — buttons collapsed to text height in the beta build even though the
// size token said py-2. These tests pin the per-axis independence that fix
// restored, plus the p-N shorthand's cross-axis behavior.
//
// Assertions compare whole tokens (split + toContain), never substrings —
// "py-2" is a substring of "py-2.5" and substring checks false-positive on it.

function tokens(s: string): string[] {
  return s.split(/\s+/).filter(Boolean);
}

describe('mergeClasses padding conflict groups', () => {
  it('keeps base py- when the override only sets px- (the welcome-CTA regression)', () => {
    // lg base is "text-sm px-4 py-2". Overriding px must not drop py.
    const t = tokens(mergeClasses('text-sm px-4 py-2', 'px-8 text-base'));
    expect(t).toContain('py-2');
    expect(t).toContain('px-8');
    expect(t).not.toContain('px-4');
    expect(t).toContain('text-base');
    expect(t).not.toContain('text-sm');
  });

  it('keeps base px- when the override only sets py-', () => {
    const t = tokens(mergeClasses('text-sm px-4 py-2', 'py-2.5'));
    expect(t).toContain('px-4');
    expect(t).toContain('py-2.5');
    expect(t).not.toContain('py-2');
  });

  it('lets a p-N shorthand override beat both base px- and py-', () => {
    const t = tokens(mergeClasses('text-sm px-4 py-2', 'p-4'));
    expect(t).toContain('p-4');
    expect(t).not.toContain('px-4');
    expect(t).not.toContain('py-2');
  });

  it('lets axis overrides beat a base p-N shorthand', () => {
    const t = tokens(mergeClasses('p-2 text-sm', 'py-3'));
    expect(t).toContain('py-3');
    expect(t).not.toContain('p-2');
    expect(t).toContain('text-sm');
  });

  it('still treats same-axis overrides as conflicts (py- replaces py-)', () => {
    const t = tokens(mergeClasses('px-4 py-2', 'py-3'));
    expect(t).toContain('py-3');
    expect(t).not.toContain('py-2');
    expect(t).toContain('px-4');
  });
});

describe('buttonClasses end-to-end', () => {
  // WHY (2026-12-13): these used to spell out the shipped look ('bg-accent', 'py-2'). A restyle must not break a
  // test, so each case compares against the SAME button built without the override: what must hold is which
  // classes the override replaces and which survive, not what the design currently is.
  const group = (list: string[], prefix: RegExp) => list.filter((t) => prefix.test(t));

  it('a wider px- override keeps the size\'s vertical padding and replaces its horizontal padding', () => {
    // Mirrors App.tsx welcome "New session": panel-glass w-full px-8 text-base
    const plain = tokens(buttonClasses('primary', 'lg'));
    const t = tokens(buttonClasses('primary', 'lg', 'panel-glass w-full px-8 text-base'));
    for (const v of group(plain, /^py-/)) expect(t).toContain(v);
    for (const h of group(plain, /^px-/)) expect(t).not.toContain(h);
    expect(t).toEqual(expect.arrayContaining(['px-8', 'text-base', 'panel-glass']));
    // the variant's own treatment is still there
    for (const v of group(plain, /^bg-/)) expect(t).toContain(v);
  });

  it('an explicit py- override replaces the size\'s vertical padding', () => {
    const plain = tokens(buttonClasses('secondary', 'lg'));
    const t = tokens(buttonClasses('secondary', 'lg', 'panel-glass w-full px-6 py-3'));
    expect(t).toContain('py-3');
    for (const v of group(plain, /^py-/)) expect(t).not.toContain(v);
    expect(t).toContain('px-6');
  });
});

describe('sizes that carry their own shape (2026-09-16)', () => {
  // WHY: Tailwind picks between rounded-full and the base radius by CSS source order,
  // so a size's own radius only wins if the base radius is REMOVED, not merely listed
  // first. Same for font weight. What must hold is "exactly one of each", whichever
  // classes the design uses today.
  const sizes = ['sm', 'md', 'lg', 'xl', 'icon', 'icon-sm', 'icon-xs'] as const;

  it('every size ends with exactly one corner radius and one font weight', () => {
    for (const size of sizes) {
      const t = tokens(buttonClasses('secondary', size));
      expect(t.filter((c) => /^rounded(-|$)/.test(c)), `${size} corner`).toHaveLength(1);
      expect(t.filter((c) => /^font-(thin|light|normal|medium|semibold|bold)$/.test(c)), `${size} weight`).toHaveLength(1);
    }
  });

  it('a size that brings its own corner replaces the base one', () => {
    const base = tokens(buttonClasses('secondary', 'md'));
    const baseCorner = base.filter((c) => /^rounded(-|$)/.test(c));
    for (const size of ['xl', 'icon-xs'] as const) {
      const t = tokens(buttonClasses('secondary', size));
      for (const c of baseCorner) expect(t, `${size} drops the base corner`).not.toContain(c);
    }
  });

  it('icon-xs keeps the touch-size hit area', () => {
    expect(tokens(buttonClasses('raised', 'icon-xs', 'absolute top-1 right-1'))).toContain('coarse-hit');
  });
});

describe('display conflict group (ROADMAP L173)', () => {
  // Tailwind resolves competing utilities by CSS source order, and v4 emits
  // `.hidden` before `.inline-flex` — so without a display group the base
  // `inline-flex` beat every caller's `hidden` and "hidden sm:inline-flex"
  // buttons rendered at phone width too (LibraryScreen / ProjectView exits).
  it('a caller hidden replaces the base inline-flex and keeps the sm: variant', () => {
    const t = tokens(buttonClasses('ghost', 'md', 'hidden sm:inline-flex text-sm'));
    expect(t).toContain('hidden');
    expect(t).not.toContain('inline-flex');
    expect(t).toContain('sm:inline-flex');
  });

  it('a caller flex replaces inline-flex; flex-1 does not (it is a sizing token)', () => {
    expect(tokens(buttonClasses('primary', 'md', 'flex'))).not.toContain('inline-flex');
    const t = tokens(buttonClasses('primary', 'md', 'flex-1'));
    expect(t).toContain('inline-flex');
    expect(t).toContain('flex-1');
  });
});
