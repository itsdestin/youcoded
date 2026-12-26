import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { validateTheme, computeOnAccent, luminance, sanitizeCSS, validateCommunityTheme, lintCustomCssSelectors, isAllowedGoogleFontUrl } from '../src/renderer/themes/theme-validator';
import { resolveAllAssetPaths } from '../src/renderer/themes/theme-asset-resolver';

// Checking a theme pack from another person before the app uses it. The refusals
// and the CSS/URL filters here are SAFETY checks: a pack must not be able to
// phone a stranger's server, run script, or break the page.

const MINIMAL_VALID = {
  name: 'Test Theme',
  slug: 'test-theme',
  dark: false,
  tokens: {
    canvas: '#F2F2F2', panel: '#EAEAEA', inset: '#E0E0E0', well: '#F7F7F7',
    accent: '#1A1A1A', 'on-accent': '#F2F2F2',
    fg: '#1A1A1A', 'fg-2': '#444444', 'fg-dim': '#666666',
    'fg-muted': '#888888', 'fg-faint': '#AAAAAA',
    edge: '#CFCFCF', 'edge-dim': '#DCDCDC80',
    'scrollbar-thumb': '#C0C0C0', 'scrollbar-hover': '#999999',
  },
};

describe('a theme pack is accepted or refused as a whole', () => {
  it('accepts a minimal pack and every optional extra the builder can add', () => {
    const extras: Record<string, unknown>[] = [
      {},
      { background: { type: 'image', value: 'assets/wallpaper.png', opacity: 0.85, 'panels-blur': 12, 'panels-opacity': 0.75, pattern: 'assets/pattern.svg', 'pattern-opacity': 0.06 } },
      { effects: { particles: 'custom', 'particle-shape': 'assets/heart.svg', 'particle-count': 40, 'particle-speed': 1.0, 'particle-drift': 0.5, 'particle-size-range': [8, 16] } },
      { icons: { send: 'assets/icon-send.svg' } },
      { mascot: { idle: 'assets/mascot-idle.svg', welcome: 'assets/mascot-welcome.svg' } },
      { cursor: 'assets/cursor.svg', scrollbar: { 'thumb-image': 'assets/thumb.svg', 'track-color': 'transparent' } },
    ];
    for (const e of extras) expect(() => validateTheme({ ...MINIMAL_VALID, ...e } as any)).not.toThrow();
  });

  // Installed themes still carry fields the app never applied; they must keep loading quietly.
  it('loads a theme that still sets icons, cursor and scrollbar, without a warning', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const theme = {
      ...MINIMAL_VALID,
      icons: { send: 'assets/icon-send.svg' },
      cursor: 'assets/cursor.svg',
      scrollbar: { 'thumb-image': 'assets/thumb.svg', 'track-color': 'transparent' },
    };
    expect(() => resolveAllAssetPaths(validateTheme(theme as any))).not.toThrow();
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('refuses a pack missing its name, slug, colour block or any single required colour, naming the gap', () => {
    expect(() => validateTheme({ ...MINIMAL_VALID, name: '' })).toThrow('name');
    expect(() => validateTheme({ ...MINIMAL_VALID, slug: '' })).toThrow('slug');
    const { canvas, ...rest } = MINIMAL_VALID.tokens;
    expect(() => validateTheme({ ...MINIMAL_VALID, tokens: rest as any })).toThrow('canvas');
    const { tokens, ...noTokens } = MINIMAL_VALID;
    expect(() => validateTheme(noTokens as any)).toThrow('tokens');
  });

  it('refuses a custom particle shape when the particles are not the custom kind', () => {
    expect(() => validateTheme({ ...MINIMAL_VALID, effects: { particles: 'rain', 'particle-shape': 'assets/heart.svg' } } as any)).toThrow('particle-shape');
  });

  it('only Google Fonts stylesheet addresses are accepted, and a bad one is dropped while the pack is kept', () => {
    expect(isAllowedGoogleFontUrl('https://fonts.googleapis.com/css2?family=Nunito:wght@400;600;700&display=swap')).toBe(true);
    expect(isAllowedGoogleFontUrl('https://fonts.googleapis.com/css?family=Roboto')).toBe(true);
    for (const u of [
      'https://evil.example/x.css', 'http://fonts.googleapis.com/css2?family=A', 'https://fonts.googleapis.com.evil.example/css2?family=A',
      'https://fonts.googleapis.com@evil.example/css2?family=A', 'https://fonts.googleapis.com/other', 'javascript:alert(1)', '//fonts.googleapis.com/css2?family=A',
      'https://fonts.googleapis.com/css2?family=A\\evil', '', undefined, 42,
    ]) expect(isAllowedGoogleFontUrl(u as unknown), String(u)).toBe(false);
    const t = validateTheme({ ...MINIMAL_VALID, font: { family: 'X', 'google-font-url': 'https://evil.example/x.css' } } as any);
    expect(t.font?.['google-font-url']).toBeUndefined();
    expect(t.font?.family).toBe('X');
  });

  it('a community pack\'s custom CSS is cleaned on the way in; a pack without any is left alone', () => {
    const cleaned = validateCommunityTheme({ ...MINIMAL_VALID, custom_css: '@import url("https://evil.com/spy.css"); .safe { color: red; }' } as any);
    expect(cleaned.custom_css).not.toContain('@import');
    expect(cleaned.custom_css).toContain('.safe { color: red; }');
    expect(validateCommunityTheme({ ...MINIMAL_VALID } as any).custom_css).toBeUndefined();
  });
});

describe('theme CSS cannot reach out, run script or sneak round the filter', () => {
  // Exact outputs for the plain cases: the filter's job is precisely "remove this, keep the rest".
  it.each([
    ['an @import', '@import url("https://evil.com/style.css"); body { color: red; }', ' body { color: red; }'],
    ['an @IMPORT in capitals', '@IMPORT url("https://evil.com/style.css"); body {}', ' body {}'],
    ['an external url()', 'body { background: url(https://evil.com/img.png); }', 'body { background: url(/* blocked */); }'],
    ['a protocol-relative url()', 'body { background: url(//evil.com/img.png); }', 'body { background: url(/* blocked */); }'],
    ['expression()', 'div { width: expression(document.body.clientWidth); }', 'div { width: /* blocked */; }'],
  ])('removes %s and keeps the rest', (_n, css, expected) => {
    expect(sanitizeCSS(css)).toBe(expected);
  });

  it('removes javascript: addresses and -moz-binding but keeps neighbouring rules', () => {
    const js = sanitizeCSS('body { background: url("javascript:alert(1)"); }');
    expect(js).toContain('/* blocked */');
    expect(js).not.toContain('javascript');
    const moz = sanitizeCSS('div { -moz-binding: url("xbl-evil.xml"); color: red; }');
    expect(moz).not.toContain('-moz-binding');
    expect(moz).toContain('color: red');
  });

  const NET = /https?:\/\/|\/\/evil/i;
  it('blocks every disguise for a web address: split or escaped keywords, image-set, src(), @font-face', () => {
    const attacks = [
      '@imp@import a;ort "https://evil.example/x.css"; body{color:red}',
      '@\\69mport "https://evil.example/x.css"; a{}',
      'a{background:image-set("https://evil.example/p.png" 1x)}',
      'a{background:-webkit-image-set("https://evil.example/p.png" 1x)}',
      'a{background:image-set(url(https://evil.example/p.png) 1x)}',
      'a{background:src("https://evil.example/p.png")}',
      'a{background:u\\72l(https://evil.example/p.png)}',
      'a{background:url(\\68ttps://evil.example/p.png)}',
      'a{background:url("\\68 ttps://evil.example/p.png")}',
      'a{background:\\75rl(HTTP://evil.example/p.png)}',
      '@font-face{font-family:x;src:url(https://evil.example/f.woff2)}',
    ];
    for (const css of attacks) {
      const out = sanitizeCSS(css);
      expect(out, css).not.toMatch(NET);
      expect(out, css).not.toMatch(/@import/i);
    }
    expect(sanitizeCSS(attacks[0])).toContain('body{color:red}');
  });

  it('blocks addresses a browser reads as another computer or another scheme', () => {
    for (const u of ['\\\\evil.example/p.png', '/\\evil.example/p.png', ' //evil.example/p.png', 'ht\ttps://evil.example/p.png', 'file:///etc/passwd', 'ftp://evil.example/p']) {
      const out = sanitizeCSS(`a{background:url("${u.replace(/\\/g, '\\\\')}")}`); // CSS-escape backslashes so the browser decodes back to `u`
      expect(out).toContain('url(');
      expect(out).not.toMatch(/evil|passwd/);
    }
  });

  it('keeps local pictures, plain CSS, and comments or text that merely mention an address, byte for byte', () => {
    const css = [
      'a{background:url(theme-asset://s/a.png)} b{background:image-set("theme-asset://s/b.png" 1x)} c{filter:url(#f)} d{background:url(img/x.png)}',
      'e{background:url("data:image/svg+xml;utf8,<svg xmlns=\'http://www.w3.org/2000/svg\'/>")}',
      '.panel { backdrop-filter: blur(12px); border-radius: 8px; color: var(--fg); }',
      '/* see https://example.com */ a::after{content:"https://example.com"}',
      'body { background: url("theme-asset://slug/assets/bg.png"); }',
      'body { background: url("data:image/svg+xml,..."); }',
    ];
    for (const c of css) expect(sanitizeCSS(c)).toBe(c);
  });

  it('leaves the CSS of every shipped and sample theme untouched, so nobody sees a change', () => {
    const roots = ['../src/renderer/themes/builtin', '../src/renderer/dev/workbench/fixtures/themes'];
    const files: string[] = [];
    for (const r of roots) {
      const dir = path.resolve(__dirname, r);
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.isFile() && e.name.endsWith('.json')) files.push(path.join(dir, e.name));
        if (e.isDirectory() && fs.existsSync(path.join(dir, e.name, 'manifest.json'))) files.push(path.join(dir, e.name, 'manifest.json'));
      }
    }
    expect(files.length).toBeGreaterThan(5);
    for (const f of files) {
      const css = JSON.parse(fs.readFileSync(f, 'utf8')).custom_css;
      if (typeof css === 'string') expect(sanitizeCSS(css), f).toBe(css);
    }
  });
});

describe('the label colour and the dead-selector warning', () => {
  it('labels on dark accents are white, on light and mid-range accents black; odd input never crashes', () => {
    for (const c of ['#1A1A1A', '#0D0F1A']) expect(computeOnAccent(c)).toBe('#FFFFFF');
    for (const c of ['#F2F2F2', '#FFFFFF', '#D4D4D4', '#7C6AF7', '#FF7700']) expect(computeOnAccent(c)).toBe('#000000');
    expect(luminance('#FFFFFF')).toBeCloseTo(1.0);
    expect(luminance('#000000')).toBeCloseTo(0.0);
    expect(luminance('rgb(255,255,255)')).toBe(0);
    expect(luminance('#FFF')).toBe(0);
  });

  // A rule that does nothing is worse than a wrong rule: a pack once styled
  // classes the app never emits and looked broken for no visible reason.
  const capture = (css: string): string[] => {
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (msg: string) => { warnings.push(msg); };
    try { lintCustomCssSelectors(css, 'test-theme'); } finally { console.warn = original; }
    return warnings;
  };

  it('warns once per dead class (naming the replacement when there is one) and stays quiet for real hooks', () => {
    const dead = capture('.chat-bubble.user { color: red; }').find((w) => w.includes('".chat-bubble"'));
    expect(dead).toContain('.user-bubble / .assistant-bubble');
    const send = capture('.send-btn { box-shadow: 0 0 12px red; }');
    expect(send).toHaveLength(1);
    expect(send[0]).toContain('send-btn');
    expect(capture('.send-btn { color: red; } .send-btn:hover { color: blue; }')).toHaveLength(1);

    for (const ok of [
      '.user-bubble { border: 1px solid red; }', '.assistant-bubble { border-left: 3px solid red; }',
      '.header-bar { border-color: red; } .input-bar-container { border-color: red; }', '.bg-accent { box-shadow: 0 0 20px red; }',
      "::-webkit-scrollbar-thumb { background-image: url('assets/x.svg'); }", '',
    ]) expect(capture(ok), ok).toEqual([]);
    // Class-like text inside a url() value is not scanned as a selector; the one warning is for `.foo-bar` itself.
    expect(capture(".foo-bar { background-image: url('assets/a.b.svg'); }")).toHaveLength(1);
  });
});
