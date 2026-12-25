import { join } from 'path';
import { describe, it, expect } from 'vitest';
import { readSource } from './helpers/guard-scope';

// Guard: command-drawer tiles never carry their own backdrop-filter. Each one is a compositing layer with a
// live blur; in the `overflow-hidden`, transform-animated drawer Windows Electron then drops paint and cards
// blink blank on wallpaper themes. Removing the blur is visually free: the drawer root is opaque `bg-panel`.
// The marketplace grid is deliberately not covered: its cards sit over a real wallpaper.
const RENDERER = join(__dirname, '..', 'src', 'renderer');
const GLOBALS = join(RENDERER, 'styles', 'globals.css');
const DRAWER = join(RENDERER, 'components', 'CommandDrawer.tsx');
const THEME_ENGINE = join(RENDERER, 'themes', 'theme-engine.ts');

// Strip comments so the WHY prose (which names these selectors) cannot satisfy
// an assertion on its own.
const stripCss = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '');
const stripTs = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('command-drawer tiles opt out of glassmorphism', () => {
  const css = stripCss(readSource(GLOBALS));
  const drawer = stripTs(readSource(DRAWER));
  const engine = stripTs(readSource(THEME_ENGINE));

  it('globals.css cancels backdrop-filter for .layer-surface inside the drawer', () => {
    expect(css).toMatch(
      /\[data-wallpaper\]\s+\.command-drawer\s+\.layer-surface\s*\{[^}]*(?<!-webkit-)backdrop-filter:\s*none/,
    );
  });

  it('cancels the -webkit- prefixed property too', () => {
    // theme-engine sets BOTH; cancelling only the unprefixed one would leave the
    // prefixed declaration live on any engine that honours it.
    expect(css).toMatch(
      /\[data-wallpaper\]\s+\.command-drawer\s+\.layer-surface\s*\{[^}]*-webkit-backdrop-filter:\s*none/,
    );
  });

  it('CommandDrawer actually carries the .command-drawer hook class', () => {
    // The CSS above matches nothing without this class on the drawer root, and
    // the failure is silent — the cards just start flickering again.
    expect(drawer).toMatch(/command-drawer/);
  });

  it('the hazard the override answers is still live in theme-engine', () => {
    // If this ever stops being true, [data-wallpaper] .layer-surface no longer
    // gets a backdrop-filter and the override above can be deleted. Pinned so
    // the override cannot outlive its reason and become cargo cult.
    expect(engine).toMatch(/\[data-wallpaper\]\s+\.layer-surface,?[\s\S]{0,200}?backdrop-filter:\s*blur\(/);
  });

  it('the override out-specifies theme-engine\'s injected rule', () => {
    // theme-engine injects `[data-wallpaper] .layer-surface` (0,2,0) after globals.css, so the override needs
    // the third compound (.command-drawer) to win.
    const override = css.match(
      /\[data-wallpaper\]\s+([^{]*?)\.layer-surface\s*\{[^}]*backdrop-filter:\s*none[^}]*\}/,
    );
    expect(override).not.toBeNull();
    expect(override![1].trim()).toBe('.command-drawer');
  });
});

// theme-engine also blurs `.in-view .bg-inset`, which both a grouped tool card and its assistant bubble carry:
// a nested live blur that re-rasterizes on every repaint. The carve-out lives in theme-engine's injected
// sheet, so it exists only while that blur does, and wins at (0,4,0) against (0,3,0).
describe('assistant-bubble cards opt out of nested glassmorphism', () => {
  const engine = stripTs(readSource(THEME_ENGINE));

  it('does not nest per-card blur inside an already-blurred assistant bubble', () => {
    expect(engine).toMatch(/\.assistant-bubble \.bg-inset\s*\{[^}]*backdrop-filter:\s*none/);
  });
});
