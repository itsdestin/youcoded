// agy-sign-in-retry.ts — "Sign in with Google" from a floating notice, then carry on with what was being opened.
//
// WHY: an Antigravity chat that cannot open because nobody is signed in is reported in a notice when there is no empty screen to draw a
// card on (another chat is open, or the Resume list started it). The notice's one button starts the same shared sign-in as every card,
// and the same start or resume runs again once it is done, so nothing has to be picked or typed twice.
import { announce } from '../utils/announce';
import { getCapabilities } from '../platform';
import { agyNoticeText, type AgyErrorCopy } from '../utils/agy-error-copy';
import { closeNeedsYou, showNeedsYou } from './floating-notices';
import { cancelSignIn, signInAndWait } from './provider-sign-in-store';

async function signInThenRetry(retry: () => void): Promise<void> {
  const waiting = showNeedsYou({
    message: 'Browser opened, please continue to sign in.',
    action: { label: 'Cancel', onClick: () => { closeNeedsYou(waiting); cancelSignIn('antigravity'); } },
  });
  const end = await signInAndWait('antigravity');
  closeNeedsYou(waiting);
  const again = { untilClosed: true, tone: 'error' as const, action: { label: 'Try again', onClick: () => { void signInThenRetry(retry); } } };
  if (end.phase === 'signed-in') retry();
  else if (end.phase === 'offline') announce('No internet connection. Connect, then try again.', again);
  else if (end.phase === 'failed') announce(`Signing in failed. ${end.message}`, again);
  // Cancelled (idle): the person chose to stop; nothing to say.
}

/** The words and the one button for a start or resume that failed. `retry` runs the same thing again. */
export function agyFailureNotice(copy: AgyErrorCopy, retry: () => void): { text: string; action?: { label: string; onClick: () => void } } {
  const text = agyNoticeText(copy);
  // A phone or browser connected to the computer cannot finish the sign-in: the copy says where, and Try again stays.
  if (copy.code === 'auth-required' && getCapabilities().openExternal) return { text, action: { label: 'Sign in with Google', onClick: () => { void signInThenRetry(retry); } } };
  return { text, ...(copy.canRetry ? { action: { label: 'Try again', onClick: retry } } : {}) };
}
