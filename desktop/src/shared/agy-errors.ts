// Stable error codes for an Antigravity chat that could not start or resume. The renderer switches on the CODE, never on wording.
// WHY the code rides in the message: a failed session:create reaches the screen (and a phone) as an Error message only; a prefix survives every transport.
// Every code names only what the spawn or agy's own ACP answer actually said (docs/error-message-standards.md): none is a guessed cause.
const AGY_ERROR_CODES = [
  'not-installed',   // no runnable `agy` on this computer's PATH (found before anything is spawned)
  'auth-required',   // agy answered JSON-RPC -32000 "Authentication required"
  'spawn-failed',    // the operating system could not start the program (its own message is the detail)
  'crashed-on-start', // agy started and exited before the chat opened (exit code/signal and stderr tail are the detail)
  'start-failed',    // agy answered the handshake with an error of its own (its message is the detail)
  'notice-required', // nobody has accepted the first-use notice on this computer (shared/agy-notice.ts); detail 'plugin' = it names the plugin
  'folder-missing',  // the program could not be started and the chat's folder is not there (looked up at that moment; the message names it)
  'no-saved-chat',   // resume found no saved copy of this chat in YouCoded's own store
] as const;
export type AgyErrorCode = typeof AGY_ERROR_CODES[number];

/** The `errorCode` of a chat's session-error when agy answered -32000: the error card then offers the sign-in (AttentionBanner). */
export const AGY_SIGN_IN_REQUIRED = 'antigravity-signin-required';

/** Said where a chat could not be opened and inside an open one whose agy had to be started again. */
export const agyFolderMissing = (folder: string): string => `This chat's folder wasn't found at ${folder}. Put it back, then try again.`;

const PREFIX = 'agy-error:';

/** `agy-error:<code>: <message>` (+ the real detail on a following line when there is one). */
export function formatAgyError(code: AgyErrorCode, message: string, detail = ''): string {
  return `${PREFIX}${code}: ${message}${detail.trim() ? `\n${detail.trim()}` : ''}`;
}

/** Find the code in an error message that crossed a transport (it may be wrapped by "Error invoking remote method…"). */
export function parseAgyError(message: string): { code: AgyErrorCode; message: string; detail: string } | null {
  const at = message.indexOf(PREFIX);
  if (at < 0) return null;
  const rest = message.slice(at + PREFIX.length);
  const colon = rest.indexOf(': ');
  if (colon < 0) return null;
  const code = rest.slice(0, colon) as AgyErrorCode;
  if (!AGY_ERROR_CODES.includes(code)) return null;
  const [first, ...more] = rest.slice(colon + 2).split('\n');
  return { code, message: first, detail: more.join('\n') };
}
