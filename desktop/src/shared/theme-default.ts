// Which theme an install shows when the user never picked one. The YouCoded pair is the default for NEW installs only, and
// an older install that never picked has nothing saved, so the host records ONCE in the appearance file:
//   'youcoded' — new install (desktop: setup wizard never finished; Android: home folder did not exist at setup);
//   'midnight' — already in use before the pair became default.
// Every screen reads it through appearance:get. No Node or DOM imports.

/** The appearance-file field the host writes once. */
export const THEME_DEFAULT_FIELD = 'defaultTheme';

export type ThemeDefaultKind = 'midnight' | 'youcoded';

/** Anything other than the two known answers is "not known yet" — never a third kind. */
export function parseThemeDefault(raw: unknown): ThemeDefaultKind | null {
  return raw === 'midnight' || raw === 'youcoded' ? raw : null;
}

/** The YouCoded pair follows the computer's light/dark setting; an existing install keeps Midnight. */
export function defaultThemeFor(kind: ThemeDefaultKind, prefersDark: boolean): string {
  if (kind === 'midnight') return 'midnight';
  return prefersDark ? 'youcoded-night' : 'youcoded';
}

/** The status-bar theme cycle a never-customised install uses — the old pair for an existing install. */
export function defaultCycleFor(kind: ThemeDefaultKind): string[] {
  return kind === 'midnight' ? ['midnight', 'dark'] : ['youcoded', 'youcoded-night'];
}

/** The decision the host records, given what it saw before this run wrote anything. */
export function decideThemeDefault(isNewInstall: boolean): ThemeDefaultKind {
  return isNewInstall ? 'youcoded' : 'midnight';
}

/** Renderer-side mirror of the host's answer, read before the host has answered (first paint). */
export const THEME_DEFAULT_MIRROR_KEY = 'youcoded-theme-default';

/**
 * The renderer's guess before the host answers: the mirrored answer, else 'midnight' if storage holds any app key, else new.
 */
export function guessThemeDefault(storage: Pick<Storage, 'getItem' | 'key' | 'length'> | null | undefined): ThemeDefaultKind {
  try {
    if (!storage) return 'youcoded';
    const mirrored = parseThemeDefault(storage.getItem(THEME_DEFAULT_MIRROR_KEY));
    if (mirrored) return mirrored;
    for (let i = 0; i < storage.length; i++) {
      if (storage.key(i)?.startsWith('youcoded-')) return 'midnight';
    }
  } catch { /* storage unavailable: treat as new */ }
  return 'youcoded';
}
