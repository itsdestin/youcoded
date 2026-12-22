// Force `promptSuggestionEnabled: false` in ~/.claude/settings.json at launch: Claude Code's ghost-text
// suggestion otherwise gets concatenated with a chat send, since we write to the PTY without clearing it.
// Edits an object in place; claude-settings.ts alone reads and writes the file.

export interface EnforcePromptSuggestionResult {
  /** True iff the value didn't match and was set. */
  changed: boolean;
  /** The value before this call. `undefined` when the key was absent (CC's
   *  default is `enabled`, so absent === enabled from CC's perspective). */
  prior: boolean | undefined;
}

export function applyPromptSuggestionDisabled(settings: Record<string, unknown>): EnforcePromptSuggestionResult {
  const prior = settings.promptSuggestionEnabled as boolean | undefined;
  if (prior === false) return { changed: false, prior };
  settings.promptSuggestionEnabled = false;
  return { changed: true, prior };
}
