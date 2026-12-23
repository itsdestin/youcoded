import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { describe, it, expect } from 'vitest';
import { RENDERER, readStripped, assertScopeIsPopulated, assertPatternMatches } from './helpers/guard-scope';

// Inverted allowlist for perpetual animations: EVERY stylesheet, inline `animation:` string and Tailwind `animate-[…]`
// under src/renderer, shorthand and longhand. An `infinite` animation not timed with `steps(` fails unless its name is
// in SMOOTH_OK with a reason. A smooth one presents at full refresh rate (~30% of a core at 180Hz for one dot; see
// animation-frame-budget.test.ts).
// Deliberately NOT swept: index.html, default-mascot-paint.css, runtime theme CSS.
// SMOOTH_OK is a decision list: entries are gated some other way and look worse stepped.
const SMOOTH_OK: Record<string, string> = {
  'comp-twinkle': 'theme companion SVG — visibility-gated with the scene',
  'comp-spin': 'theme companion SVG — 26s period, visibility-gated with the scene',
  'comp-pulse': 'theme companion SVG — visibility-gated with the scene',
  'comp-bob': 'theme companion SVG — visibility-gated with the scene',
  'mascot-comp-float': 'theme companion float — visibility-gated with the scene',
  'model-load-sweep': 'bounded by the model load (two sites: .model-load-track::after, .model-load-finalize::after), and disabled by Reduced Effects + prefers-reduced-motion',
  'boot-spin': 'bounded by the remote boot gate; ends when the app loads',
};

// Words that can appear in an `animation` shorthand and are NOT the name.
const SHORTHAND_KEYWORDS = new Set([
  'infinite', 'linear', 'ease', 'ease-in', 'ease-out', 'ease-in-out', 'step-start', 'step-end',
  'alternate', 'alternate-reverse', 'normal', 'reverse', 'forwards', 'backwards', 'both', 'none',
  'paused', 'running', 'initial', 'inherit', 'unset', 'revert', 'auto',
]);

interface Finding { where: string; name: string; value: string }

/** Split on top-level commas only — `steps(4, end)` and `cubic-bezier(a,b,c,d)` carry commas. */
function splitTopLevel(value: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of value) {
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

/** The animation-name out of one shorthand: the first token that is neither a keyword, a time, a number nor a function. */
function nameOf(single: string): string {
  // Blank out function calls (steps(…), cubic-bezier(…), var(…)) so their arguments are never read as a name.
  const flat = single.replace(/[\w-]+\([^)]*\)/g, ' ');
  for (const tok of flat.split(/\s+/)) {
    if (!tok || SHORTHAND_KEYWORDS.has(tok)) continue;
    if (/^[\d.+-]/.test(tok)) continue;       // 2s, 150ms, 3, .5s
    if (/^[a-zA-Z_-][\w-]*$/.test(tok)) return tok;
  }
  return '(unnamed)';
}

/** One declaration's value out of a block body, last occurrence wins as in CSS. */
function decl(body: string, prop: string): string | null {
  const re = new RegExp(`(?:^|[;\\s])${prop.replace(/-/g, '\\-')}\\s*:\\s*([^;]+)`, 'g');
  let last: string | null = null;
  for (const m of body.matchAll(re)) last = m[1].trim();
  return last;
}

function stepped(single: string, blockTiming: string | null): boolean {
  return /steps\(/.test(single) || (blockTiming !== null && /steps\(/.test(blockTiming));
}

/** Every innermost `selector { declarations }` block (leaf rules only). Comments are stripped first: WHY prose quotes
 *  the idioms it replaced. */
function sweepCss(sheet: string, css: string, out: Finding[]): void {
  const code = css.replace(/\r\n/g, '\n').replace(/\/\*[\s\S]*?\*\//g, ' ');
  for (const m of code.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = m[1].trim().split('\n').pop()!.trim();
    const body = m[2];
    const timing = decl(body, 'animation-timing-function');
    const iterations = decl(body, 'animation-iteration-count');
    const shorthand = decl(body, 'animation');
    if (shorthand) {
      for (const single of splitTopLevel(shorthand)) {
        const infinite = /\binfinite\b/.test(single) || iterations === 'infinite';
        if (infinite && !stepped(single, timing)) {
          out.push({ where: `${sheet} → ${selector}`, name: nameOf(single), value: single });
        }
      }
    } else if (iterations === 'infinite') {
      // Longhand only: animation-name + animation-iteration-count, no shorthand.
      const name = decl(body, 'animation-name') ?? '(unnamed)';
      if (!(timing !== null && /steps\(/.test(timing))) {
        out.push({ where: `${sheet} → ${selector}`, name, value: `animation-name: ${name}; animation-iteration-count: infinite` });
      }
    }
  }
}

function sweepTsx(file: string, src: string, out: Finding[]): void {
  // Any string literal that says `infinite`, whatever key it sits under (a ternary after `animation:` counts).
  for (const m of src.matchAll(/(['"`])([^'"`\n]*\binfinite\b[^'"`\n]*)\1/g)) {
    for (const single of splitTopLevel(m[2])) {
      if (/\binfinite\b/.test(single) && !stepped(single, null)) {
        out.push({ where: file, name: nameOf(single), value: single });
      }
    }
  }
  // Tailwind arbitrary-value classes: `animate-[name_2s_ease-in-out_infinite]`.
  // `_` is a word character, so `\binfinite\b` can never match here — the
  // self-test below caught exactly that on the first run.
  for (const m of src.matchAll(/animate-\[([^\]]*)\]/g)) {
    const spec = m[1];
    if (/(^|_)infinite(_|$)/.test(spec) && !/steps\(/.test(spec)) {
      out.push({ where: file, name: spec.split('_')[0], value: spec });
    }
  }
}

function walk(dir: string, ext: RegExp): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return walk(full, ext);
    return ext.test(full) && !full.includes('.test.') ? [full] : [];
  });
}

const rel = (abs: string) => abs.slice(RENDERER.length + 1).split('\\').join('/');

describe('every infinite animation is stepped, or in SMOOTH_OK with a reason', () => {
  const sheets = walk(join(RENDERER, 'styles'), /\.css$/);
  const tsxFiles = walk(RENDERER, /\.tsx$/);
  assertScopeIsPopulated(sheets, 3);
  assertScopeIsPopulated(tsxFiles, 200);

  const smooth: Finding[] = [];
  for (const f of sheets) sweepCss(rel(f), readFileSync(f, 'utf8'), smooth);
  for (const f of tsxFiles) sweepTsx(rel(f), readStripped(f), smooth);

  it('parses the shapes it claims to (non-vacuity)', () => {
    // Shorthand, stepped — must NOT be reported.
    const a: Finding[] = [];
    sweepCss('t.css', '.x { animation: voice-pulse 1.4s steps(10) infinite; }', a);
    expect(a).toEqual([]);
    // Shorthand, smooth — must be reported under its NAME, not its easing.
    sweepCss('t.css', '.x { animation: sweep 1.1s ease-in-out infinite; }', a);
    expect(a.map((f) => f.name)).toEqual(['sweep']);
    // Separate timing-function rescues a smooth shorthand.
    const b: Finding[] = [];
    sweepCss('t.css', '.x { animation: pulse 2s infinite; animation-timing-function: steps(8); }', b);
    expect(b).toEqual([]);
    // Longhand shape.
    const c: Finding[] = [];
    sweepCss('t.css', '.x { animation-name: glow; animation-iteration-count: infinite; animation-timing-function: ease; }', c);
    expect(c.map((f) => f.name)).toEqual(['glow']);
    // Nested in @media, and a comma list with a function containing commas.
    const d: Finding[] = [];
    sweepCss('t.css', '@media (x) { .y { animation: a 1s steps(4, end) infinite, b 2s cubic-bezier(0.1,0.2,0.3,1) infinite; } }', d);
    expect(d.map((f) => f.name)).toEqual(['b']);
    // Inline TSX, both shapes.
    const e: Finding[] = [];
    sweepTsx('t.tsx', "style={{ animation: 'breathe 2s ease infinite' }} className=\"animate-[glow_2s_ease_infinite]\"", e);
    expect(e.map((f) => f.name)).toEqual(['breathe', 'glow']);
    // The literal need not follow `animation:` — a ternary hides it behind another string.
    const g: Finding[] = [];
    sweepTsx('t.tsx', "animation: reduced ? 'none' : 'boot-spin 0.7s linear infinite',", g);
    expect(g.map((f) => f.name)).toEqual(['boot-spin']);
    assertPatternMatches(/\binfinite\b/, 'rig-breathe 4s ease-in-out infinite', 'an infinite shorthand');
  });

  it('finds the known smooth set in the real tree (non-vacuity)', () => {
    // These are smooth on purpose; if the sweep stops seeing them it is blind, not clean.
    const names = new Set(smooth.map((f) => f.name));
    expect(names.has('comp-twinkle')).toBe(true);
    expect(names.has('model-load-sweep')).toBe(true);
  });

  it('reports no smooth infinite animation outside SMOOTH_OK', () => {
    const offenders = smooth.filter((f) => !(f.name in SMOOTH_OK)).map((f) => `${f.where}: ${f.value}`);
    expect(
      offenders,
      `Infinite animations without steps() timing that are not in SMOOTH_OK (tests/infinite-animation-allowlist.test.ts):\n  ${offenders.join('\n  ')}\n` +
        `Quantize it (steps(n), or a separate animation-timing-function: steps(n)), make it finite, ` +
        `or add its NAME to SMOOTH_OK with the reason it may present a frame at every refresh while it runs.`,
    ).toEqual([]);
  });

  it('keeps SMOOTH_OK an inventory — every entry still names a smooth infinite animation in the tree', () => {
    const present = new Set(smooth.map((f) => f.name));
    const stale = Object.keys(SMOOTH_OK).filter((n) => !present.has(n));
    expect(stale, `SMOOTH_OK entries with no smooth infinite animation left to excuse — delete them:\n  ${stale.join('\n  ')}`).toEqual([]);
    for (const [name, reason] of Object.entries(SMOOTH_OK)) {
      expect(reason.length, `${name} is in SMOOTH_OK with no reason`).toBeGreaterThan(10);
    }
  });
});

// An endless animation of anything but these is redrawn by the page's own thread on EVERY screen frame, steps() or
// not (measured: a stepped box-shadow glow, 60 style recalcs/s and ~5% of a core; the same glow as an opacity fade, 0).
const COMPOSITED = new Set(['opacity', 'transform', 'translate', 'rotate', 'scale']);
const PAINTED_OK: Record<string, string> = {
  'voice-pulse': 'workbench-only compare of a mic style that does not ship (VoiceButton.tsx)',
};

/** name → properties of every `@keyframes` block (brace-matched: keyframe steps nest one level). */
function keyframeProps(css: string): Map<string, string[]> {
  const code = css.replace(/\/\*[\s\S]*?\*\//g, ' ');
  const out = new Map<string, string[]>();
  for (const m of code.matchAll(/@keyframes\s+([\w-]+)\s*\{((?:[^{}]*\{[^{}]*\})*)[^{}]*\}/g)) {
    out.set(m[1], [...m[2].matchAll(/[{;]\s*([a-z-]+)\s*:/g)].map((p) => p[1]).filter((p) => p !== 'animation-timing-function'));
  }
  return out;
}

describe('an endless animation only moves or fades', () => {
  const sheets = walk(join(RENDERER, 'styles'), /\.css$/).map((f) => readFileSync(f, 'utf8'));
  const sources = [...sheets, ...walk(RENDERER, /\.tsx$/).map((f) => readStripped(f))].join('\n');
  const frames = keyframeProps(sheets.join('\n'));
  // Both spellings of "this keyframe runs forever": the CSS shorthand and Tailwind's animate-[name_…_infinite].
  const endless = [...frames.keys()].filter((n) =>
    new RegExp(`animation[^;\\n]*(?<![\\w-])${n}(?![\\w-])[^;\\n]*infinite|animate-\\[${n}_[^\\]]*infinite`).test(sources));

  it('sees the known endless animations (non-vacuity)', () => {
    expect(endless).toEqual(expect.arrayContaining(['breathe', 'version-glow', 'stop-glow']));
    expect(frames.get('breathe')).toContain('opacity');
  });

  it('animates only opacity and transforms, or is excused by name', () => {
    const offenders = endless
      .filter((n) => !(n in PAINTED_OK) && frames.get(n)!.some((p) => !COMPOSITED.has(p)))
      .map((n) => `${n}: ${frames.get(n)!.join(', ')}`);
    expect(offenders, 'draw the look on a ::before/::after layer and animate its opacity or transform instead').toEqual([]);
  });

  it('keeps PAINTED_OK current', () => {
    for (const n of Object.keys(PAINTED_OK)) expect(endless, `${n} no longer needs excusing`).toContain(n);
  });
});
