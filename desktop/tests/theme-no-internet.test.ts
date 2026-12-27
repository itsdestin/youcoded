// @vitest-environment jsdom
// A theme names nothing on the internet, in any field, its stylesheet or its pictures.
import { describe, expect, it } from 'vitest';
import { cleanTheme, loadsFromInternet, sanitizeCSS } from '../src/renderer/themes/theme-validator';
import { sanitizeRigSvg } from '../src/renderer/components/mascot/sanitize-rig-svg';

describe('theme values', () => {
  it('drops an address from every field and keeps what only draws', () => {
    const theme: Record<string, any> = {
      name: 'T', dark: true, description: 'see https://example.com',
      tokens: { canvas: 'url(https://x.test/a)', fg: '#fff', panel: 'u\\72l(//x.test)' },
      shape: { radius: '4px' },
      background: { type: 'image', value: 'https://x.test/w.png', pattern: '//x.test/p.svg', 'terminal-value': 'x"), url(https://x.test/p.png), url("' },
      effects: { 'particle-shape': '\\\\host\\share\\p.png' },
      mascot: { idle: 'assets/a.svg', rig: 'data:image/png;base64,iVBOR//w0KGgo=' },
      overlay: { scrim: 'image-set("https://x.test/a" 1x)' },
      font: { family: "'Nunito', sans-serif", 'google-font-url': 'https://fonts.googleapis.com/css2?family=Nunito' },
    };
    cleanTheme(theme);
    expect(JSON.stringify([theme.tokens, theme.background, theme.effects, theme.overlay])).not.toMatch(/x\.test|host/);
    expect(theme.tokens.fg).toBe('#fff');
    expect(theme.shape.radius).toBe('4px');
    expect(theme.mascot).toEqual({ idle: 'assets/a.svg', rig: 'data:image/png;base64,iVBOR//w0KGgo=' });
    expect(theme.font['google-font-url']).toContain('fonts.googleapis.com');
    expect(theme.description).toBe('see https://example.com');
  });
  it('a stylesheet cannot hand an address to a picture function through a custom property', () => {
    for (const css of [':root{--a:"https://x.test/a"} b{background-image:image-set(var(--a) 1x)}', 'b{--a:"\\2f\\2f x.test/a"}', "b{--a:'HTTPS://x.test'}"]) {
      expect(sanitizeCSS(css), css).not.toMatch(/x\.test/);
    }
    const plain = 'b::after{content:"note: hello";background:url("theme-asset://t/a.png")}';
    expect(sanitizeCSS(plain)).toBe(plain);
    expect(loadsFromInternet('linear-gradient(90deg, rgb(0 0 0 / 50%), #fff)')).toBe(false);
  });
  it('a mascot picture may only name its own parts', () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect id="a" width="2" height="2" style="fill:u\\72l(https://x.test/1)"/>'
      + '<rect width="2" height="2" fill="url(https://x.test/2)" mask="u\\72l(//x.test/3)" filter="url( \'x.svg#f\')"/><rect width="2" height="2" fill="url(#g)"/></svg>';
    const out = sanitizeRigSvg(svg)!;
    expect(out).not.toMatch(/x\.test|x\.svg/);
    expect(out).toContain('url(#g)');
  });
});
