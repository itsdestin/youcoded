export interface ThemeTokens {
  canvas: string;
  panel: string;
  inset: string;
  well: string;
  accent: string;
  'on-accent': string;
  fg: string;
  'fg-2': string;
  'fg-dim': string;
  'fg-muted': string;
  'fg-faint': string;
  edge: string;
  'edge-dim': string;
  'scrollbar-thumb': string;
  'scrollbar-hover': string;
  /** Hyperlink color. Optional: derived from accent/fg-2 (computeOverlayTokens). */
  link?: string;
  /** Derived from `link` mixed 85% toward fg when omitted. */
  'link-hover'?: string;
}

export interface ThemeShape {
  'radius'?: string;
  'radius-sm'?: string;
  'radius-md'?: string;
  'radius-lg'?: string;
  'radius-xl'?: string;
  'radius-2xl'?: string;
  'radius-full'?: string;
}

export interface ThemeFont {
  /** CSS font-family value, e.g. "'Victor Mono', 'Cascadia Mono', monospace" */
  family: string;
  /** Google Fonts @import URL. Injected as a <link> at theme load time. */
  'google-font-url'?: string;
  /** Separate code font; without it `family` sets both. */
  mono?: string;
}

export interface ThemeBackground {
  type: 'solid' | 'gradient' | 'image';
  value: string;
  // Optional pre-blurred wallpaper for TerminalView, so xterm text stays readable; without it
  // the wallpaper shows through by container opacity.
  'terminal-value'?: string;
  // Terminal knobs, per theme. Defaults in theme-engine.ts.
  'terminal-opacity'?: number;     // 0.3–1   xterm layer opacity (how much background peeks through)
  'terminal-blur'?: number;        // 0–30 px runtime blur sigma on the wallpaper layer (image themes only)
  'terminal-brightness'?: number;  // 0.5–1.2 wallpaper brightness multiplier
  opacity?: number;
  'panels-blur'?: number;
  'panels-opacity'?: number;
  'bubble-blur'?: number;
  'bubble-opacity'?: number;
  pattern?: string;
  'pattern-opacity'?: number;
}

export type InputStyle = 'default' | 'floating' | 'minimal' | 'terminal';
export type BubbleStyle = 'default' | 'pill' | 'flat' | 'bordered';
export type HeaderStyle = 'default' | 'minimal' | 'hidden';
export type StatusbarStyle = 'default' | 'minimal';
/** `float`: no wrapping chrome; each CONTROL lifts on its own (`floating` detaches each BAR
*  as a card). Not named `minimal`, which already means something else in two places. */
export type ChromeStyle = 'default' | 'floating' | 'float';
export type ParticlePreset = 'none' | 'rain' | 'dust' | 'ember' | 'snow' | 'custom';

export interface ThemeLayout {
  'chrome-style'?: ChromeStyle;
  'input-style'?: InputStyle;
  'bubble-style'?: BubbleStyle;
  'header-style'?: HeaderStyle;
  'statusbar-style'?: StatusbarStyle;
}

export interface ThemeEffects {
  particles?: ParticlePreset;
  'particle-shape'?: string;
  'particle-count'?: number;
  'particle-speed'?: number;
  'particle-drift'?: number;
  'particle-size-range'?: [number, number];
  'scan-lines'?: boolean;
  vignette?: number;
  noise?: number;
}

export type MascotVariant = 'idle' | 'welcome' | 'inquisitive' | 'shocked';

export type ThemeMascot = Partial<Record<MascotVariant, string>> & {
  /** Rigged SVG (named groups + data-pivot), preferred over the flat variants. Contract:
  *  wecoded-themes/mascots/README.md. */
  rig?: string;
};

/** A scene companion: a flourish SVG beside the mascot; lengths are fractions of its size.
*  A TOP-LEVEL manifest key, not inside `mascot`: older apps' asset resolvers crash on a
*  non-string there. */
export interface MascotCompanion {
  /** Relative asset path (resolved to theme-asset:// like other assets). */
  asset: string;
  /** Width as a fraction of the mascot's rendered size. */
  size: number;
  /** Optional height fraction for non-square art (defaults to `size`). */
  height?: number;
  /** Preferred offset of the companion's center from the mascot's center. */
  dx: number;
  dy: number;
  /** Follow-spring tuning (buddy floater; static surfaces ignore these). */
  stiffness?: number;
  damping?: number;
  /** Idle bob amplitude (fraction of mascot size) + period. */
  float?: number;
  floatMs?: number;
  /** After-image shown only while trailing; static surfaces skip it. */
  ghost?: boolean;
}

/** A theme's extra app-icon files (manifest `appIconVariants`). Paths are relative in the manifest
 *  and theme-asset:// URIs once loaded, like `appIcon`. */
export interface ThemeAppIconVariants {
  /** Windows taskbar: a multi-size .ico, so 16–32px get their own sharper drawings. */
  windows?: string;
  /** Mac Dock in the Dark and Clear icon looks: the face on see-through glass (brand round 28). */
  macGlass?: string;
  /** Tray icon on Windows and Linux, and its "needs you" twin with the red dot. */
  tray?: string;
  trayAlert?: string;
  /** @2x tray files. Never read by the app (Electron finds them), listed so the marketplace
  *  downloads them. */
  hiDpi?: string[];
}

/** Optional; the engine computes defaults from the color tokens. */
export interface ThemeOverlay {
  /** Scrim (backdrop dim) color — CSS color string, e.g. 'rgba(10, 10, 15, 0.5)'.
   *  Computed from canvas darkened toward black when omitted. */
  scrim?: string;
  /** Heavy scrim for destructive/critical dialogs — deeper dim than standard scrim. */
  'scrim-heavy'?: string;
  /** Delete/danger accent, default #C62828 (AA for labels). Not the status red #DD4444. */
  destructive?: string;
  /** Shadow intensity multiplier (0–1). Higher = more visible popup shadows.
   *  Computed from canvas luminance when omitted (light themes ≈ 0.2, dark ≈ 0.1). */
  'shadow-strength'?: number;
}

export interface ThemeDefinition {
  name: string;
  slug: string;
  dark: boolean;
  author?: string;
  created?: string;
  tokens: ThemeTokens;
  shape?: ThemeShape;
  font?: ThemeFont;
  background?: ThemeBackground;
  layout?: ThemeLayout;
  effects?: ThemeEffects;
  mascot?: ThemeMascot;
  /** Scene companions — TOP-LEVEL by design, see MascotCompanion. */
  companions?: MascotCompanion[];
  /** Overlay appearance; defaults computed from color tokens. */
  overlay?: ThemeOverlay;
  /** Optional window/dock icon swapped when the theme activates; relative path. Desktop only. */
  appIcon?: string;
  /** Extra app-icon versions; missing ones fall back to `appIcon` (tray: the default). Desktop only. */
  appIconVariants?: ThemeAppIconVariants;
  custom_css?: string;
}

/**
* A loaded theme. source: 'youcoded-core' = built into the app (legacy name, DO NOT RENAME:
* live registries stamp it and installed apps filter on it); 'community' = from the
* marketplace; 'user' = created locally.
*/
export type LoadedTheme = ThemeDefinition & {
  source: 'youcoded-core' | 'community' | 'user';
  /** Absolute path to the theme folder on disk (community and user themes) */
  basePath?: string;
};
