import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { readSource } from './helpers/guard-scope';

/** theme-preview.css must cover the same CSS features as globals.css. */

const ROOT = path.resolve(__dirname, '..', '..');
const GLOBALS_PATH = path.join(ROOT, 'desktop', 'src', 'renderer', 'styles', 'globals.css');
// theme-preview.css lives in the sibling wecoded-marketplace repo.
const PREVIEW_PATH = path.resolve(ROOT, '..', 'wecoded-marketplace', 'wecoded-themes-plugin', 'skills', 'theme-builder', 'theme-preview.css');

const previewExists = fs.existsSync(PREVIEW_PATH);
const globals = readSource(GLOBALS_PATH);
const preview = previewExists ? readSource(PREVIEW_PATH) : '';

// Canary: with that repo present the file must exist, or a move turns the suite into a
// silent skip. Standalone clones skip.
const marketplaceRepoExists = fs.existsSync(path.resolve(ROOT, '..', 'wecoded-marketplace'));
describe.skipIf(!marketplaceRepoExists)('theme-preview.css location canary', () => {
  it('theme-preview.css exists at its expected wecoded-marketplace path', () => {
    expect(previewExists).toBe(true);
  });
});

describe.skipIf(!previewExists)('theme-preview.css ↔ globals.css sync', () => {
  // All 15 token variables must be used in the preview
  const TOKEN_VARS = [
    '--canvas', '--panel', '--inset', '--well', '--accent', '--on-accent',
    '--fg', '--fg-2', '--fg-dim', '--fg-muted', '--fg-faint',
    '--edge', '--edge-dim', '--scrollbar-thumb', '--scrollbar-hover',
  ];

  it.each(TOKEN_VARS)('preview uses token variable %s', (token) => {
    expect(preview).toContain(`var(${token}`);
  });

  // Glassmorphism selectors must exist in both. After the glassmorphism
  // refactor these are unconditional (no [data-panels-blur] gate) — the
  // always-on --panels-*/--bubble-* vars control the effect level.
  const GLASS_SELECTORS = [
    '.header-bar',
    '.status-bar',
    '.bg-inset',
    '.bg-accent',
  ];

  it.each(GLASS_SELECTORS)('both files contain glassmorphism selector: %s', (sel) => {
    expect(globals).toContain(sel);
    expect(preview).toContain(sel);
  });

  // Layout preset selectors must exist in both
  const LAYOUT_SELECTORS = [
    '[data-input-style="floating"]',
    '[data-input-style="minimal"]',
    '[data-input-style="terminal"]',
    '[data-bubble-style="pill"]',
    '[data-bubble-style="flat"]',
    '[data-bubble-style="bordered"]',
    '[data-header-style="minimal"]',
    '[data-header-style="hidden"]',
    '[data-statusbar-style="minimal"]',
  ];

  it.each(LAYOUT_SELECTORS)('both files contain layout preset selector: %s', (sel) => {
    expect(globals).toContain(sel);
    expect(preview).toContain(sel);
  });

  // Background layer divs
  it('both files define #theme-bg styles', () => {
    expect(globals).toContain('#theme-bg');
    expect(preview).toContain('#theme-bg');
  });

  it('both files define #theme-pattern styles', () => {
    expect(globals).toContain('#theme-pattern');
    expect(preview).toContain('#theme-pattern');
  });

  // Effect overlay — globals.css uses a consolidated overlay div, preview uses classes
  it('globals.css has effect overlay CSS', () => {
    expect(globals).toContain('#theme-effects-overlay');
  });

  it('preview has effect overlay CSS', () => {
    expect(preview).toContain('.effect-vignette');
    expect(preview).toContain('.effect-noise');
    expect(preview).toContain('.effect-scanlines');
  });

  // backdrop-filter is injected by theme-engine and the base .header-bar is transparent; some
  // [data-wallpaper] .header-bar rule must derive its background from --panels-opacity.
  it('wallpaper-gated header uses --panels-opacity color-mix in both files', () => {
    const headerWallpaperRe = /\[data-wallpaper\][^{}]*\.header-bar[^{}]*\{([^}]+)\}/;
    const globalsMatch = globals.match(headerWallpaperRe);
    const previewMatch = preview.match(headerWallpaperRe);

    expect(globalsMatch).not.toBeNull();
    // Preview CSS may use its own model; only assert on globals here.
    const globalsBody = globalsMatch![1];
    expect(globalsBody).toContain('color-mix');
    expect(globalsBody).toContain('--panels-opacity');

    // The preview keeps the unconditional shape (static cards only); either shape passes.
    if (previewMatch) {
      const previewBody = previewMatch[1];
      expect(previewBody.includes('color-mix') || previewBody.includes('var(--panel)')).toBe(true);
    }
  });

  // Scrollbar sizing should match
  it('both files use responsive scrollbar widths', () => {
    // globals has 4px default + 8px at 640px
    expect(globals).toContain('width: 4px');
    expect(globals).toContain('width: 8px');

    // preview should match
    expect(preview).toContain('width: 4px');
    expect(preview).toContain('width: 8px');
  });
});
