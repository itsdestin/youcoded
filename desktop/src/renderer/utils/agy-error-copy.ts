// Words for an Antigravity chat that could not start or resume: the CODE (shared/agy-errors.ts) picks the sentence; the
// computer's own message is shown as Details, never rewritten into a guessed cause.
import { parseAgyError, type AgyErrorCode } from '../../shared/agy-errors';
import { getCapabilities } from '../platform';

/** Never "expired": Antigravity only says a sign-in is required. */
export const AGY_SIGN_IN_LINE = 'Antigravity needs you to sign in.';
/** The Google page opens on the computer. */
export const AGY_HOST_LINE = 'Sign in from your host computer, then try again.';

export interface AgyErrorCopy {
  code: AgyErrorCode;
  /** States only what the code proves. */
  message: string;
  /** The computer's own words, under "Details". */
  details?: string;
  canRetry: boolean;
  /** The person cannot fix it. */
  canReport: boolean;
}

// Each states only what is known: not-installed = no `agy` on PATH; auth-required = agy said so (the notice carries the
// sign-in); spawn/crash/start failures = only that it happened; folder-missing = the computer's message IS the sentence;
// no-saved-chat = YouCoded has no copy.
const COPY: Record<AgyErrorCode, Omit<AgyErrorCopy, 'code' | 'details'>> = {
  'not-installed': {
    // Also raised when `agy` is found but will not run.
    message: "Antigravity isn't installed on this computer, or can't be run.",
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
  // Normally answered by the notice itself (state/agy-notice.ts).
  'notice-required': { message: 'Read the notice about Antigravity chats first.', canRetry: true, canReport: false },
  'no-saved-chat': { message: "This Antigravity chat can't be reopened because YouCoded has no saved copy of it.", canRetry: false, canReport: true },
};

/** null when the failure is not ours. */
export function agyErrorCopy(rawMessage: string | undefined | null): AgyErrorCopy | null {
  const parsed = rawMessage ? parseAgyError(rawMessage) : null;
  if (!parsed) return null;
  const c = COPY[parsed.code];
  if (parsed.code === 'folder-missing') return { code: parsed.code, ...c, ...(parsed.message.trim() ? { message: parsed.message.trim() } : {}) };
  const own = [parsed.message, parsed.detail].map((s) => s.trim()).filter(Boolean).join('\n');
  // Its detail only repeats our sentence.
  const repeats = parsed.code === 'auth-required' || parsed.code === 'notice-required';
  const where = parsed.code === 'auth-required' && !getCapabilities().openExternal ? { message: `${AGY_SIGN_IN_LINE} ${AGY_HOST_LINE}` } : {};
  return { code: parsed.code, ...c, ...where, ...(own && !repeats ? { details: own } : {}) };
}

/** Sentence plus the computer's words on one line, for single notices with no "Details". */
export function agyNoticeText(copy: AgyErrorCopy): string {
  const own = (copy.details ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).join(' · ');
  return own ? `${copy.message} ${own}` : copy.message;
}
