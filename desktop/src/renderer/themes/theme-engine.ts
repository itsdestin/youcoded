import type { ThemeTokens, ThemeShape, ThemeFont, ThemeBackground, ThemeLayout, ThemeEffects, ThemeOverlay, ThemeDefinition, ChromeStyle } from './theme-types';
// Dev-only `?chrome=` override; a no-op in production (workbench-mode.ts).
import { workbenchChromeStyle } from '../workbench-mode';
import { isAllowedGoogleFontUrl, sanitizeCSS } from './theme-validator';

/** A real layer behind the chrome: wallpaper image or gradient. Stamps `[data-wallpaper]`
 *  (gating every glass rule in globals.css) and picks the terminal surface. A `panels-blur`
 *  on a solid theme does not count: nothing is behind the canvas. */
export function hasBackgroundLayer(bg: ThemeBackground | undefined): boolean {
  return (bg?.type === 'image' || bg?.type === 'gradient') && !!bg.value;
}

/** Under a wallpaper the terminal paints the PANEL colour at no less than this opacity, so
 *  Claude Code's text reads over any image. Flat themes keep --canvas and their own
 *  `terminal-opacity`. */
export const TERMINAL_WALLPAPER_OPACITY_FLOOR = 0.8;
const TERMINAL_DEFAULT_OPACITY = 0.6;

interface TerminalSurface {
  /** Which theme token xterm paints as its OPAQUE background, and what the
   *  grid container / `.xterm-viewport` fill with. */
  backing: 'panel' | 'canvas';
  /** The grid container's opacity (`--terminal-xterm-opacity`). */
  opacity: number;
}

/** The ONE place the terminal's surface is decided. applyThemeToDom writes it as CSS vars;
 *  TerminalView calls it for the token name, since xterm needs a resolved colour, not var().
 *  A floor, not a fixed value: a pack may ask for more solidity, never less. */
export function computeTerminalSurface(bg: ThemeBackground | undefined, reducedEffects = false): TerminalSurface {
  const declared = bg?.['terminal-opacity'] ?? TERMINAL_DEFAULT_OPACITY;
  // Reduced effects makes every surface solid, terminal included; the backing token is unchanged.
  if (reducedEffects) return { backing: hasBackgroundLayer(bg) ? 'panel' : 'canvas', opacity: 1 };
  if (!hasBackgroundLayer(bg)) return { backing: 'canvas', opacity: declared };
  return { backing: 'panel', opacity: Math.max(declared, TERMINAL_WALLPAPER_OPACITY_FLOOR) };
}

/** CSS custom properties for the colour tokens. */
export function buildTokenCSS(tokens: ThemeTokens): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(tokens)) {
    if (typeof value !== 'string') continue;
    result[`--${key}`] = value;
  }
  return result;
}

/** Returns CSS custom property map for shape radius variables. */
export function buildShapeCSS(shape: ThemeShape | undefined): Record<string, string> {
  if (!shape) return {};
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(shape)) {
    if (value) result[`--${key}`] = value;
  }
  return result;
}

/** Returns inline style properties for the #theme-bg div. Null if no background defined. */
export function buildBackgroundStyle(bg: ThemeBackground | undefined): Record<string, string> | null {
  if (!bg) return null;
  if (bg.type === 'solid') return { background: bg.value, opacity: String(bg.opacity ?? 1) };
  if (bg.type === 'gradient') return { background: bg.value, opacity: String(bg.opacity ?? 1) };
  if (bg.type === 'image') return {
    backgroundImage: `url("${bg.value}")`,
    backgroundSize: 'cover',
    backgroundPosition: 'center',
    opacity: String(bg.opacity ?? 1),
  };
  return null;
}

/** Returns inline style properties for the #theme-pattern div. Null if no pattern. */
export function buildPatternStyle(
  pattern: string | undefined,
  opacity: number | undefined,
): Record<string, string> | null {
  if (!pattern) return null;
  return {
    backgroundImage: `url("${pattern}")`,
    backgroundRepeat: 'repeat',
    backgroundSize: 'auto',
    opacity: String(opacity ?? 0.06),
  };
}

const GOOGLE_FONT_LINK_ID = 'theme-google-font';

/** Injects or removes a Google Fonts <link> in <head>. Returns the font-family string if set. */
export function applyThemeFont(font: ThemeFont | undefined): string | null {
  let linkEl = document.getElementById(GOOGLE_FONT_LINK_ID) as HTMLLinkElement | null;

  if (!font) {
    // No theme font: remove any earlier link
    if (linkEl) linkEl.remove();
    return null;
  }

  // Checked again although validateTheme drops bad addresses: this is where the link is
  // created, and no theme may point the app at an arbitrary stylesheet.
  const url = isAllowedGoogleFontUrl(font['google-font-url']) ? font['google-font-url'] : undefined;
  if (url) {
    if (!linkEl) {
      linkEl = document.createElement('link');
      linkEl.id = GOOGLE_FONT_LINK_ID;
      linkEl.rel = 'stylesheet';
      document.head.appendChild(linkEl);
    }
    linkEl.href = url;
  } else if (linkEl) {
    linkEl.remove();
  }

  if (font.family) {
    document.documentElement.style.setProperty('--font-sans', font.family);
    document.documentElement.style.setProperty('--font-mono', font.mono ?? font.family);
    return font.family;
  }

  return null;
}

/** data-* attributes to set on <body>.
 *  `chromeOverride` is the Workbench's `?chrome=` switch (null in production); it replaces
 *  the theme's own chrome-style. */
export function buildLayoutAttrs(
  layout: ThemeLayout | undefined,
  chromeOverride?: ChromeStyle | null,
): Record<string, string> {
  const result: Record<string, string> = {};
  const chrome = chromeOverride ?? layout?.['chrome-style'];
  if (chrome) result['data-chrome-style'] = chrome;
  if (!layout) return result;
  if (layout['input-style']) result['data-input-style'] = layout['input-style'];
  if (layout['bubble-style']) result['data-bubble-style'] = layout['bubble-style'];
  if (layout['header-style']) result['data-header-style'] = layout['header-style'];
  if (layout['statusbar-style']) result['data-statusbar-style'] = layout['statusbar-style'];
  return result;
}

const EFFECTS_OVERLAY_ID = 'theme-effects-overlay';

/** The background layers and sizes an effects block produces. Pure and exported so a test
 *  can pin the strings (they must stay in step with the theme-builder preview). */
export function buildEffectLayers(
  effects: ThemeEffects | undefined,
): { backgrounds: string[]; sizes: string[] } {
  const backgrounds: string[] = [];
  const sizes: string[] = [];
  if (!effects) return { backgrounds, sizes };

  // Vignette — opacity baked into radial gradient endpoint
  const vignetteVal = effects.vignette ?? 0;
  if (vignetteVal > 0) {
    backgrounds.push(`radial-gradient(ellipse at center, transparent 40%, rgba(0,0,0,${vignetteVal}) 100%)`);
    sizes.push('100% 100%');
  }

  // Scanlines: line alpha is (--scanline-opacity x 0.15). The var() matters: `scan-lines` is
  // a bare boolean, and the theme-builder's intensity slider sets --scanline-opacity in
  // custom_css. It resolves at computed-value time, so an inline style is fine.
  if (effects['scan-lines']) {
    const lineAlpha = 'calc(var(--scanline-opacity, 0.08) * 0.15)';
    backgrounds.push(
      `repeating-linear-gradient(0deg, transparent, transparent 1px, rgb(0 0 0 / ${lineAlpha}) 1px, rgb(0 0 0 / ${lineAlpha}) 2px)`,
    );
    sizes.push('100% 100%');
  }

  // Noise — opacity baked into SVG rect attribute
  const noiseVal = effects.noise ?? 0;
  if (noiseVal > 0) {
    const noiseSvg = `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='200' height='200'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.85' numOctaves='4' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)' opacity='${noiseVal}'/%3E%3C/svg%3E`;
    backgrounds.push(`url("${noiseSvg}")`);
    sizes.push('200px 200px');
  }

  return { backgrounds, sizes };
}

function applyEffects(effects: ThemeEffects | undefined): void {
  const { backgrounds, sizes } = buildEffectLayers(effects);

  if (backgrounds.length === 0) {
    document.getElementById(EFFECTS_OVERLAY_ID)?.remove();
    return;
  }

  let div = document.getElementById(EFFECTS_OVERLAY_ID);
  if (!div) {
    div = document.createElement('div');
    div.id = EFFECTS_OVERLAY_ID;
    document.body.appendChild(div);
  }
  div.style.backgroundImage = backgrounds.join(', ');
  div.style.backgroundSize = sizes.join(', ');
  div.style.backgroundRepeat = backgrounds.map(() => 'repeat').join(', ');
}

/** Parses a hex color string (#RRGGBB) into [r, g, b] components (0-255). */
function parseHex(hex: string): [number, number, number] {
  const clean = hex.replace(/^#/, '');
  return [
    parseInt(clean.slice(0, 2), 16) || 0,
    parseInt(clean.slice(2, 4), 16) || 0,
    parseInt(clean.slice(4, 6), 16) || 0,
  ];
}

/** Relative luminance of an [r, g, b] triplet (0-255) — WCAG 2.0 formula. */
function rgbLuminance(r: number, g: number, b: number): number {
  const toLinear = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

/** WCAG 2.0 contrast ratio of two hex colours. Mirrors scripts/audit-theme-contrast.mjs
 *  so runtime derivation and the CI audit agree. */
function contrastRatio(hexA: string, hexB: string): number {
  const lA = rgbLuminance(...parseHex(hexA));
  const lB = rgbLuminance(...parseHex(hexB));
  const [hi, lo] = lA > lB ? [lA, lB] : [lB, lA];
  return (hi + 0.05) / (lo + 0.05);
}

function toHex(r: number, g: number, b: number): string {
  return '#' + [r, g, b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('').toUpperCase();
}

/** Linear RGB blend of two hexes. t=0 returns a, t=1 returns b. */
function mixHex(a: string, b: string, t: number): string {
  const [ar, ag, ab] = parseHex(a);
  const [br, bg, bb] = parseHex(b);
  return toHex(ar + (br - ar) * t, ag + (bg - ag) * t, ab + (bb - ab) * t);
}

/**
 * The destructive colour used as TEXT on the theme's surfaces.
 *
 * Separate from --destructive, which is a FILL (its label needs contrast against it, so it
 * wants to be dark); text on a dark canvas wants to be light. No single red passes AA both
 * ways. Mixed toward white/black until it clears 4.5:1 on canvas and panel; unchanged when
 * it already does.
 */
function deriveDestructiveFg(destructive: string, canvas: string, panel: string): string {
  const worst = (c: string) => Math.min(contrastRatio(c, canvas), contrastRatio(c, panel));
  if (worst(destructive) >= 4.5) return destructive;
  const target = rgbLuminance(...parseHex(canvas)) < 0.5 ? '#FFFFFF' : '#000000';
  // 2% steps keep it recognisably the pack's red; pure target only for a pathological pack.
  for (let t = 0.02; t <= 1.0001; t += 0.02) {
    const candidate = mixHex(destructive, target, t);
    if (worst(candidate) >= 4.5) return candidate;
  }
  return target;
}

/** The amber every warning starts from (Tailwind amber-400). */
export const WARNING_BASE = '#FBBF24';

/**
 * The amber a warning is painted in on this theme: one fixed amber all but vanishes on pale
 * themes, and themes are user-installable. Mixed toward white/black until it clears 4.5:1 on
 * canvas, panel, inset AND the inset/panel blend (the warning card is `bg-inset/50` on a
 * panel); unchanged when it already does.
 */
function deriveWarningFg(canvas: string, panel: string, inset: string): string {
  const blend = mixHex(inset, panel, 0.5);
  const worst = (c: string) => Math.min(
    contrastRatio(c, canvas), contrastRatio(c, panel),
    contrastRatio(c, inset), contrastRatio(c, blend),
  );
  if (worst(WARNING_BASE) >= 4.5) return WARNING_BASE;
  const target = rgbLuminance(...parseHex(canvas)) < 0.5 ? '#FFFFFF' : '#000000';
  for (let t = 0.02; t <= 1.0001; t += 0.02) {
    const candidate = mixHex(WARNING_BASE, target, t);
    if (worst(candidate) >= 4.5) return candidate;
  }
  return target;
}

/**
 * Nudges a DERIVED link colour until it clears 4.5:1 on canvas, panel and inset; "differs
 * from body text" does not mean readable. Inset is included because most links sit in the
 * assistant bubble (`bg-inset`); `well` never holds a link.
 *
 * A pack that declares `link` is never overridden: that is author intent, and overriding it
 * would make the audit's hard link rules unfailable.
 */
function deriveLink(base: string, canvas: string, panel: string, inset: string): string {
  const worst = (c: string) =>
    Math.min(contrastRatio(c, canvas), contrastRatio(c, panel), contrastRatio(c, inset));
  if (worst(base) >= 4.5) return base;
  const target = rgbLuminance(...parseHex(canvas)) < 0.5 ? '#FFFFFF' : '#000000';
  for (let t = 0.02; t <= 1.0001; t += 0.02) {
    const candidate = mixHex(base, target, t);
    if (worst(candidate) >= 4.5) return candidate;
  }
  return target;
}

/**
/**
 * Provider brand colours, as hex.
 * A copy of globals.css's two [data-theme-mode] blocks, because CSS variables can't be read
 * back without a style recalc on every theme switch. tests/brand-colour-adjust.test.ts pins
 * them equal. --brand-grok is `var(--fg-2)` and follows the theme.
 */
export const BRAND_BASE: Record<'light' | 'dark', Record<string, string>> = {
  light: {
    claude: '#C2410C', openai: '#047857', google: '#1D4ED8', qwen: '#6D28D9', kimi: '#0E7490',
    deepseek: '#1D4ED8', meta: '#0064E0', mistral: '#C2410C', cohere: '#9F1239', perplexity: '#0F766E', antigravity: '#1A5FD8',
  },
  dark: {
    claude: '#FB923C', openai: '#10A37F', google: '#60A5FA', qwen: '#A78BFA', kimi: '#22D3EE',
    deepseek: '#60A5FA', meta: '#38BDF8', mistral: '#FB923C', cohere: '#F59E0B', perplexity: '#2DD4BF', antigravity: '#4D94FF',
  },
};

/**
 * Brand colours adjusted to read on THIS theme (tinted panels can drop them below 4.5:1).
 * Mixed toward black/white (keeps the hue) until they clear it on canvas and panel; unchanged
 * when already readable. Inset is deliberately not checked: it would move colours on the
 * built-in Light theme.
 */
export function computeBrandTokens(
  tokens: Pick<ThemeTokens, 'canvas' | 'panel'>,
  dark: boolean,
): Record<string, string> {
  // Theme data is user-supplied and this runs on every theme switch, so it must never throw:
  // an unmeasurable surface leaves the fixed colours.
  const surface = (c: unknown): string | null => {
    if (typeof c !== 'string') return null;
    // #RRGGBBAA is read by its first six digits, ignoring transparency.
    const m = /^#([0-9a-f]{3}|[0-9a-f]{6})(?:[0-9a-f]{2})?$/i.exec(c.trim());
    if (!m) return null;
    const h = m[1].length === 3 ? m[1].replace(/./g, (d) => d + d) : m[1];
    return '#' + h.toUpperCase();
  };
  const canvas = surface(tokens?.canvas);
  const panel = surface(tokens?.panel);
  const baseSet = BRAND_BASE[dark ? 'dark' : 'light'];
  if (!canvas || !panel) return Object.fromEntries(Object.entries(baseSet).map(([n, v]) => [`--brand-${n}`, v]));
  const worst = (c: string) => Math.min(contrastRatio(c, canvas), contrastRatio(c, panel));
  const target = dark ? '#FFFFFF' : '#000000';
  const out: Record<string, string> = {};
  for (const [name, base] of Object.entries(baseSet)) {
    let color = base;
    if (worst(base) < 4.5) {
      color = target;
      for (let t = 0.02; t <= 1.0001; t += 0.02) {
        const candidate = mixHex(base, target, t);
        if (worst(candidate) >= 4.5) { color = candidate; break; }
      }
    }
    out[`--brand-${name}`] = color;
  }
  return out;
}

/** Overlay CSS variables (scrim, shadow, destructive, warning, code, link) from the theme's
 *  tokens. Blur and opacity are set by applyThemeToDom, not here. */
export function computeOverlayTokens(
  tokens: ThemeTokens,
  _background: ThemeBackground | undefined,
  overlay: ThemeOverlay | undefined,
  _reducedEffects: boolean,
): Record<string, string> {
  const [canvasR, canvasG, canvasB] = parseHex(tokens.canvas);
  const lum = rgbLuminance(canvasR, canvasG, canvasB);

  // Scrim: canvas darkened toward black; light themes need it darker.
  const scrimMix = lum > 0.2 ? 0.3 : 0.4;
  const scrimR = Math.round(canvasR * scrimMix);
  const scrimG = Math.round(canvasG * scrimMix);
  const scrimB = Math.round(canvasB * scrimMix);

  // Light themes need heavier shadows; dark ones rely on borders.
  const shadowStrength = overlay?.['shadow-strength'] ?? (lum > 0.2 ? 0.2 : 0.1);

  // Inline code takes the accent, or fg-2 when accent is too close to fg (some themes use
  // accent == fg, which would hide code in prose).
  const [fgR, fgG, fgB] = parseHex(tokens.fg);
  const [accR, accG, accB] = parseHex(tokens.accent);
  const accentFgDistance = Math.sqrt(
    (accR - fgR) ** 2 + (accG - fgG) ** 2 + (accB - fgB) ** 2,
  );
  const code = accentFgDistance > 40 ? tokens.accent : tokens['fg-2'];

  // Links: same accent-vs-fg guard, then deriveLink for readability. A declared `link` wins.
  const link = tokens.link
    ?? deriveLink(
      accentFgDistance > 40 ? tokens.accent : tokens['fg-2'],
      tokens.canvas,
      tokens.panel,
      tokens.inset,
    );
  const linkHover = tokens['link-hover'] ?? `color-mix(in oklab, ${link} 85%, ${tokens.fg})`;

  // Label colour on filled --destructive: packs can override the red with no contrast guard,
  // so pick whichever of white / near-black reads better (max contrast, not a threshold).
  // The default red must keep AA with white: danger labels are 11-12px.
  const destructive = overlay?.destructive ?? '#C62828';
  const onDestructive =
    contrastRatio('#FFFFFF', destructive) >= contrastRatio('#1A1A1A', destructive)
      ? '#FFFFFF'
      : '#1A1A1A';

  const result: Record<string, string> = {
    '--scrim': overlay?.scrim ?? `rgba(${scrimR}, ${scrimG}, ${scrimB}, 0.5)`,
    '--scrim-heavy': overlay?.['scrim-heavy'] ?? `rgba(${scrimR}, ${scrimG}, ${scrimB}, 0.7)`,
    '--shadow-strength': String(shadowStrength),
    '--destructive': destructive,
    '--destructive-dim': `rgba(${parseHex(destructive).join(', ')}, 0.15)`,
    '--on-destructive': onDestructive,
    // Text-on-surface variant (deriveDestructiveFg).
    '--destructive-fg': deriveDestructiveFg(destructive, tokens.canvas, tokens.panel),
    '--warning-fg': deriveWarningFg(tokens.canvas, tokens.panel, tokens.inset),
    '--code': code,
    '--link': link,
    '--link-hover': linkHover,
  };

  return result;
}

/** Opacity for a theme that declares blur without opacity: keeps it translucent. */
const IMPLICIT_GLASS_OPACITY = 0.77;

const LAYOUT_ATTRS = ['data-chrome-style', 'data-input-style', 'data-bubble-style', 'data-header-style', 'data-statusbar-style'] as const;

// Reduced Effects rules in globals.css cannot reach a theme's custom_css, which may animate
// permanent chrome forever. So the selectors the theme itself animates are cancelled, only
// while the setting is on. Matches -webkit-animation too (sanitizeCSS keeps vendor
// prefixes); skips `animation: none`.
const ANIMATION_DECL = /(^|[\s;{])(-webkit-)?animation(-name)?\s*:\s*(?!none\b)/;

/** `animation: none !important` for every selector a theme's <style> animates. Reads cssText
 *  because jsdom does not expand shorthands. selectorText is checked BEFORE cssRules: jsdom
 *  gives every style rule an empty (truthy) cssRules. */
function buildReducedOverrides(styleEl: HTMLStyleElement): string {
  const sheet = styleEl.sheet as CSSStyleSheet | null;
  if (!sheet) return '';
  const selectors = new Set<string>();
  const walk = (rules: CSSRuleList) => {
    for (const rule of Array.from(rules)) {
      const style = rule as CSSStyleRule;
      if (style.selectorText) {
        if (ANIMATION_DECL.test(style.cssText)) selectors.add(style.selectorText);
        continue;
      }
      const nested = (rule as CSSGroupingRule).cssRules;
      if (nested) walk(nested); // @media/@supports/@keyframes, …
    }
  };
  try { walk(sheet.cssRules); } catch { return ''; } // a cross-origin sheet would throw; ours never is
  return Array.from(selectors).map((s) => `${s} { animation: none !important; }`).join('\n');
}

/** The 'float' chrome style's frost (styles/float-chrome.css draws the rest).
 *  Here because this sheet is written only with a wallpaper, Reduced effects off and blur
 *  above zero. Fixed amounts, not panelsBlur: the approved look, and at a theme's 20px+ blur
 *  the small controls would read as solid. Literal px: Chromium does not repaint a blur
 *  written through a variable. Every selector is gated on the float style. */
const FLOAT_CHROME_GLASS = `
    [data-wallpaper] [data-chrome-style='float'] :is(
      .header-bar > .header-controls-left > button:not(.session-strip),
      .header-bar > .header-controls-left > div:not(.wide-view-toggle) > button,
      .header-bar > .header-controls-right > div > button,
      .header-bar .wide-view-toggle,
      .session-strip,
      .quick-chip, .quick-chip-edit,
      .status-bar > button, .status-bar .status-chip
    ),
    [data-wallpaper] [data-chrome-style='float'] .session-menu.glass-overlay:not(.phone-page) {
      backdrop-filter: blur(6px) saturate(1.1) !important;
      -webkit-backdrop-filter: blur(6px) saturate(1.1) !important;
    }
    [data-wallpaper] [data-chrome-style='float'] .header-bar .wide-view-toggle-indicator {
      backdrop-filter: blur(8px);
      -webkit-backdrop-filter: blur(8px);
    }
    /* The message box and the big sheets are read through: heavier frost. */
    [data-wallpaper] [data-chrome-style='float'] .input-bar-container form,
    [data-wallpaper] [data-chrome-style='float'] .framed-shell > .drawer-pane,
    [data-wallpaper] [data-chrome-style='float'] .screen-pane {
      backdrop-filter: blur(16px) saturate(1.15) !important;
      -webkit-backdrop-filter: blur(16px) saturate(1.15) !important;
    }
    /* The session menu turns see-through only while it is frosted. */
    [data-wallpaper] [data-chrome-style='float'] .session-menu.glass-overlay:not(.phone-page) {
      background-color: color-mix(in srgb, var(--inset) 24%, transparent) !important;
    }
    [data-wallpaper] [data-chrome-style='float'] .session-menu:not(.phone-page) :is(.bg-inset, .bg-panel) {
      background-color: color-mix(in srgb, var(--panel) 26%, transparent) !important;
    }`;

/** iPhone only: moves the session menu's frost onto a ::before layer.
 *  WebKit draws no blur on an element whose ancestor is blurred, so the menu's frosted search
 *  box would not blur. A ::before is not its ancestor. Desktop and Android nest blurs fine. */
const IOS_MENU_GLASS = (panelsBlur: number) => `
    html[data-phone-os="ios"][data-wallpaper] .session-menu.session-menu.glass-overlay {
      backdrop-filter: none !important;
      -webkit-backdrop-filter: none !important;
    }
    html[data-phone-os="ios"][data-wallpaper] .session-menu.glass-overlay::before {
      content: ''; position: absolute; inset: 0; z-index: -1; border-radius: inherit; pointer-events: none;
      backdrop-filter: blur(${panelsBlur}px) saturate(1.2);
      -webkit-backdrop-filter: blur(${panelsBlur}px) saturate(1.2);
    }
    html[data-phone-os="ios"][data-wallpaper] [data-chrome-style='float'] .session-menu.glass-overlay::before {
      backdrop-filter: blur(6px) saturate(1.1);
      -webkit-backdrop-filter: blur(6px) saturate(1.1);
    }`;

/** Applies a ThemeDefinition to the live DOM (renderer only). `reducedEffects` makes
 *  surfaces solid and drops blur, vignette, noise and scan-lines. */
export function applyThemeToDom(theme: ThemeDefinition, reducedEffects = false): void {
  const root = document.documentElement;
  const body = document.body;

  // 1. data-theme attribute (drives the [data-theme] CSS blocks as fallback)
  root.setAttribute('data-theme', theme.slug);

  // 1b. data-theme-mode: light/dark without naming a slug. globals.css [data-theme="…"] blocks
  //     match only built-in slugs, so a dark community theme would otherwise inherit the light
  //     values (e.g. provider brand colours).
  root.setAttribute('data-theme-mode', theme.dark ? 'dark' : 'light');

  // 2. Color tokens as CSS custom properties on :root
  for (const [prop, value] of Object.entries(buildTokenCSS(theme.tokens))) {
    root.style.setProperty(prop, value);
  }

  // 3. Shape radius overrides
  // Clear every radius first so a theme that sets none doesn't inherit the previous corners.
  for (const key of ['radius', 'radius-sm', 'radius-md', 'radius-lg', 'radius-xl', 'radius-2xl', 'radius-full']) {
    root.style.removeProperty(`--${key}`);
  }
  for (const [prop, value] of Object.entries(buildShapeCSS(theme.shape))) {
    root.style.setProperty(prop, value);
  }

  // 4. Glass vars. Blur and opacity are independent; 0px blur + opacity 1 is a no-op.
  //    Reduced effects forces blur to 0 and panels/bubbles fully solid.
  const rawPanelsBlur = theme.background?.['panels-blur'] ?? 0;
  const rawBubbleBlur = theme.background?.['bubble-blur'] ?? 0;
  const panelsBlur = reducedEffects ? 0 : rawPanelsBlur;
  const bubbleBlur = reducedEffects ? 0 : rawBubbleBlur;
  // Solid, not merely unblurred, under Reduced effects: otherwise the wallpaper shows sharp
  // behind text. Solid also needs no frosting, the main drawing cost without a GPU.
  const panelsOpacity = reducedEffects ? 1 : theme.background?.['panels-opacity']
    ?? (rawPanelsBlur > 0 ? IMPLICIT_GLASS_OPACITY : 1);
  const bubbleOpacity = reducedEffects ? 1 : theme.background?.['bubble-opacity']
    ?? (rawBubbleBlur > 0 ? IMPLICIT_GLASS_OPACITY : 1);

  root.style.setProperty('--panels-blur', `${panelsBlur}px`);
  root.style.setProperty('--panels-opacity', String(panelsOpacity));
  root.style.setProperty('--bubble-blur', `${bubbleBlur}px`);
  root.style.setProperty('--bubble-opacity', String(bubbleOpacity));

  // Terminal vars, read directly by TerminalView. Reduced effects zeros the blur and leaves
  // brightness alone.
  const rawTerminalBlur = theme.background?.['terminal-blur'] ?? 8;
  const terminalBlur = reducedEffects ? 0 : rawTerminalBlur;
  // Backing and opacity come from computeTerminalSurface so TerminalView can't disagree.
  // `--terminal-backing` also fills `.xterm-viewport` (globals.css), below the last cell row.
  const terminalSurface = computeTerminalSurface(theme.background, reducedEffects);
  const terminalBrightness = theme.background?.['terminal-brightness'] ?? 0.86;
  root.style.setProperty('--terminal-xterm-opacity', String(terminalSurface.opacity));
  root.style.setProperty('--terminal-backing', `var(--${terminalSurface.backing})`);
  root.style.setProperty('--terminal-bg-blur', `${terminalBlur}px`);
  root.style.setProperty('--terminal-bg-brightness', String(terminalBrightness));

  if (reducedEffects) {
    root.setAttribute('data-reduced-effects', '');
  } else {
    root.removeAttribute('data-reduced-effects');
  }

  // 4b. Overlay tokens (authors override via `overlay`). Concrete rgba() values, not
  //     color-mix, for Android WebView.
  for (const [prop, value] of Object.entries(computeOverlayTokens(theme.tokens, theme.background, theme.overlay, reducedEffects))) {
    root.style.setProperty(prop, value);
  }

  // 4c. Provider brand colours readable on this theme. Always written, so switching never
  //     leaves a stale colour. Built-ins ('youcoded-core') are skipped on purpose: their look
  //     is approved, and adjusting would move Creme's Claude orange. Removing the inline
  //     values lets the CSS ones win.
  const isBuiltin = (theme as { source?: string }).source === 'youcoded-core';
  const brand = computeBrandTokens(theme.tokens, theme.dark);
  for (const [prop, value] of Object.entries(brand)) {
    if (isBuiltin) root.style.removeProperty(prop);
    else root.style.setProperty(prop, value);
  }

  // 5. [data-wallpaper] gates app-shell transparency and glass. The image itself is drawn by
  //    the #theme-bg div, NOT on body: a body background paints over the z-index:-1
  //    #theme-pattern layer and hides it.
  const bg = theme.background;
  // Gradients count too, or the bg-canvas app shell paints over the gradient layer.
  if (hasBackgroundLayer(bg)) {
    root.setAttribute('data-wallpaper', '');
  } else {
    root.removeAttribute('data-wallpaper');
  }
  // Keep body's background clear (see step 5).
  body.style.backgroundImage = '';
  body.style.backgroundSize = '';
  body.style.backgroundPosition = '';
  body.style.backgroundRepeat = '';

  // 6. Layout data attributes on body — clear previous first
  for (const attr of LAYOUT_ATTRS) {
    body.removeAttribute(attr);
  }
  for (const [attr, value] of Object.entries(buildLayoutAttrs(theme.layout, workbenchChromeStyle()))) {
    body.setAttribute(attr, value);
  }

  // 7. custom_css — inject/replace in <style id="theme-custom">
  const customCSSId = 'theme-custom';
  let customEl = document.getElementById(customCSSId) as HTMLStyleElement | null;
  if (theme.custom_css) {
    if (!customEl) {
      customEl = document.createElement('style');
      customEl.id = customCSSId;
      document.head.appendChild(customEl);
    }
    // Sanitized at the point of use: hand-installed and synced themes skip the registry's
    // check. A clean stylesheet comes back byte-identical.
    customEl.textContent = sanitizeCSS(theme.custom_css);
  } else if (customEl) {
    customEl.textContent = '';
  }

  // 7a. Reduced Effects for theme animation (buildReducedOverrides). Empty when off.
  //
  // Repositioned on EVERY apply: #theme-custom is created lazily, possibly after this sheet,
  // and this one must come after it to win equal-specificity ties.
  const reducedCSSId = 'theme-custom-reduced';
  let reducedEl = document.getElementById(reducedCSSId) as HTMLStyleElement | null;
  if (!reducedEl) {
    reducedEl = document.createElement('style');
    reducedEl.id = reducedCSSId;
  }
  if (customEl) {
    if (reducedEl.previousElementSibling !== customEl) {
      customEl.insertAdjacentElement('afterend', reducedEl);
    }
  } else if (!reducedEl.isConnected) {
    document.head.appendChild(reducedEl);
  }
  reducedEl.textContent = reducedEffects && customEl ? buildReducedOverrides(customEl) : '';

  // 7b. Empty any leftover engine-overrides tag so it can't compete.
  const staleOverridesEl = document.getElementById('theme-engine-overrides');
  if (staleOverridesEl) staleOverridesEl.textContent = '';

  // 7c. Wallpaper-only glass stylesheet.
  //     Chromium does not repaint blur(var(--x)) when --x changes, so the blur is written as a
  //     literal. Gated on [data-wallpaper] so solid themes pay no GPU cost.
  const glassCSSId = 'theme-glass';
  let glassEl = document.getElementById(glassCSSId) as HTMLStyleElement | null;
  if (!glassEl) {
    glassEl = document.createElement('style');
    glassEl.id = glassCSSId;
    document.head.appendChild(glassEl);
  }
  // Marks "chat bubbles are frosted now". An ancestor with opacity < 1 is a backdrop root, so
  // a fading conversation would show no glass until the fade ends; motion.css uses a
  // glass-safe arrival under this attribute. Must stay the same condition as `bubbleRule`.
  const bubbleGlass = hasBackgroundLayer(bg) && !reducedEffects && panelsBlur > 0 && bubbleBlur > 0;
  root.toggleAttribute('data-bubble-glass', bubbleGlass);

  const scrimBlur = Math.min(panelsBlur || 8, 8);
  if (hasBackgroundLayer(bg) && !reducedEffects && panelsBlur > 0) {
    const bubbleRule = bubbleBlur > 0 ? `
    [data-wallpaper] .in-view .bg-inset,
    [data-wallpaper] .in-view .bg-accent,
    /* Artifact drawer reads as a bubble-like surface in any partial-or-
       full floating-chrome theme, so it picks up the bubble blur radius
       (not the panels blur used for chrome). Gating includes both
       chrome-style='floating' (full floating) and input-style='floating'
       (partial: floating input over default header — e.g. devils-garden).
       Wallpaper presence is required since there's nothing behind a
       solid theme to actually blur. */
    [data-wallpaper] [data-chrome-style='floating'] .framed-shell > .drawer-pane,
    [data-wallpaper] [data-input-style='floating'] .framed-shell > .drawer-pane {
      backdrop-filter: blur(${bubbleBlur}px) saturate(1.1);
      -webkit-backdrop-filter: blur(${bubbleBlur}px) saturate(1.1);
    }

    /* A .bg-inset card INSIDE an already-blurred assistant bubble is a
       redundant blur layer: it samples a backdrop that is already blurred, so it
       adds almost nothing visually while costing a full blur re-rasterisation on
       every repaint inside the card — including each frame of a hover fade. Same
       shape as the drawer-tile bug this repo shipped twice (globals.css:1095-1129).
       The bubble keeps its blur; only the nested layers drop out. */
    [data-wallpaper] .in-view .assistant-bubble .bg-inset {
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
    }` : '';
    // While the settings drawer slides, blur drops to ~30% and returns on transitionend:
    // re-rasterising a full-height blur every frame stutters on integrated GPUs.
    const drawerReducedBlur = Math.max(1, Math.round(panelsBlur * 0.3));
    glassEl.textContent = `
    /* SINGLE chrome-glass surface for the entire framed chrome region.
       In framed mode this one element carries the backdrop-filter for
       the whole frame (header strip, side edges, divider, bottom strip,
       rounded inner corners) — see globals.css .chrome-glass for the
       full rationale. The per-element backdrop-filters on
       header-bar/status-bar/input-bar-container/frame-edge/etc. were
       removed because compositing them produced subpixel-boundary
       seams at non-100% zoom. */
    [data-wallpaper] .chrome-glass,

    /* Floating chrome themes — header/input/status are independent
       pills (chrome-glass is display:none in those themes) and need
       their own backdrop-filter. The selectors match BOTH full
       floating chrome AND partial-floating (input-only) variants.
       Partial-floating themes like devils-garden have chrome-style
       'default' but input-style 'floating'; their header + status are
       non-pill full-width strips that still need glass treatment. */
    [data-wallpaper] [data-chrome-style='floating'] .header-bar,
    [data-wallpaper] [data-chrome-style='floating'] .status-bar,
    [data-wallpaper] [data-chrome-style='floating'] .input-bar-container,
    [data-wallpaper] [data-input-style='floating'] .header-bar,
    [data-wallpaper] [data-input-style='floating'] .status-bar,
    [data-wallpaper] [data-input-style='floating'] .input-bar-container,

    /* Popups / drawers / modals — independent of chrome style. */
    [data-wallpaper] .settings-drawer,
    [data-wallpaper] .glass-overlay,
    [data-wallpaper] .layer-surface,
    [data-wallpaper] .panel-glass {
      backdrop-filter: blur(${panelsBlur}px) saturate(1.2);
      -webkit-backdrop-filter: blur(${panelsBlur}px) saturate(1.2);
    }
    [data-wallpaper] .settings-drawer {
      transition: backdrop-filter 220ms ease-out, -webkit-backdrop-filter 220ms ease-out;
    }
    [data-wallpaper] .settings-drawer[data-animating="true"] {
      backdrop-filter: blur(${drawerReducedBlur}px) saturate(1.1);
      -webkit-backdrop-filter: blur(${drawerReducedBlur}px) saturate(1.1);
    }
    [data-wallpaper] .layer-scrim {
      backdrop-filter: blur(${scrimBlur}px);
      -webkit-backdrop-filter: blur(${scrimBlur}px);
    }${bubbleRule}${FLOAT_CHROME_GLASS}${IOS_MENU_GLASS(panelsBlur)}
    `;
  } else {
    // Emptied, not removed, so theme switches don't churn the element.
    glassEl.textContent = '';
  }

  // Some modal backdrops soften app controls even without a wallpaper.
  if (!reducedEffects) glassEl.textContent += `
    .layer-scrim[data-blur-background="true"] {
      backdrop-filter: blur(${scrimBlur}px);
      -webkit-backdrop-filter: blur(${scrimBlur}px);
    }
    /* WHY (Destin, 2026-12-07, N-4: the phone menu's search box should have "the glassmorphism effect we use
       everywhere else"): the cards scrolling behind it are frosted, not readable through it. The popups'
       blur, at least 12px so a solid theme (panels blur 0) still frosts; phone-density.css keeps it opaque
       under Reduced effects. Literal px: Chromium does not repaint a blur written through a variable. */
    .session-menu .phone-menu-frost.phone-menu-frost > .bg-inset {
      background-color: color-mix(in srgb, var(--panel) 72%, transparent) !important;
      backdrop-filter: blur(${Math.max(12, panelsBlur)}px) saturate(1.2);
      -webkit-backdrop-filter: blur(${Math.max(12, panelsBlur)}px) saturate(1.2);
    }`;

  // 8. Theme font — inject Google Font <link> and set --font-sans/--font-mono
  applyThemeFont(theme.font);

  // 9. Visual effects — create/remove overlay divs for vignette, noise, scan-lines
  applyEffects(reducedEffects ? undefined : theme.effects);
}


