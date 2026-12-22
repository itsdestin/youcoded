/**
 * The "youcoded" name in the current theme (docs/brand/README.md → Logo): "you" is a two-colour
 * gradient from the accent turned 40°, "coded" the theme's ink. A grey accent keeps the brand
 * purple-to-pink.
 */
import React from 'react';
import { useTheme } from '../../state/theme-context';

const BRAND_PAIR: [string, string] = ['#9D5BD0', '#D25AA0'];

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

function wordmarkPair(accent: string, dark: boolean): [string, string] {
  const c = hexToHsl(accent);
  if (!c || c[1] < 0.18) return BRAND_PAIR;
  const [h, s] = c;
  // Readable on the theme's background.
  const l = dark ? 0.68 : 0.45;
  const sat = Math.min(Math.max(s, 0.45), 0.7);
  return [hsl(h, sat, l), hsl(h + 40, sat, l)];
}

export function ThemeWordmark({ className = '' }: { className?: string }) {
  const { activeTheme } = useTheme();
  const t = activeTheme;
  const [a, b] = wordmarkPair(t.tokens.accent, !!t.dark);
  return (
    <span className={`brand-name ${className}`} style={{ color: 'var(--fg)' }} aria-label="YouCoded" role="img">
      <span className="brand-name__you" style={{ backgroundImage: `linear-gradient(100deg, ${a}, ${b})` }}>you</span>coded
    </span>
  );
}
