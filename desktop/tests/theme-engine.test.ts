import { describe, it, expect } from 'vitest';
import { buildTokenCSS, buildShapeCSS, buildBackgroundStyle, buildLayoutAttrs, buildPatternStyle, computeOverlayTokens, buildEffectLayers, computeTerminalSurface, hasBackgroundLayer, TERMINAL_WALLPAPER_OPACITY_FLOOR } from '../src/renderer/themes/theme-engine';

const TOKENS = {
  canvas: '#0D0F1A', panel: '#141726', inset: '#1F2440', well: '#0D0F1A',
  accent: '#7C6AF7', 'on-accent': '#FFFFFF',
  fg: '#C4BFFF', 'fg-2': '#9090C0', 'fg-dim': '#6060A0',
  'fg-muted': '#404070', 'fg-faint': '#282848',
  edge: '#2A2F55', 'edge-dim': '#2A2F5580',
  'scrollbar-thumb': '#2A2F55', 'scrollbar-hover': '#3A3F70',
};

describe('buildTokenCSS', () => {
  it('returns an object of CSS property → value pairs', () => {
    const result = buildTokenCSS(TOKENS);
    expect(result['--canvas']).toBe('#0D0F1A');
    expect(result['--accent']).toBe('#7C6AF7');
    expect(result['--on-accent']).toBe('#FFFFFF');
    expect(Object.keys(result)).toHaveLength(15);
  });
});

describe('buildShapeCSS', () => {
  it('returns radius CSS properties', () => {
    const result = buildShapeCSS({ 'radius-sm': '2px', 'radius-md': '4px', 'radius-lg': '8px', 'radius-full': '9999px' });
    expect(result['--radius-sm']).toBe('2px');
    expect(result['--radius-full']).toBe('9999px');
  });

  it('returns empty object for undefined shape', () => {
    expect(buildShapeCSS(undefined)).toEqual({});
  });

  it('skips empty string values and includes non-empty values', () => {
    const result = buildShapeCSS({ 'radius-sm': '', 'radius-md': '4px' });
    expect('--radius-sm' in result).toBe(false);
    expect(result['--radius-md']).toBe('4px');
  });
});

describe('buildBackgroundStyle', () => {
  it('returns gradient CSS for gradient type', () => {
    const result = buildBackgroundStyle({ type: 'gradient', value: 'linear-gradient(135deg, #000, #fff)' });
    expect(result?.background).toBe('linear-gradient(135deg, #000, #fff)');
  });

  it('returns image CSS for image type', () => {
    const result = buildBackgroundStyle({ type: 'image', value: 'https://example.com/bg.jpg' });
    expect(result?.backgroundImage).toBe('url("https://example.com/bg.jpg")');
    expect(result?.backgroundSize).toBe('cover');
  });

  it('returns solid CSS for solid type', () => {
    const result = buildBackgroundStyle({ type: 'solid', value: '#1a1a2e' });
    expect(result?.background).toBe('#1a1a2e');
  });

  it('passes opacity through to the result', () => {
    const result = buildBackgroundStyle({ type: 'solid', value: '#1a1a2e', opacity: 0.8 });
    expect(result?.opacity).toBe('0.8');
  });

  it('returns null for undefined background', () => {
    expect(buildBackgroundStyle(undefined)).toBeNull();
  });
});

describe('buildLayoutAttrs', () => {
  it('returns data attribute values for each layout field', () => {
    const result = buildLayoutAttrs({ 'input-style': 'floating', 'bubble-style': 'pill' });
    expect(result['data-input-style']).toBe('floating');
    expect(result['data-bubble-style']).toBe('pill');
    expect(result['data-header-style']).toBeUndefined();
  });

  it('returns empty object for undefined layout', () => {
    expect(buildLayoutAttrs(undefined)).toEqual({});
  });
});

describe('buildPatternStyle', () => {
  it('returns repeating background style for pattern', () => {
    const result = buildPatternStyle('theme-asset://hello-kitty/assets/bow.svg', 0.06);
    expect(result).not.toBeNull();
    expect(result!.backgroundImage).toContain('theme-asset://hello-kitty/assets/bow.svg');
    expect(result!.backgroundRepeat).toBe('repeat');
    expect(result!.opacity).toBe('0.06');
  });

  it('returns null when pattern is undefined', () => {
    expect(buildPatternStyle(undefined, 0.06)).toBeNull();
  });
});

describe('computeOverlayTokens — --on-destructive', () => {
  const derive = (destructive?: string) =>
    computeOverlayTokens(TOKENS, undefined, destructive ? { destructive } : undefined, false)[
      '--on-destructive'
    ];

  it('derives white for the default destructive', () => {
    // White on #DD4444 is 4.21:1 but near-black is worse (4.13:1): pick the better of the two,
    // not "white only if >= 4.5".
    expect(derive()).toBe('#FFFFFF');
  });

  it('the default destructive can carry an AA label at small text sizes', () => {
    // The destructive red itself must clear AA against its label (labels are 11-12px). The
    // property is pinned, not the hex.
    const tokens = computeOverlayTokens(TOKENS, undefined, undefined, false);
    const destructive = tokens['--destructive'];
    const onDestructive = tokens['--on-destructive'];

    const lum = (hex: string) => {
      const ch = (i: number) => {
        const c = parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16) / 255;
        return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * ch(0) + 0.7152 * ch(1) + 0.0722 * ch(2);
    };
    const [hi, lo] = lum(destructive) > lum(onDestructive)
      ? [lum(destructive), lum(onDestructive)]
      : [lum(onDestructive), lum(destructive)];

    expect((hi + 0.05) / (lo + 0.05)).toBeGreaterThanOrEqual(4.5);
    // The known-bad value must not come back.
    expect(destructive).not.toBe('#DD4444');
  });

  it('derives near-black when a pack overrides destructive with a pale color', () => {
    // The entire point of the token: --destructive is pack-overridable with no
    // contrast guard, so hardcoded white can vanish against a pastel red.
    expect(derive('#FFD1D1')).toBe('#1A1A1A');
    expect(derive('#F8A5A5')).toBe('#1A1A1A');
  });

  it('derives white when a pack overrides destructive with a deep color', () => {
    expect(derive('#7A0000')).toBe('#FFFFFF');
  });

  it('always picks whichever label actually reads better', () => {
    // Property check across the spectrum — never return the worse of the two.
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

    for (const d of ['#DD4444', '#FFD1D1', '#7A0000', '#C62828', '#FF8080', '#101010']) {
      const picked = derive(d);
      const other = picked === '#FFFFFF' ? '#1A1A1A' : '#FFFFFF';
      expect(ratio(picked, d), `${d} picked ${picked}`).toBeGreaterThanOrEqual(ratio(other, d));
    }
  });
});

describe('computeOverlayTokens — --link / --link-hover', () => {
  const derive = (tokens: typeof TOKENS) =>
    computeOverlayTokens(tokens, undefined, undefined, false);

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
  // The three surfaces the engine's deriveLink guarantees against — canvas
  // (prose), panel (tool cards/popups) and inset (the assistant bubble).
  const worstOf = (c: string, t: { canvas: string; panel: string; inset: string }) =>
    Math.min(ratio(c, t.canvas), ratio(c, t.panel), ratio(c, t.inset));

  it('honors a link declared by the theme instead of deriving one', () => {
    // The four built-ins declare hand-picked links; derivation must not stomp them.
    const result = derive({ ...TOKENS, link: '#2563EB', 'link-hover': '#1D4ED8' } as typeof TOKENS);
    expect(result['--link']).toBe('#2563EB');
    expect(result['--link-hover']).toBe('#1D4ED8');
  });

  it('derives link from accent when accent is far enough from fg', () => {
    // A pack declaring no link gets the accent nudged to AA, not :root's blue.
    const link = derive(TOKENS)['--link'];
    expect(link).not.toBe(TOKENS.accent);
    expect(worstOf(link, TOKENS)).toBeGreaterThanOrEqual(4.5);
  });

  it('leaves an already-readable accent alone', () => {
    // An accent that already reads keeps its exact colour.
    const readable = { ...TOKENS, accent: '#FFD166' };
    expect(worstOf(readable.accent, readable)).toBeGreaterThanOrEqual(4.5);
    expect(derive(readable)['--link']).toBe(readable.accent);
  });

  it('nudges a derived link that fails AA on the assistant bubble', () => {
    // The regression this fixes: the accent-vs-fg distance guard only asks
    // "distinguishable from body text", so kuromi-dreamer shipped a link at
    // 2.90:1. inset is the tight surface because it IS the assistant bubble.
    const dim = { ...TOKENS, accent: '#3A2F70' };
    expect(worstOf(dim.accent, dim)).toBeLessThan(4.5);
    expect(worstOf(derive(dim)['--link'], dim)).toBeGreaterThanOrEqual(4.5);
  });

  it('falls back to fg-2 when accent is too close to fg to read as a link', () => {
    // Themes that set accent == fg for high-contrast buttons would otherwise
    // render links invisible against prose. Same guard as --code. fg-2 is the
    // BASE here; the nudge may still lift it, so assert the source not the hex.
    const flat = { ...TOKENS, accent: TOKENS.fg, 'fg-2': '#B0B0E8' };
    expect(derive(flat)['--link']).toBe('#B0B0E8');
  });

  it('does not nudge a link the theme declared itself', () => {
    // A declared link is the author's explicit choice (creme's olive #5B4A1E is
    // deliberate). Silently correcting it would also make the audit's HARD link
    // rules unfailable, and a gate that cannot fail reports nothing.
    const bad = { ...TOKENS, link: '#1A1A2E' };
    expect(worstOf('#1A1A2E', bad)).toBeLessThan(4.5);
    expect(derive(bad)['--link']).toBe('#1A1A2E');
  });

  it('derives link-hover as link mixed 85% toward fg', () => {
    const out = derive(TOKENS);
    expect(out['--link-hover']).toBe(
      `color-mix(in oklab, ${out['--link']} 85%, ${TOKENS.fg})`,
    );
  });

  it('never leaves link undefined for any theme', () => {
    // Rule 15: nothing a component consumes may fall back to :root.
    expect(derive(TOKENS)['--link']).toBeTruthy();
    expect(derive(TOKENS)['--link-hover']).toBeTruthy();
  });

  it('stays in lockstep with the vendored audit rules', async () => {
    // Same pin as destructive-fg: feed the ENGINE's derived link to the audit.
    // If the two derivations drift apart, the audit green-lights a link the app
    // paints illegibly — which is exactly how these packs shipped sub-AA.
    const { createRequire } = await import('node:module');
    const require2 = createRequire(import.meta.url);
    const rules = require2('../scripts/vendor/contrast-rules.js');
    const palettes = {
      'dim accent':   { ...TOKENS, accent: '#3A2F70' },
      'bright accent': { ...TOKENS, accent: '#C0B4FF' },
      'light theme':  { ...TOKENS, canvas: '#F2F2F2', panel: '#EAEAEA', inset: '#D7D7D7', fg: '#1A1A1A', accent: '#2563EB' },
    };
    for (const [name, tokens] of Object.entries(palettes)) {
      const engineLink = computeOverlayTokens(tokens as typeof TOKENS, undefined, undefined, false)['--link'];
      const audited = rules.evaluate({ ...tokens, link: engineLink });
      for (const ruleName of ['link on canvas', 'link on panel', 'link on inset']) {
        const rule = audited.results.HARD.find((r: { rule: string }) => r.rule === ruleName);
        expect(rule, `${name}: ${ruleName} present`).toBeDefined();
        expect(rule.status, `${name}: ${ruleName} for engine value ${engineLink}`).toBe('PASS');
      }
    }
  });
});

describe('buildEffectLayers', () => {
  // `scan-lines` is a bare boolean, so intensity travels by CSS variable (the theme-builder
  // slider writes it): a literal alpha would silently ignore it.
  it('drives scanline alpha from --scanline-opacity, not a literal', () => {
    const { backgrounds } = buildEffectLayers({ 'scan-lines': true });
    expect(backgrounds).toHaveLength(1);
    expect(backgrounds[0]).toContain('var(--scanline-opacity');
    expect(backgrounds[0]).not.toMatch(/rgba?\(0,\s*0,\s*0,\s*0\.012\)/);
  });

  it('falls back to the historical 0.08 base, so existing themes are unchanged', () => {
    // 0.08 * 0.15 == 0.012, the literal this replaced.
    const { backgrounds } = buildEffectLayers({ 'scan-lines': true });
    expect(backgrounds[0]).toContain('calc(var(--scanline-opacity, 0.08) * 0.15)');
  });

  it('emits nothing when no effect is enabled', () => {
    expect(buildEffectLayers(undefined)).toEqual({ backgrounds: [], sizes: [] });
    expect(buildEffectLayers({}).backgrounds).toHaveLength(0);
    expect(buildEffectLayers({ 'scan-lines': false }).backgrounds).toHaveLength(0);
    expect(buildEffectLayers({ vignette: 0, noise: 0 }).backgrounds).toHaveLength(0);
  });

  it('interpolates vignette and noise intensities', () => {
    const { backgrounds, sizes } = buildEffectLayers({ vignette: 0.3, noise: 0.05 });
    expect(backgrounds[0]).toContain('rgba(0,0,0,0.3)');
    expect(backgrounds[1]).toContain("opacity='0.05'");
    expect(sizes).toEqual(['100% 100%', '200px 200px']);
  });

  it('keeps backgrounds and sizes index-aligned across every combination', () => {
    // They are joined into two parallel CSS lists; a length mismatch would
    // silently shift every layer's background-size onto the wrong layer.
    const combos = [
      { vignette: 0.2 },
      { 'scan-lines': true },
      { noise: 0.1 },
      { vignette: 0.2, 'scan-lines': true, noise: 0.1 },
    ];
    for (const c of combos) {
      const { backgrounds, sizes } = buildEffectLayers(c);
      expect(sizes).toHaveLength(backgrounds.length);
    }
  });
});

describe('--destructive-fg (text-on-surface variant)', () => {
  // --destructive cannot serve both as a fill and as text on the canvas at AA, hence two tokens.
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

  const THEMES: Record<string, { canvas: string; panel: string }> = {
    midnight: { canvas: '#0D1117', panel: '#161B22' },
    dark:     { canvas: '#111111', panel: '#191919' },
    light:    { canvas: '#F2F2F2', panel: '#EAEAEA' },
    creme:    { canvas: '#F6EEE1', panel: '#EBE1D1' },
    halftone: { canvas: '#08060e', panel: '#100e1c' },
  };

  for (const [name, { canvas, panel }] of Object.entries(THEMES)) {
    it(`clears AA on both canvas and panel for ${name}`, () => {
      const tokens = { ...TOKENS, canvas, panel } as typeof TOKENS;
      const fg = computeOverlayTokens(tokens, undefined, undefined, false)['--destructive-fg'];
      // Both surfaces, because destructive text appears on popups AND content.
      expect(ratio(fg, canvas), `${name} canvas`).toBeGreaterThanOrEqual(4.5);
      expect(ratio(fg, panel), `${name} panel`).toBeGreaterThanOrEqual(4.5);
    });
  }

  it('leaves --destructive untouched when it already reads as text', () => {
    // Light themes: the fill colour is already legible on the canvas, so the
    // derivation must be a no-op rather than gratuitously shifting the hue.
    const tokens = { ...TOKENS, canvas: '#F2F2F2', panel: '#EAEAEA' } as typeof TOKENS;
    const out = computeOverlayTokens(tokens, undefined, undefined, false);
    expect(out['--destructive-fg']).toBe(out['--destructive']);
  });

  it('lightens rather than darkens on dark themes', () => {
    // The direction is the whole point: darkening would make it worse.
    const tokens = { ...TOKENS, canvas: '#0D1117', panel: '#161B22' } as typeof TOKENS;
    const out = computeOverlayTokens(tokens, undefined, undefined, false);
    expect(lum(out['--destructive-fg'])).toBeGreaterThan(lum(out['--destructive']));
  });

  it('stays in lockstep with the vendored audit rules', async () => {
    // If the engine and the audit derive different values, the audit green-lights
    // a theme the app renders illegibly — the exact failure contrast-rules.js
    // exists to prevent, and how the dropped-pairs regression happened.
    const { createRequire } = await import('node:module');
    const require2 = createRequire(import.meta.url);
    const rules = require2('../scripts/vendor/contrast-rules.js');
    for (const [name, { canvas, panel }] of Object.entries(THEMES)) {
      const tokens = { ...TOKENS, canvas, panel } as typeof TOKENS;
      const overlay = computeOverlayTokens(tokens, undefined, undefined, false);
      const engineFg = overlay['--destructive-fg'];
      // Feed the ENGINE's value to the audit rather than letting the audit
      // derive its own — that is what pins them together. If the engine drifts
      // to a value the audit rejects, this fails.
      const audited = rules.evaluate({
        ...tokens,
        destructive: overlay['--destructive'],
        'destructive-fg': engineFg,
      });
      for (const ruleName of ['destructive-fg on canvas', 'destructive-fg on panel']) {
        const rule = audited.results.HARD.find((r: { rule: string }) => r.rule === ruleName);
        expect(rule, `${name}: ${ruleName} present`).toBeDefined();
        expect(rule.status, `${name}: ${ruleName} for engine value ${engineFg}`).toBe('PASS');
      }
    }
  });
});

// Under a wallpaper/gradient the terminal panel is at least 0.8 opaque; flat themes untouched.
describe('computeTerminalSurface — the terminal surface guarantee', () => {
  const image = { type: 'image' as const, value: 'theme-asset://x/wall.jpg' };

  it('flat theme (no background): --canvas at the historical 0.6 default', () => {
    expect(computeTerminalSurface(undefined)).toEqual({ backing: 'canvas', opacity: 0.6 });
  });

  it('flat theme honours its declared terminal-opacity unchanged, even below the floor', () => {
    expect(computeTerminalSurface({ type: 'solid', value: '#000', 'terminal-opacity': 0.4 }))
      .toEqual({ backing: 'canvas', opacity: 0.4 });
  });

  it('wallpaper theme with no declared opacity: --panel at the 0.8 floor', () => {
    expect(TERMINAL_WALLPAPER_OPACITY_FLOOR).toBe(0.8);
    expect(computeTerminalSurface(image)).toEqual({ backing: 'panel', opacity: 0.8 });
  });

  it('wallpaper theme declaring 0.4 is floored to 0.8; declaring 0.9 is honoured', () => {
    expect(computeTerminalSurface({ ...image, 'terminal-opacity': 0.4 }).opacity).toBe(0.8);
    expect(computeTerminalSurface({ ...image, 'terminal-opacity': 0.9 }).opacity).toBe(0.9);
    expect(computeTerminalSurface({ ...image, 'terminal-opacity': 1 }).opacity).toBe(1);
  });

  it('gradient themes count as a background layer, exactly like [data-wallpaper]', () => {
    const gradient = { type: 'gradient' as const, value: 'linear-gradient(#000, #fff)' };
    expect(hasBackgroundLayer(gradient)).toBe(true);
    expect(computeTerminalSurface(gradient)).toEqual({ backing: 'panel', opacity: 0.8 });
  });

  it('an image/gradient type with an EMPTY value is not a background layer (no wallpaper to read over)', () => {
    expect(hasBackgroundLayer({ type: 'image', value: '' })).toBe(false);
    expect(computeTerminalSurface({ type: 'image', value: '', 'terminal-opacity': 0.5 }))
      .toEqual({ backing: 'canvas', opacity: 0.5 });
  });
});
