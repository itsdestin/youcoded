// Settings that exist only for YouCoded's own process must never reach what it starts for the person: their shell commands, Claude sessions, helper programs.
// WHY (review): the windowless super-host runs with YOUCODED_SUPERHOST_UPDATES / _LAUNCHER, YOUCODED_USER_DATA and APPIMAGE set, and every child inherited them. A copy of YouCoded started
// from one of those children would then think it was a super-host, use the super-host's data folder, or take the super-host's AppImage as its own.
// The app's own process keeps the values (the updater and the launcher read them); only copies handed to children are cleaned.
function appOnly(key: string): boolean {
  return key === 'YOUCODED_USER_DATA' || key === 'APPIMAGE' || key.startsWith('YOUCODED_SUPERHOST_');
}

/** A copy of `env` without the app-only settings. Always returns the same object it was given, cleaned, so `delete`-style call sites can use it in place. */
export function scrubAppOnlyEnv<T extends Record<string, string | undefined>>(env: T): T {
  for (const k of Object.keys(env)) if (appOnly(k)) delete env[k];
  return env;
}
