import { loadableThemeAddress } from './theme-file-address';
import type { ThemeDefinition, LoadedTheme, ThemeAppIconVariants } from './theme-types';

// Chromium keeps the picture it already has for an address and never asks again, so a theme whose files
// changed needs new addresses. Counted here so every later load of that theme keeps the newest one.
const assetVersions = new Map<string, number>();
export function bumpAssetVersion(slug: string): void {
  assetVersions.set(slug, (assetVersions.get(slug) ?? 0) + 1);
}

/**
* A relative asset path → theme-asset:// URI. Null for undefined; non-relative values
* (gradients, colors, URIs) pass through.
*/
export function resolveAssetPath(value: string | undefined, slug: string): string | null {
  if (!value) return null;
  if (value.startsWith('theme-asset://')) return loadableThemeAddress(value);
  if (
    value.startsWith('#') ||
    value.startsWith('linear-gradient') ||
    value.startsWith('radial-gradient') ||
    value.startsWith('rgb')
  ) return value;
  // Data URIs, absolute URLs and root paths are already locations.
  if (
    value.startsWith('data:') ||
    value.startsWith('http://') ||
    value.startsWith('https://') ||
    value.startsWith('/')
  ) return value;
  const version = assetVersions.get(slug);
  return loadableThemeAddress(`theme-asset://${slug}/${value}${version ? `?v=${version}` : ''}`);
}

/**
* resolveAssetPath for assets the app fetches and INLINES (mascot rig and variants,
* companions): web, `//` and non-theme-asset schemes give null, since a remote file can be
* swapped after review. Same-origin root paths are kept (workbench fixtures).
*/
export function resolveInlineAssetPath(value: string | undefined, slug: string): string | null {
  const r = resolveAssetPath(value, slug);
  if (!r || !value) return null;
  // The theme's own file, wherever this screen loads it from.
  if (r === loadableThemeAddress(value.startsWith('theme-asset://') ? value : `theme-asset://${slug}/${value}`)) return r;
  if (r.startsWith('/') && !r.startsWith('//')) return r;
  return null;
}

/** Resolve every asset path. Built-in themes (source 'youcoded-core') are returned unchanged. */
export function resolveAllAssetPaths<T extends ThemeDefinition | LoadedTheme>(theme: T): T {
  if ('source' in theme && (theme as LoadedTheme).source === 'youcoded-core') return theme;

  const resolved = { ...theme };
  const slug = theme.slug;

  if (resolved.background) {
    const bg = { ...resolved.background };
    if (bg.type === 'image') {
      const r = resolveAssetPath(bg.value, slug);
      if (r) bg.value = r;
    }
    if (bg['terminal-value']) {
      const r = resolveAssetPath(bg['terminal-value'], slug);
      if (r) bg['terminal-value'] = r;
    }
    if (bg.pattern) {
      const r = resolveAssetPath(bg.pattern, slug);
      if (r) bg.pattern = r;
    }
    resolved.background = bg;
  }

  if (resolved.effects?.['particle-shape']) {
    resolved.effects = { ...resolved.effects };
    const r = resolveAssetPath(resolved.effects['particle-shape'], slug);
    if (r) resolved.effects['particle-shape'] = r;
  }

  if (resolved.mascot) {
    const mascot = { ...resolved.mascot };
    for (const [key, val] of Object.entries(mascot)) {
      // Only strings: a future manifest may put structured values here.
      if (typeof val !== 'string') continue;
      const r = resolveInlineAssetPath(val, slug);
      // An outside address is DROPPED; the default buddy is used.
      if (r) (mascot as Record<string, string>)[key] = r;
      else delete (mascot as Record<string, string>)[key];
    }
    resolved.mascot = mascot;
  }

  if (Array.isArray(resolved.companions)) {
    resolved.companions = resolved.companions.flatMap((c) => {
      if (!c || typeof c.asset !== 'string') return [c];
      const r = resolveInlineAssetPath(c.asset, slug);
      return r ? [{ ...c, asset: r }] : [];
    });
  }

  if (resolved.appIcon) {
    const r = resolveAssetPath(resolved.appIcon, slug);
    if (r) resolved.appIcon = r;
  }
  // Main accepts only the theme's own theme-asset:// files; a failed variant falls back to appIcon.
  if (resolved.appIconVariants) {
    const v: Record<string, unknown> = { ...resolved.appIconVariants };
    for (const key of ['windows', 'macGlass', 'tray', 'trayAlert'] as const) {
      const val = v[key];
      if (typeof val !== 'string') { delete v[key]; continue; }
      const r = resolveAssetPath(val, slug);
      if (r) v[key] = r; else delete v[key];
    }
    resolved.appIconVariants = v as ThemeAppIconVariants;
  }

  return resolved;
}
