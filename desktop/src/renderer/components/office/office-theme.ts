// The theme Office's editors wear. They run on their own sealed origin, so the host posts the
// live tokens into the frame and the add-on's bridge (yc-bridge.js) maps them onto the editor's
// CSS variables. Its own watcher, so a theme switch reaches an open document.

import { PAGES_SOLID_ATTR } from '../../themes/look-overrides';

const TOKENS = [
  'canvas', 'panel', 'inset', 'well', 'accent', 'on-accent',
  'fg', 'fg-2', 'fg-dim', 'fg-muted', 'fg-faint', 'edge', 'edge-dim', 'link',
  'radius-sm', 'radius-md', 'radius-lg', 'radius-xl', 'font-sans',
    // The editor's scrollbars wear the app's own thumb colours.
  'scrollbar-thumb', 'scrollbar-hover',
] as const;

export const OFFICE_THEME_MESSAGE = 'yc:office-theme';
export const OFFICE_MODE_MESSAGE = 'yc:office-mode';

export interface OfficeTheme {
  tokens: Record<string, string>;
  dark: boolean;
  /** A wallpaper theme: the editor's bands go see-through over it. */
  wallpaper: boolean;
  panelsOpacity: number;
  panelsBlur: number;
  /** The theme's web-font stylesheets, so the editor can load the same font. */
  fontLinks: string[];
}

/** Relative luminance of a `#rrggbb` / `rgb()` colour, 0 (black) to 1 (white). */
function luminance(color: string): number | null {
  let r: number, g: number, b: number;
  const hex = /^#([0-9a-f]{6})/i.exec(color);
  const rgb = /^rgba?\(\s*(\d+)[ ,]+(\d+)[ ,]+(\d+)/i.exec(color);
  if (hex) { const n = parseInt(hex[1], 16); r = (n >> 16) & 255; g = (n >> 8) & 255; b = n & 255; }
  else if (rgb) { r = +rgb[1]; g = +rgb[2]; b = +rgb[3]; }
  else return null;
  const lin = (c: number) => { const v = c / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

export function readOfficeTheme(root: HTMLElement = document.documentElement): OfficeTheme {
  const cs = getComputedStyle(root);
  const tokens: Record<string, string> = {};
  for (const t of TOKENS) {
    const v = cs.getPropertyValue(`--${t}`).trim();
    if (v) tokens[t] = v;
  }
    // Dark by the PANEL's colour: some community themes leave color-scheme unset.
  const lum = luminance(tokens.panel ?? '');
  const scheme = cs.colorScheme || cs.getPropertyValue('color-scheme').trim();
  return {
    tokens,
    dark: lum !== null ? lum < 0.3 : /dark/.test(scheme),
    fontLinks: [...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"][href^="https://fonts.googleapis.com/"]')].map((l) => l.href),
        // Also the "background behind pages" switch: with it off, the editor paints its own bands.
    wallpaper: root.hasAttribute('data-wallpaper') && !root.hasAttribute(PAGES_SOLID_ATTR),
    panelsOpacity: Number.parseFloat(cs.getPropertyValue('--panels-opacity')) || 1,
    // Reduced effects zeroes this at the source (theme-engine), so the editor follows.
    panelsBlur: Number.parseFloat(cs.getPropertyValue('--panels-blur')) || 0,
  };
}

/** The theme's Google stylesheets through the editor origin's font route (its CSP keeps it
 *  offline). Only fonts.googleapis.com css2 links: main's route refuses the rest. */
export function editorFontLinks(links: string[], origin: string): string[] {
  return links
    .filter((l) => {
      try {
        const u = new URL(l);
        return u.protocol === 'https:' && u.hostname === 'fonts.googleapis.com' && u.pathname === '/css2' && !u.username && !u.password && !u.port;
      } catch { return false; }
    })
    .map((l) => `${origin}/yc-fonts/css?u=${encodeURIComponent(l)}`);
}

/** Calls back with a fresh theme whenever anything the editor wears changes. Compares the whole
 *  OfficeTheme: Pages' watcher misses scrollbar, wallpaper and glass-only changes. */
export function watchOfficeTheme(onChange: (theme: OfficeTheme) => void): () => void {
  let last = JSON.stringify(readOfficeTheme());
  const check = () => {
    const next = readOfficeTheme();
    const key = JSON.stringify(next);
    if (key !== last) { last = key; onChange(next); }
  };
  const mo = new MutationObserver(check);
  mo.observe(document.documentElement, { attributes: true });
  mo.observe(document.body, { attributes: true });
  return () => mo.disconnect();
}
