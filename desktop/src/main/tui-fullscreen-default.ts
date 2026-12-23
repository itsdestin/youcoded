// Seed `tui: "fullscreen"` into the PHONE's ~/.claude/settings.json when the key is ABSENT.
//
// In Claude Code's default mode every terminal resize reprints the screen, so a phone rotation doubles lines;
// fullscreen cannot. Phone only, and only when absent, so `/tui default` sticks. Never the
// CLAUDE_CODE_NO_FLICKER env var or `--settings`: both override the user's choice.
// CC-coupled: youcoded/docs/cc-dependencies.md → "Fullscreen display mode on the phone (tui)".

export interface SeedTuiResult {
  /** True iff the key was absent and has been set. */
  changed: boolean;
  /** The value now in effect (whatever the user had, or 'fullscreen'), or undefined if unwritable. */
  effective: unknown;
}

export function seedTuiFullscreenInto(settings: Record<string, unknown>): SeedTuiResult {
  if (settings.tui !== undefined) return { changed: false, effective: settings.tui };
  settings.tui = 'fullscreen';
  return { changed: true, effective: 'fullscreen' };
}
