// agy-error-copy.ts — the words for an Antigravity chat that could not start or resume. The CODE (shared/agy-errors.ts) picks the sentence;
// the computer's own message and detail (the program's stderr tail, the exit code, the operating system's text) are shown as Details, never
// rewritten into a guessed cause (docs/error-message-standards.md).
import { parseAgyError, type AgyErrorCode } from '../../shared/agy-errors';
import { getCapabilities } from '../platform';

/** Google's own install instructions for Antigravity (every system, kept current by Google). */
export const AGY_INSTALL_PAGE = 'https://antigravity.google/docs/getting-started#setup';
/** WHY "needs you to sign in", never "expired": Antigravity says only that a sign-in is required, not whether there was one before. */
export const AGY_SIGN_IN_LINE = 'Antigravity needs you to sign in.';
/** A phone or browser connected to the computer: the Google page opens on the computer, so it is finished there. */
export const AGY_HOST_LINE = 'Sign in from your host computer, then try again.';

export interface AgyErrorCopy {
  code: AgyErrorCode;
  /** The one plain sentence. States only what the code proves. */
  message: string;
  /** What the computer itself said (message + detail), folded under "Details". Absent when it adds nothing. */
  details?: string;
  /** Would trying again plausibly change the outcome? (A missing saved copy never will.) */
  canRetry: boolean;
  /** Offer Report bug: the cause is not something the person can fix. */
  canReport: boolean;
}

// WHY plain sentences per code, and what each states:
//  - not-installed: main looked for `agy` on this computer's PATH before spawning anything and found none.
//  - auth-required: agy itself answered "Authentication required" (JSON-RPC -32000). The notice carries the sign-in itself (AgyStartError, agy-sign-in-retry.ts).
//  - spawn-failed / crashed-on-start / start-failed: only THAT it happened; the real text rides in Details.
//  - folder-missing: the computer looked and the folder is not there; its own message names the folder, so it IS the sentence (agyFolderMissing).
//  - no-saved-chat: YouCoded's own store has no copy of this chat, so there is nothing to reopen.
const COPY: Record<AgyErrorCode, Omit<AgyErrorCopy, 'code' | 'details'>> = {
  'not-installed': {
    // WHY "or can't be run": main raises this code both when no `agy` is found and when one is found but will not run (its path is the detail).
    message: "Antigravity isn't installed on this computer, or can't be run. Install it from Google's install page, then try again.",
    canRetry: true, canReport: false,
  },
  'auth-required': {
    message: AGY_SIGN_IN_LINE,
    canRetry: true, canReport: false,
  },
  'spawn-failed': { message: "Antigravity couldn't be started.", canRetry: true, canReport: true },
  'crashed-on-start': { message: 'Antigravity stopped while it was starting.', canRetry: true, canReport: true },
  'start-failed': { message: "Antigravity couldn't open this chat.", canRetry: true, canReport: true },
  'folder-missing': { message: "This chat's folder wasn't found. Put it back, then try again.", canRetry: true, canReport: false },
  // Normally answered by the notice itself (state/agy-notice.ts); Try again asks it.
  'notice-required': { message: 'Read the notice about Antigravity chats first.', canRetry: true, canReport: false },
  'no-saved-chat': { message: "This Antigravity chat can't be reopened because YouCoded has no saved copy of it.", canRetry: false, canReport: true },
};

/** The copy for a failed create/resume, or null when the failure is not one of ours (the caller keeps its own wording). */
export function agyErrorCopy(rawMessage: string | undefined | null): AgyErrorCopy | null {
  const parsed = rawMessage ? parseAgyError(rawMessage) : null;
  if (!parsed) return null;
  const c = COPY[parsed.code];
  if (parsed.code === 'folder-missing') return { code: parsed.code, ...c, ...(parsed.message.trim() ? { message: parsed.message.trim() } : {}) };
  const own = [parsed.message, parsed.detail].map((s) => s.trim()).filter(Boolean).join('\n');
  // WHY auth-required hides it: the computer's sentence ("Antigravity says you need to sign in.") only repeats ours.
  const repeats = parsed.code === 'auth-required' || parsed.code === 'notice-required';
  const where = parsed.code === 'auth-required' && !getCapabilities().openExternal ? { message: `${AGY_SIGN_IN_LINE} ${AGY_HOST_LINE}` } : {};
  return { code: parsed.code, ...c, ...where, ...(own && !repeats ? { details: own } : {}) };
}

/**
 * The sentence plus the computer's own words, on one line, for the surfaces that are a single notice (the toast, the Resume list's notice)
 * and have no folded "Details". WHY: those paths showed only `message`, dropping the stderr tail / exit code that says why it failed
 * (docs/error-message-standards.md: surface the real cause, never swallow it). Line breaks become " · " so nothing is cut.
 */
export function agyNoticeText(copy: AgyErrorCopy): string {
  const own = (copy.details ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).join(' · ');
  return own ? `${copy.message} ${own}` : copy.message;
}
