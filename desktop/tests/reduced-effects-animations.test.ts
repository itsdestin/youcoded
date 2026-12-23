import { join } from 'path';
import { describe, it, expect } from 'vitest';
import { readSource } from './helpers/guard-scope';

// The app's "Reduced Effects" setting must stop perpetual CSS animations. `.flowing-word` animates
// `background-position`, not compositable, and one visible keyword costs a large share of a CPU core.
// Each rule is duplicated in an attribute selector and a `prefers-reduced-motion` block (CSS cannot OR
// them), so both halves are pinned.
const GLOBALS = join(__dirname, '..', 'src', 'renderer', 'styles', 'globals.css');

// Every perpetual animation that is NOT already gated elsewhere. The mascot rig
// loops, buddy breathing, and companion shimmer are gated in JS / by
// `.mascot-scene[data-effects-off='1']`, so they are intentionally absent here.
const GATED_SELECTORS = [
  '.flowing-word',
  '.model-load-track::after',
  '.model-load-finalize::after',
  // The stop button's glow runs for every reply.
  '.stop-live',
  // Endless while a chat is unread or waiting, on an otherwise idle window.
  '.session-dot',
];

describe('Reduced Effects stops perpetual CSS animations', () => {
  const css = readSource(GLOBALS);
  // Strip comments so the WHY prose (which names these selectors) cannot satisfy
  // an assertion on its own.
  const code = css.replace(/\/\*[\s\S]*?\*\//g, '');

  for (const sel of GATED_SELECTORS) {
    const escaped = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    it(`gates ${sel} on [data-reduced-effects]`, () => {
      // The attribute lives on <html>, so the rule is a descendant selector.
      const re = new RegExp(`\\[data-reduced-effects\\]\\s+${escaped}\\s*\\{[^}]*animation:\\s*none`);
      expect(code).toMatch(re);
    });

    it(`still gates ${sel} on prefers-reduced-motion`, () => {
      const re = new RegExp(`${escaped}\\s*\\{[^}]*animation:\\s*none`);
      // Must appear inside a prefers-reduced-motion block, not only the attribute rule.
      const motionBlocks = code.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\n\}/g) ?? [];
      expect(motionBlocks.some((b) => re.test(b))).toBe(true);
    });
  }

  it('keeps loading spinners spinning — they are feedback, not decoration', () => {
    // A spinner frozen mid-load reads as a hang; it is transient and cheap, so it is left alone.
    expect(code).not.toMatch(/\[data-reduced-effects\][^{]*\.animate-spin\s*\{[^}]*animation:\s*none/);
  });
});

// Theme custom_css animation is invisible to globals.css: theme-engine.ts cancels it under Reduced
// Effects (buildReducedOverrides, sheet id theme-custom-reduced).
describe('Reduced Effects also cancels theme-injected animation (theme-engine.ts)', () => {
  const THEME_ENGINE = join(__dirname, '..', 'src', 'renderer', 'themes', 'theme-engine.ts');
  const engineCode = readSource(THEME_ENGINE).replace(/\/\*[\s\S]*?\*\//g, '');

  it('applies the theme-custom-reduced override sheet', () => {
    expect(engineCode).toContain('theme-custom-reduced');
  });

  it('via buildReducedOverrides', () => {
    expect(engineCode).toContain('buildReducedOverrides');
  });
});
