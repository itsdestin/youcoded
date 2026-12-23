import { join, relative } from 'path';
import { readdirSync } from 'fs';
import { describe, it, expect } from 'vitest';
import { RENDERER, readSource, assertPatternMatches } from './helpers/guard-scope';

// Normalises line endings and deletes block comments only (readStripped also blanks `//`, and a URL in a
// stylesheet would shift).
const readCss = (...p: string[]) => readSource(join(RENDERER, ...p)).replace(/\/\*[\s\S]*?\*\//g, '');

// On a high-refresh display any smoothly animating element makes Chromium present at the full refresh rate
// (~1.5-1.9 ms CPU per frame, per frame not per element; `will-change` does not help). The levers are
// steps() timing and finite iteration counts / Reduced Effects. Source assertions, because smoothing an
// animation breaks nothing visibly and quietly burns ~30% of a core.
//
// Component-side pins are ast-grep rules (scripts/ast-grep/rules/); this reads STYLESHEETS only (CSS is not
// an ast-grep language here).

describe('perpetual animations are frame-budgeted', () => {
  const globals = readCss('styles', 'globals.css');

  it('quantizes .animate-pulse with steps() timing', () => {
    expect(globals).toMatch(/\.animate-pulse\s*\{[^}]*animation-timing-function:\s*steps\(/);
  });

  it('quantizes .animate-spin with steps() timing', () => {
    expect(globals).toMatch(/\.animate-spin\s*\{[^}]*animation-timing-function:\s*steps\(/);
  });

  it('keeps .flowing-word finite — its background-position paint cannot be budgeted', () => {
    // Main-thread-painted property: steps() helps far less (still ~40% of a
    // core), so the fix is a finite iteration count. `infinite` here would
    // reintroduce a permanent ~44-66%-of-a-core cost per visible keyword.
    expect(globals).not.toMatch(/animation:\s*flowing-word-pan[^;]*infinite/);
    expect(globals).toMatch(/animation:\s*flowing-word-pan[^;]*\b\d+;/);
  });

  // Whole-stylesheet sweep, with exemptions scoped by keyframe NAME (ANIMATION_EXCEPTIONS). Class-string
  // shapes are the ast-grep rule no-unstepped-infinite-animation.

  // Infinite animations that deliberately do NOT carry steps(), each with the
  // reason. An entry here is a decision, not an oversight — adding one should
  // take the same thought as quantizing the animation instead.
  const ANIMATION_EXCEPTIONS: Record<string, string> = {
    'comp-twinkle': 'theme companion SVG — visibility-gated with the scene',
    'comp-spin': 'theme companion SVG — 26s period, visibility-gated with the scene',
    'comp-pulse': 'theme companion SVG — visibility-gated with the scene',
    'comp-bob': 'theme companion SVG — visibility-gated with the scene',
    'mascot-comp-float': 'theme companion float — visibility-gated with the scene',
    'buddy-breathe': 'buddy window is alwaysOnTop so visibilitychange never fires, and quantizing breathing is visible; accepted cost of an opt-in feature',
    'model-load-sweep': 'bounded by the model load, and already disabled by Reduced Effects + prefers-reduced-motion',
  };

  it('sweeps every stylesheet for unbudgeted infinite animations', () => {
    // Replaces three-by-name spot checks with an actual sweep, so a NEW
    // infinite keyframe in any stylesheet has to be a deliberate decision.
    const sheets = ['globals.css', 'mascot.css', 'buddy.css'];
    const offenders: string[] = [];
    for (const sheet of sheets) {
      const css = readCss('styles', sheet);
      for (const m of css.matchAll(/animation:\s*([\w-]+)([^;]*infinite[^;]*);/g)) {
        const [, name, rest] = m;
        if (!/steps\(/.test(rest) && !(name in ANIMATION_EXCEPTIONS)) {
          offenders.push(`${sheet}: ${name}${rest}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('defines .stepped-hover and applies it to the dense hover surfaces', () => {
    // Dense lists swept by one pointer motion step their hover transition; a one-off button may fade smoothly.
    // The component halves are ast-grep rules.
    const globalsHere = readCss('styles', 'globals.css');
    expect(globalsHere).toMatch(/\.stepped-hover\s*\{[^}]*transition-timing-function:\s*steps\(/);
    expect(globalsHere).toMatch(/\.hover-lift\s*\{[^}]*steps\(/);
    expect(globalsHere).toMatch(/\.card-interactive\s*\{[^}]*steps\(/);
  });

  it('sweeps the model-load bar with transform, not left', () => {
    // `left` is not compositable and forces a layout pass on every presented
    // frame — the most expensive per-frame shape in the app, running for the
    // whole duration of a local model load.
    const globalsHere = readCss('styles', 'globals.css');
    const kf = globalsHere.match(/@keyframes model-load-sweep\s*\{[^}]*\}[^}]*\}/);
    expect(kf, '@keyframes model-load-sweep not found').toBeTruthy();
    expect(kf![0]).toMatch(/translateX\(/);
    expect(kf![0]).not.toMatch(/\bleft:/);
  });

  it('pauses mascot motion when the document is hidden', () => {
    // Rig loops are exempt from steps() only because they stop when unseen. The interval must reset its
    // timestamp on resume, or stepSpring takes the hidden time as one dt (ast-grep:
    // mascot-rig-pauses-when-hidden).
    const mascotCss = readCss('styles', 'mascot.css');
    expect(mascotCss).toMatch(/data-doc-hidden[^{]*\{[^}]*animation-play-state:\s*paused/);
  });
});

// No @keyframes animates a layout property (margin, padding, top, width …): it re-lays-out and re-blurs
// every frame. Use transform/opacity.
describe('no @keyframes animates a layout property', () => {
  const LAYOUT = /(?<![-\w])(?:margin(?:-[a-z]+)?|padding(?:-[a-z]+)?|top|left|right|bottom|width|height|(?:min|max)-(?:width|height)|inset(?:-[a-z]+)?|flex-basis|font-size|line-height|grid-template-[a-z]+)\s*:/;
  const cssFiles = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? cssFiles(join(dir, e.name)) : e.name.endsWith('.css') ? [join(dir, e.name)] : []);

  /** Each @keyframes block's name and body (nested braces balanced). */
  function keyframes(css: string): Array<{ name: string; body: string }> {
    const out: Array<{ name: string; body: string }> = [];
    for (const m of css.matchAll(/@keyframes\s+([\w-]+)\s*\{/g)) {
      let i = m.index! + m[0].length; let depth = 1;
      while (depth > 0 && i < css.length) { if (css[i] === '{') depth++; else if (css[i] === '}') depth--; i++; }
      out.push({ name: m[1], body: css.slice(m.index! + m[0].length, i) });
    }
    return out;
  }

  it('checks every renderer stylesheet, and its pattern catches a known layout keyframe', () => {
    assertPatternMatches(LAYOUT, 'from { opacity: 0; margin-top: -4px; }', 'a margin-top keyframe');
    expect(LAYOUT.test('to { transform: none; border-top-color: red; }')).toBe(false);
    expect(cssFiles(RENDERER).length).toBeGreaterThan(5);
  });

  it('finds none', () => {
    const offenders: string[] = [];
    for (const file of cssFiles(RENDERER)) {
      for (const k of keyframes(readCss(relative(RENDERER, file)))) {
        const hit = k.body.match(LAYOUT);
        if (hit) offenders.push(`${relative(RENDERER, file)} @keyframes ${k.name}: ${hit[0]}`);
      }
    }
    expect(offenders, 'Animate transform/opacity instead (see the WHY above this test).').toEqual([]);
  });
});

