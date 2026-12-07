/**
 * The "youcoded" name in the theme on show (Destin, 2026-12-07: "theme-derived gradient, kinda like
 * the different color variants on our site"). The brand guide's recipe (docs/brand/README.md →
 * Logo): Outfit 600, −3.5% tracking, "you" in a 100° two-colour gradient, "coded" in ink — the ink
 * here is the theme's own text colour, as the site does on dark themes.
 *
 * The site picks a pair by hand for each theme it shows (youcoded/docs/index.html, `BRAND`). A
 * community theme has none, so every other theme derives one from its accent: the accent held at a
 * readable lightness, then the same colour turned 40° round the colour wheel. A grey accent (Light,
 * Dark, Midnight) has no colour to turn, so it keeps the brand's own purple-to-pink.
 */
import React from 'react';
import { useTheme } from '../../state/theme-context';

/** The website's hand-picked pairs (index.html `BRAND`, approved 2026-10-04). */
const SITE_PAIRS: Record<string, [string, string]> = {
  'youcoded': ['#9D5BD0', '#D25AA0'],
  'youcoded-night': ['#9D5BD0', '#D25AA0'],
  'cotton-candy-sky': ['#9D5BD0', '#D25AA0'],
  'meadow-mist': ['#4D90B1', '#59A5A1'],
  'strawberry-kitty': ['#AF4F52', '#A55964'],
  'kuromi-dreamer': ['#A658A4', '#8059A5'],
  'golden-sunbreak': ['#72A559', '#A59A59'],
  'devils-garden': ['#B56049', '#A56459'],
  'halftone-dimension': ['#C95A86', '#7A7BC8'],
};
const BRAND_PAIR: [string, string] = ['#9D5BD0', '#D25AA0'];

/** 'site': the site's hand-picked pairs where they exist, the rule elsewhere; 'derived': the rule for every theme. */
export type WordmarkRule = 'site' | 'derived';
export const WORDMARK_RULE: WordmarkRule = 'site';

function hexToHsl(hex: string): [number, number, number] | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  const r = ((n >> 16) & 255) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, s, l];
}
const hsl = (h: number, s: number, l: number) => `hsl(${Math.round(((h % 360) + 360) % 360)} ${Math.round(s * 100)}% ${Math.round(l * 100)}%)`;

export function wordmarkPair(slug: string, accent: string, dark: boolean, rule: WordmarkRule = WORDMARK_RULE): [string, string] {
  if (rule === 'site' && SITE_PAIRS[slug]) return SITE_PAIRS[slug];
  const c = hexToHsl(accent);
  if (!c || c[1] < 0.18) return BRAND_PAIR;
  const [h, s] = c;
  // Readable on the theme's own background: lighter on dark themes, deeper on light ones.
  const l = dark ? 0.68 : 0.45;
  const sat = Math.min(Math.max(s, 0.45), 0.7);
  return [hsl(h, sat, l), hsl(h + 40, sat, l)];
}

export function ThemeWordmark({ className = '' }: { className?: string }) {
  const { activeTheme } = useTheme();
  const t = activeTheme;
  const [a, b] = wordmarkPair(t.slug, t.tokens.accent, !!t.dark);
  return (
    <span className={`brand-name ${className}`} style={{ color: 'var(--fg)' }} aria-label="YouCoded" role="img">
      <span className="brand-name__you" style={{ backgroundImage: `linear-gradient(100deg, ${a}, ${b})` }}>you</span>coded
    </span>
  );
}
