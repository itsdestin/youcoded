// Seed `cleanupPeriodDays` when ABSENT: Claude Code's 30-day default deletes transcripts and so the Resume
// Browser history. An explicit user value is respected. Edits the object in place so launch runs it in one
// locked write. See youcoded/docs/cc-dependencies.md → "Transcript retention (cleanupPeriodDays)".

const DEFAULT_CLEANUP_PERIOD_DAYS = 365;

export interface SeedRetentionResult {
  /** True iff the key was absent and has been set. */
  changed: boolean;
  /** The value now in effect, or undefined if settings were unwritable. */
  effective: number | undefined;
}

export function seedCleanupPeriodInto(settings: Record<string, unknown>): SeedRetentionResult {
  if (typeof settings.cleanupPeriodDays === 'number') {
    return { changed: false, effective: settings.cleanupPeriodDays };
  }
  settings.cleanupPeriodDays = DEFAULT_CLEANUP_PERIOD_DAYS;
  return { changed: true, effective: DEFAULT_CLEANUP_PERIOD_DAYS };
}
