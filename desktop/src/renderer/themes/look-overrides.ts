// The user's own look over whichever theme is active: each field is one GLOBAL override;
// absent means "Theme's choice". With nothing set, applyLookOverrides returns the very same
// theme object, so nobody's app changes until they change a setting. No per-theme tweaks.

import type { BubbleStyle, ChromeStyle, InputStyle, LoadedTheme, ParticlePreset, ThemeBackground } from './theme-types';

/** The glass knobs of a theme's background. */
export type GlassValues = {
  'panels-blur'?: number;
  'panels-opacity'?: number;
  'bubble-blur'?: number;
  'bubble-opacity'?: number;
  'terminal-opacity'?: number;
  'terminal-blur'?: number;
  'terminal-brightness'?: number;
};
export type GlassField = keyof GlassValues;

export type GlassPreset = 'clear' | 'frosted' | 'solid' | 'custom';

export interface LookOverrides {
  chromeStyle?: ChromeStyle;
  glass?: GlassPreset;
  /** Used only while `glass` is 'custom'. */
  glassCustom?: GlassValues;
  bubbleStyle?: BubbleStyle;
  /** 0 = square … 1 = fully round. */
  roundness?: number;
  /** Falling particles for every theme. No 'custom': that needs the theme's own picture. */
  particles?: LookParticles;
}

export const LOOK_PARTICLES = ['none', 'rain', 'dust', 'ember', 'snow'] as const;
export type LookParticles = Extract<ParticlePreset, typeof LOOK_PARTICLES[number]>;

/** Set on <html> while "Show theme background behind pages" is OFF. */
export const PAGES_SOLID_ATTR = 'data-pages-solid';

export const GLASS_PRESETS: Record<Exclude<GlassPreset, 'custom'>, GlassValues> = {
  clear:   { 'panels-blur': 10, 'panels-opacity': 0.55, 'bubble-blur': 8,  'bubble-opacity': 0.6 },
  frosted: { 'panels-blur': 24, 'panels-opacity': 0.78, 'bubble-blur': 16, 'bubble-opacity': 0.8 },
  solid:   { 'panels-blur': 12, 'panels-opacity': 0.97, 'bubble-blur': 8,  'bubble-opacity': 0.97 },
};

/** Opacity for a theme that declares blur without opacity: keeps it translucent. */
const IMPLICIT_GLASS_OPACITY = 0.77;

/** The glass a theme really paints, gaps filled. The theme engine and the Fine-tune sliders both
 *  read it, so a slider starts where the screen is. */
export function paintedGlass(background: ThemeBackground | null | undefined): Required<GlassValues> {
  const panelsBlur = background?.['panels-blur'] ?? 0;
  const bubbleBlur = background?.['bubble-blur'] ?? 0;
  return {
    'panels-blur': panelsBlur,
    'panels-opacity': background?.['panels-opacity'] ?? (panelsBlur > 0 ? IMPLICIT_GLASS_OPACITY : 1),
    'bubble-blur': bubbleBlur,
    'bubble-opacity': background?.['bubble-opacity'] ?? (bubbleBlur > 0 ? IMPLICIT_GLASS_OPACITY : 1),
    'terminal-opacity': background?.['terminal-opacity'] ?? 0.6,
    'terminal-blur': background?.['terminal-blur'] ?? 8,
    'terminal-brightness': background?.['terminal-brightness'] ?? 0.86,
  };
}

export function roundnessToShape(value: number) {
  const sm  = Math.round(value * 8);
  const md  = Math.round(value * 16);
  const lg  = Math.round(value * 24);
  const xl  = Math.round(value * 32);
  const xxl = Math.min(Math.round(value * 48), 36); // cap at 36px to prevent bubble content clipping
  return { 'radius-sm': `${sm}px`, 'radius-md': `${md}px`, 'radius-lg': `${lg}px`, 'radius-xl': `${xl}px`, 'radius-2xl': `${xxl}px`, 'radius-full': '9999px' };
}

/** A theme's roundness on the 0–1 scale, from its medium radius. */
export function themeRoundness(theme: Pick<LoadedTheme, 'shape'>): number {
  const md = theme.shape?.['radius-md'];
  // 0.75 = the app's default radius (globals.css --radius-md), for a theme with no shape.
  if (!md) return 0.75;
  return Math.min(parseInt(md) / 16, 1);
}

/** On a flat theme there is nothing behind the panels, so the glass override is skipped. */
export function hasSeeThroughBackground(theme: Pick<LoadedTheme, 'background'>): boolean {
  const t = theme.background?.type;
  return t === 'image' || t === 'gradient';
}

function glassValuesFor(o: LookOverrides): GlassValues | null {
  if (!o.glass) return null;
  if (o.glass === 'custom') return o.glassCustom ?? {};
  return GLASS_PRESETS[o.glass];
}

/** The message box each layout wears when picked for every theme (kit-presets.json). */
const LAYOUT_INPUT_STYLE: Record<ChromeStyle, InputStyle> = {
  default: 'default',
  floating: 'floating',
  float: 'default',
};

export function hasAnyOverride(o: LookOverrides): boolean {
  return o.chromeStyle !== undefined || o.glass !== undefined || o.bubbleStyle !== undefined
    || o.roundness !== undefined || o.particles !== undefined;
}

export function applyLookOverrides(theme: LoadedTheme, o: LookOverrides): LoadedTheme {
  if (!hasAnyOverride(o)) return theme;
  let next: LoadedTheme = theme;
  const layoutPatch: Record<string, string> = {};
  if (o.chromeStyle) {
    layoutPatch['chrome-style'] = o.chromeStyle;
    // The message box has no setting of its own; it rides on the layout choice.
    layoutPatch['input-style'] = LAYOUT_INPUT_STYLE[o.chromeStyle];
  }
  if (o.bubbleStyle) layoutPatch['bubble-style'] = o.bubbleStyle;
  if (Object.keys(layoutPatch).length) {
    next = { ...next, layout: { ...(next.layout ?? {}), ...layoutPatch } };
  }
  if (o.roundness !== undefined) {
    next = { ...next, shape: { ...(next.shape ?? {}), ...roundnessToShape(o.roundness) } };
  }
  if (o.particles) {
    next = { ...next, effects: { ...(next.effects ?? {}), particles: o.particles } };
  }
  const glass = glassValuesFor(o);
  if (glass && hasSeeThroughBackground(next)) {
    next = { ...next, background: { ...(next.background as ThemeBackground), ...glass } };
  }
  return next;
}

/** Anything malformed is "no override", never half-applied. */
export function parseLookOverrides(raw: unknown): LookOverrides {
  if (!raw || typeof raw !== 'object') return {};
  const r = raw as Record<string, unknown>;
  const out: LookOverrides = {};
  const oneOf = <T extends string>(v: unknown, allowed: readonly T[]) =>
    (typeof v === 'string' && (allowed as readonly string[]).includes(v) ? v as T : undefined);
  out.chromeStyle = oneOf(r.chromeStyle, ['default', 'floating', 'float'] as const);
  out.glass = oneOf(r.glass, ['clear', 'frosted', 'solid', 'custom'] as const);
  out.bubbleStyle = oneOf(r.bubbleStyle, ['default', 'pill', 'flat', 'bordered'] as const);
  out.particles = oneOf(r.particles, LOOK_PARTICLES);
  if (typeof r.roundness === 'number' && r.roundness >= 0 && r.roundness <= 1) out.roundness = r.roundness;
  if (r.glassCustom && typeof r.glassCustom === 'object') {
    const g: GlassValues = {};
    for (const k of Object.keys(paintedGlass(null)) as GlassField[]) {
      const v = (r.glassCustom as Record<string, unknown>)[k];
      if (typeof v === 'number' && Number.isFinite(v)) g[k] = v;
    }
    out.glassCustom = g;
  }
  for (const k of Object.keys(out) as (keyof LookOverrides)[]) if (out[k] === undefined) delete out[k];
  return out;
}
