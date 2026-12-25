// Placeholder session names: "no title yet" rendered as text. In shared/ because the renderer plants them and main
// must recognise them (title feeder, resume re-apply), or a resumed session is never auto-titled.
//
// Deliberately NOT store-core.ts's `realTitle` ('' and 'Untitled' only), which governs the cross-device sync merge.

export const RESUMING_NATIVE = 'Resuming…'; // U+2026 ellipsis: native resume
export const RESUMING_CLAUDE = 'Resuming...'; // three ASCII periods: Claude Code resume
export const NEW_SESSION = 'New Session'; // fresh-session placeholder
const UNTITLED = 'Untitled';                  // legacy placeholder older clients wrote

const PLACEHOLDER_SESSION_NAMES: ReadonlySet<string> = new Set([
  '',
  NEW_SESSION,
  UNTITLED,
  RESUMING_NATIVE,
  RESUMING_CLAUDE,
]);

/** True when `name` is absent or is one of the app's "no title yet" strings. */
export function isPlaceholderSessionName(name: string | undefined | null): boolean {
  if (!name) return true;
  return PLACEHOLDER_SESSION_NAMES.has(name.trim());
}

/** True when `name` is a genuine, user-meaningful session title. */
export function isRealSessionName(name: string | undefined | null): boolean {
  return !isPlaceholderSessionName(name);
}

/**
 * Is there a title worth keeping? Store title wins; the live name covers the window before the store's first upsert.
 * A placeholder on either side reads as untitled.
 */
export function hasRealTitle(
  storedTitle: string | undefined | null,
  liveName: string | undefined | null,
): boolean {
  return isRealSessionName(storedTitle) || isRealSessionName(liveName);
}
