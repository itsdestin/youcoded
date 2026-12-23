// Built-in themes' previews (workspace scripts/ui-review/theme-previews.py), bundled because built-ins have no
// folder on disk.
import midnight from './previews/midnight.png';
import dark from './previews/dark.png';
import light from './previews/light.png';
import creme from './previews/creme.png';
import youcoded from './previews/youcoded.png';
import youcodedNight from './previews/youcoded-night.png';
import { loadableThemeAddress } from '../theme-file-address';
import type { LoadedTheme } from '../theme-types';

const BUILTIN_PREVIEWS: Record<string, string> = { midnight, dark, light, creme, youcoded, 'youcoded-night': youcodedNight };

/** null when the theme cannot have one. */
export function themePreviewSrc(theme: Pick<LoadedTheme, 'slug' | 'source'>): string | null {
  if (theme.source === 'youcoded-core') return BUILTIN_PREVIEWS[theme.slug] ?? null;
  // Community and user themes keep preview.png beside the manifest; a 404 falls back to the gradient.
  return loadableThemeAddress(`theme-asset://${theme.slug}/preview.png`);
}
