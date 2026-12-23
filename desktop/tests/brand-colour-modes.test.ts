import { describe, it, expect } from 'vitest';
import { readdirSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readSource } from './helpers/guard-scope';

/** Provider brand colours must be readable on every theme, including community ones: they key off
 *  `data-theme-mode` (from the manifest's `dark`), never built-in theme slugs, which leave community themes
 *  on the :root light set. The contrast audit script does not know brand colours. */

const stylesDir = resolve(__dirname, '..', 'src', 'renderer', 'styles');
const globalsCss = readSource(join(stylesDir, 'globals.css'));

/** Every `--brand-*: value` declaration inside the block opened by `selector`. */
function brandBlock(selector: string): Record<string, string> {
  const start = globalsCss.indexOf(selector);
  if (start === -1) throw new Error(`globals.css has no "${selector}" block`);
  const end = globalsCss.indexOf('\n}', start);
  const body = globalsCss.slice(start, end);
  return Object.fromEntries(
    [...body.matchAll(/--(brand-[a-z]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]),
  );
}

function luminance(hex: string): number {
  const h = hex.replace('#', '');
  const ch = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
  const lin = ch.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const modeLight = brandBlock('[data-theme-mode="light"] {');
const modeDark = brandBlock('[data-theme-mode="dark"] {');

describe('provider brand colours', () => {
  it('defines every brand in BOTH mode blocks, so no theme can fall through', () => {
    expect(Object.keys(modeLight).sort()).toEqual(Object.keys(modeDark).sort());
    expect(Object.keys(modeLight).length).toBeGreaterThanOrEqual(11);
  });

  it('puts the mode blocks AFTER the four slug blocks, so they win at equal weight', () => {
    // Both selectors are one attribute = specificity (0,1,0). Source order is the
    // only thing that decides, so a mode block moved above a slug block would
    // silently stop applying to the built-in themes.
    const lastSlug = Math.max(
      ...['light"], :root', 'dark"] {', 'midnight"] {', 'creme"] {'].map((s) =>
        globalsCss.indexOf(`[data-theme="${s}`),
      ),
    );
    expect(globalsCss.indexOf('[data-theme-mode="light"] {')).toBeGreaterThan(lastSlug);
    expect(globalsCss.indexOf('[data-theme-mode="dark"] {')).toBeGreaterThan(lastSlug);
  });

  it('leaves the four built-in themes on exactly the values they already had', () => {
    // The fix must be invisible on the shipped themes. If these ever diverge, the
    // mode block is quietly restyling a built-in theme.
    expect(brandBlock('[data-theme="light"], :root {')).toEqual(modeLight);
    expect(brandBlock('[data-theme="creme"] {')).toEqual(modeLight);
    expect(brandBlock('[data-theme="dark"] {')).toEqual(modeDark);
    expect(brandBlock('[data-theme="midnight"] {')).toEqual(modeDark);
  });

  it('is applied from the theme, not guessed from the slug', () => {
    const engine = readSource(
      resolve(__dirname, '..', 'src', 'renderer', 'themes', 'theme-engine.ts'),
    );
    expect(engine).toMatch(/setAttribute\('data-theme-mode',\s*theme\.dark \? 'dark' : 'light'\)/);
  });
});

// The published community themes, checked when the sibling checkout is present. Dark themes pass on the
// fixed sets; some LIGHT community themes (pale tinted panels) do not, because the light set is tuned to
// the built-in Light panel.
const themesRoot = resolve(__dirname, '..', '..', '..', 'wecoded-themes', 'themes');

/** Measures the FIXED sets; theme-engine's computeBrandTokens darkens per theme at runtime
 *  (tests/brand-colour-adjust.test.ts). Combinations still under 4.5:1 are listed by name, so the residue
 *  cannot grow or swap unnoticed. */
const KNOWN_LIGHT_THEME_GAP = new Set([
  ...['claude', 'openai', 'kimi', 'meta', 'mistral', 'perplexity'].map((b) => `cotton-candy-sky --brand-${b}`),
  ...['claude', 'openai', 'google', 'qwen', 'kimi', 'deepseek', 'meta', 'mistral', 'perplexity'].map((b) => `kuromi-dreamer --brand-${b}`),
  ...['claude', 'openai', 'kimi', 'meta', 'mistral', 'perplexity'].map((b) => `meadow-mist --brand-${b}`),
  ...['claude', 'mistral'].map((b) => `morning-rounds --brand-${b}`),
  ...['claude', 'kimi', 'meta', 'mistral'].map((b) => `strawberry-kitty --brand-${b}`),
]);

describe.skipIf(!existsSync(themesRoot))('published community themes', () => {
  const themes = (existsSync(themesRoot) ? readdirSync(themesRoot) : [])
    .filter((d) => existsSync(join(themesRoot, d, 'manifest.json')))
    .map((slug) => ({ slug, m: JSON.parse(readSource(join(themesRoot, slug, 'manifest.json'))) }))
    .filter((t) => typeof t.m.tokens?.panel === 'string' && t.m.tokens.panel.startsWith('#'));

  const measure = (t: { slug: string; m: any }) => {
    const set = t.m.dark ? modeDark : modeLight;
    return Object.entries(set)
      .filter(([, v]) => v.startsWith('#'))
      .map(([name, v]) => ({ name, value: v, ratio: contrast(v, t.m.tokens.panel) }));
  };

  const dark = themes.filter((t) => t.m.dark);

  it.each(dark.map((t) => t.slug))(
    '%s is a DARK theme and reads every brand colour at 4.5:1 — this is what the fix bought',
    (slug) => {
      const t = dark.find((x) => x.slug === slug)!;
      for (const r of measure(t)) {
        expect(r.ratio, `${slug} --${r.name} ${r.value} on ${t.m.tokens.panel}`).toBeGreaterThanOrEqual(4.5);
      }
    },
  );

  it('does not let the known light-theme gap grow', () => {
    const failing = themes.flatMap((t) =>
      measure(t).filter((r) => r.ratio < 4.5).map((r) => ({ key: `${t.slug} --${r.name}`, ratio: r.ratio })),
    );
    // Named so a regression says WHICH combination appeared.
    const unknown = failing.filter((f) => !KNOWN_LIGHT_THEME_GAP.has(f.key)).map((f) => `${f.key} ${f.ratio.toFixed(2)}:1`);
    expect(unknown, 'new brand colours under 4.5:1').toEqual([]);
    // Nothing may be outright illegible, even inside the known gap.
    for (const t of themes) {
      for (const r of measure(t)) {
        expect(r.ratio, `${t.slug} --${r.name} is below the 3:1 floor`).toBeGreaterThanOrEqual(3.0);
      }
    }
  });
});
