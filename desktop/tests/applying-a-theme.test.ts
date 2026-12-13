import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { buildTokenCSS, buildShapeCSS, buildBackgroundStyle, buildLayoutAttrs, buildPatternStyle, computeOverlayTokens, buildEffectLayers, computeTerminalSurface, hasBackgroundLayer, TERMINAL_WALLPAPER_OPACITY_FLOOR } from '../src/renderer/themes/theme-engine';

// Applying a theme: how a theme pack's choices become what the screen paints.
// Everything here is the real engine; the only outside piece is the vendored
// contrast audit, which the engine must stay in step with.

const TOKENS = {
  canvas: '#0D0F1A', panel: '#141726', inset: '#1F2440', well: '#0D0F1A',
  accent: '#7C6AF7', 'on-accent': '#FFFFFF',
  fg: '#C4BFFF', 'fg-2': '#9090C0', 'fg-dim': '#6060A0',
  'fg-muted': '#404070', 'fg-faint': '#282848',
  edge: '#2A2F55', 'edge-dim': '#2A2F5580',
  'scrollbar-thumb': '#2A2F55', 'scrollbar-hover': '#3A3F70',
};
type Tokens = typeof TOKENS;

const lum = (hex: string) => {
  const ch = (i: number) => {
    const c = parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * ch(0) + 0.7152 * ch(1) + 0.0722 * ch(2);
};
const ratio = (a: string, b: string) => {
  const [hi, lo] = lum(a) > lum(b) ? [lum(a), lum(b)] : [lum(b), lum(a)];
  return (hi + 0.05) / (lo + 0.05);
};
const overlay = (tokens: Tokens, destructive?: string) =>
  computeOverlayTokens(tokens, undefined, destructive ? { destructive } : undefined, false);
const audit = createRequire(import.meta.url)('../scripts/vendor/contrast-rules.js');
const auditRule = (res: any, name: string) => res.results.HARD.find((r: { rule: string }) => r.rule === name);

describe('a theme pack\'s choices become the app\'s paint variables', () => {
  it('colours, corner shapes, wallpaper, pattern and layout switches all come through', () => {
    const tokens = buildTokenCSS(TOKENS);
    expect(tokens['--canvas']).toBe('#0D0F1A');
    expect(tokens['--on-accent']).toBe('#FFFFFF');
    expect(Object.keys(tokens)).toHaveLength(15);

    // Empty shape values are skipped so the app default shows; no shape at all gives nothing.
    const shape = buildShapeCSS({ 'radius-sm': '', 'radius-md': '4px', 'radius-full': '9999px' } as any);
    expect('--radius-sm' in shape).toBe(false);
    expect(shape['--radius-md']).toBe('4px');
    expect(buildShapeCSS(undefined)).toEqual({});

    expect(buildBackgroundStyle({ type: 'gradient', value: 'linear-gradient(#000, #fff)' })?.background).toBe('linear-gradient(#000, #fff)');
    const img = buildBackgroundStyle({ type: 'image', value: 'https://example.com/bg.jpg' });
    expect(img?.backgroundImage).toBe('url("https://example.com/bg.jpg")');
    expect(img?.backgroundSize).toBe('cover');
    expect(buildBackgroundStyle({ type: 'solid', value: '#1a1a2e', opacity: 0.8 })?.opacity).toBe('0.8');
    expect(buildBackgroundStyle(undefined)).toBeNull();

    const pattern = buildPatternStyle('theme-asset://kitty/assets/bow.svg', 0.06)!;
    expect(pattern.backgroundImage).toContain('theme-asset://kitty/assets/bow.svg');
    expect(pattern.backgroundRepeat).toBe('repeat');
    expect(pattern.opacity).toBe('0.06');
    expect(buildPatternStyle(undefined, 0.06)).toBeNull();

    const layout = buildLayoutAttrs({ 'input-style': 'floating', 'bubble-style': 'pill' } as any);
    expect(layout['data-input-style']).toBe('floating');
    expect(layout['data-bubble-style']).toBe('pill');
    expect(layout['data-header-style']).toBeUndefined();
    expect(buildLayoutAttrs(undefined)).toEqual({});
  });
});

describe('the danger button stays readable whatever red a pack picks', () => {
  it('the default red carries a white label and clears the 4.5 reading bar', () => {
    const o = overlay(TOKENS);
    expect(o['--on-destructive']).toBe('#FFFFFF');
    // WHY the property not the hex: the old default #DD4444 could not clear 4.5 with any label.
    expect(ratio(o['--destructive'], o['--on-destructive'])).toBeGreaterThanOrEqual(4.5);
    expect(o['--destructive']).not.toBe('#DD4444');
  });

  it('pale reds get a dark label, deep reds a white one, and the better label always wins', () => {
    expect(overlay(TOKENS, '#FFD1D1')['--on-destructive']).toBe('#1A1A1A');
    expect(overlay(TOKENS, '#F8A5A5')['--on-destructive']).toBe('#1A1A1A');
    expect(overlay(TOKENS, '#7A0000')['--on-destructive']).toBe('#FFFFFF');
    for (const d of ['#DD4444', '#FFD1D1', '#7A0000', '#C62828', '#FF8080', '#101010']) {
      const picked = overlay(TOKENS, d)['--on-destructive'];
      const other = picked === '#FFFFFF' ? '#1A1A1A' : '#FFFFFF';
      expect(ratio(picked, d), `${d} picked ${picked}`).toBeGreaterThanOrEqual(ratio(other, d));
    }
  });
});

describe('danger text is readable on every shipped theme surface', () => {
  const SURFACES: Record<string, { canvas: string; panel: string }> = {
    midnight: { canvas: '#0D1117', panel: '#161B22' },
    dark: { canvas: '#111111', panel: '#191919' },
    light: { canvas: '#F2F2F2', panel: '#EAEAEA' },
    creme: { canvas: '#F6EEE1', panel: '#EBE1D1' },
    halftone: { canvas: '#08060e', panel: '#100e1c' },
  };

  it('clears the reading bar on canvas and panel, is untouched on light, lightens on dark, and matches the audit', () => {
    for (const [name, s] of Object.entries(SURFACES)) {
      const tokens = { ...TOKENS, ...s };
      const o = overlay(tokens);
      expect(ratio(o['--destructive-fg'], s.canvas), `${name} canvas`).toBeGreaterThanOrEqual(4.5);
      expect(ratio(o['--destructive-fg'], s.panel), `${name} panel`).toBeGreaterThanOrEqual(4.5);
      // WHY: feed the ENGINE's value to the audit; if the two derivations drift the audit would pass an unreadable theme.
      const res = audit.evaluate({ ...tokens, destructive: o['--destructive'], 'destructive-fg': o['--destructive-fg'] });
      for (const rule of ['destructive-fg on canvas', 'destructive-fg on panel']) {
        expect(auditRule(res, rule), `${name}: ${rule} present`).toBeDefined();
        expect(auditRule(res, rule).status, `${name}: ${rule}`).toBe('PASS');
      }
    }
    const light = overlay({ ...TOKENS, ...SURFACES.light });
    expect(light['--destructive-fg']).toBe(light['--destructive']);
    const dark = overlay({ ...TOKENS, ...SURFACES.midnight });
    expect(lum(dark['--destructive-fg'])).toBeGreaterThan(lum(dark['--destructive']));
  });
});

describe('links are readable on every surface a pack paints', () => {
  const worst = (c: string, t: Tokens) => Math.min(ratio(c, t.canvas), ratio(c, t.panel), ratio(c, t.inset));

  it('a link the pack declared is used exactly as written, even a poor one', () => {
    const declared = overlay({ ...TOKENS, link: '#2563EB', 'link-hover': '#1D4ED8' } as Tokens);
    expect(declared['--link']).toBe('#2563EB');
    expect(declared['--link-hover']).toBe('#1D4ED8');
    const bad = { ...TOKENS, link: '#1A1A2E' } as Tokens;
    expect(worst('#1A1A2E', bad)).toBeLessThan(4.5);
    expect(overlay(bad)['--link']).toBe('#1A1A2E'); // the author's choice is not silently corrected
  });

  it('without a declared link, one is derived from the accent and nudged to be readable only when needed', () => {
    const derived = overlay(TOKENS)['--link'];
    expect(derived).not.toBe(TOKENS.accent); // this accent scores under 4.5 on the assistant bubble
    expect(worst(derived, TOKENS)).toBeGreaterThanOrEqual(4.5);

    const readable = { ...TOKENS, accent: '#FFD166' };
    expect(overlay(readable)['--link']).toBe(readable.accent);

    const dim = { ...TOKENS, accent: '#3A2F70' };
    expect(worst(dim.accent, dim)).toBeLessThan(4.5);
    expect(worst(overlay(dim)['--link'], dim)).toBeGreaterThanOrEqual(4.5);
  });

  it('an accent too close to body text falls back to the secondary text colour', () => {
    expect(overlay({ ...TOKENS, accent: TOKENS.fg, 'fg-2': '#B0B0E8' })['--link']).toBe('#B0B0E8');
  });

  it('the hover colour is the link mixed toward body text, and neither is ever empty', () => {
    const o = overlay(TOKENS);
    expect(o['--link-hover']).toBe(`color-mix(in oklab, ${o['--link']} 85%, ${TOKENS.fg})`);
    expect(o['--link']).toBeTruthy();
  });

  it('matches what the contrast audit accepts, for dim, bright and light palettes', () => {
    const palettes = {
      dim: { ...TOKENS, accent: '#3A2F70' },
      bright: { ...TOKENS, accent: '#C0B4FF' },
      light: { ...TOKENS, canvas: '#F2F2F2', panel: '#EAEAEA', inset: '#D7D7D7', fg: '#1A1A1A', accent: '#2563EB' },
    };
    for (const [name, tokens] of Object.entries(palettes)) {
      const link = overlay(tokens)['--link'];
      const res = audit.evaluate({ ...tokens, link });
      for (const rule of ['link on canvas', 'link on panel', 'link on inset']) {
        expect(auditRule(res, rule), `${name}: ${rule} present`).toBeDefined();
        expect(auditRule(res, rule).status, `${name}: ${rule} for ${link}`).toBe('PASS');
      }
    }
  });
});

describe('screen effects and the terminal backdrop', () => {
  it('scanline strength follows the pack\'s own setting, and nothing is emitted when effects are off', () => {
    const { backgrounds } = buildEffectLayers({ 'scan-lines': true });
    expect(backgrounds).toHaveLength(1);
    // WHY: a baked-in literal would make the theme builder's intensity slider work in preview and do nothing in the app.
    expect(backgrounds[0]).toContain('calc(var(--scanline-opacity, 0.08) * 0.15)');
    expect(backgrounds[0]).not.toMatch(/rgba?\(0,\s*0,\s*0,\s*0\.012\)/);

    expect(buildEffectLayers(undefined)).toEqual({ backgrounds: [], sizes: [] });
    for (const off of [{}, { 'scan-lines': false }, { vignette: 0, noise: 0 }]) expect(buildEffectLayers(off).backgrounds).toHaveLength(0);

    const vn = buildEffectLayers({ vignette: 0.3, noise: 0.05 });
    expect(vn.backgrounds[0]).toContain('rgba(0,0,0,0.3)');
    expect(vn.backgrounds[1]).toContain("opacity='0.05'");
    expect(vn.sizes).toEqual(['100% 100%', '200px 200px']);
  });

  it('layer lists and size lists always line up, so no size lands on the wrong layer', () => {
    for (const c of [{ vignette: 0.2 }, { 'scan-lines': true }, { noise: 0.1 }, { vignette: 0.2, 'scan-lines': true, noise: 0.1 }]) {
      const { backgrounds, sizes } = buildEffectLayers(c);
      expect(sizes).toHaveLength(backgrounds.length);
    }
  });

  it('flat themes keep their own terminal opacity; wallpaper and gradient themes are held at the floor', () => {
    const image = { type: 'image' as const, value: 'theme-asset://x/wall.jpg' };
    expect(computeTerminalSurface(undefined)).toEqual({ backing: 'canvas', opacity: 0.6 });
    expect(computeTerminalSurface({ type: 'solid', value: '#000', 'terminal-opacity': 0.4 })).toEqual({ backing: 'canvas', opacity: 0.4 });

    expect(TERMINAL_WALLPAPER_OPACITY_FLOOR).toBe(0.8);
    expect(computeTerminalSurface(image)).toEqual({ backing: 'panel', opacity: 0.8 });
    expect(computeTerminalSurface({ ...image, 'terminal-opacity': 0.4 }).opacity).toBe(0.8);
    expect(computeTerminalSurface({ ...image, 'terminal-opacity': 0.9 }).opacity).toBe(0.9);
    expect(computeTerminalSurface({ ...image, 'terminal-opacity': 1 }).opacity).toBe(1);

    const gradient = { type: 'gradient' as const, value: 'linear-gradient(#000, #fff)' };
    expect(hasBackgroundLayer(gradient)).toBe(true);
    expect(computeTerminalSurface(gradient)).toEqual({ backing: 'panel', opacity: 0.8 });

    // An image type with no file has no wallpaper to read over, so it counts as flat.
    expect(hasBackgroundLayer({ type: 'image', value: '' })).toBe(false);
    expect(computeTerminalSurface({ type: 'image', value: '', 'terminal-opacity': 0.5 })).toEqual({ backing: 'canvas', opacity: 0.5 });
  });
});
