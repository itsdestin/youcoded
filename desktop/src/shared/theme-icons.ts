// The icon files the active theme hands the desktop app (renderer → main). One bundle, so main can pick per platform
// and Mac look without asking again.

/** Every value is a theme-asset:// URL inside the theme's own folder; main confines and loads it. */
export interface ThemeIconSet {
  /** The app icon (PNG). Window, Linux taskbar, the Mac Dock in the Default look. */
  app: string;
  windows?: string;
  macGlass?: string;
  tray?: string;
  trayAlert?: string;
}

/** The bundle for a loaded theme, or null when it has no icon of its own (then the app's default shows). */
export function themeIconSet(theme: { appIcon?: string; appIconVariants?: { windows?: string; macGlass?: string; tray?: string; trayAlert?: string } }): ThemeIconSet | null {
  if (!theme.appIcon) return null;
  const v = theme.appIconVariants ?? {};
  return { app: theme.appIcon, windows: v.windows, macGlass: v.macGlass, tray: v.tray, trayAlert: v.trayAlert };
}
