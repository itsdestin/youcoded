// The notice that YouCoded signed the account out by itself. Claims no cause (the server just stopped recognising the
// sign-in); shared with dev/workbench/ToastPractice.
import { announce } from './announce';

const SESSION_LOST_MESSAGE = 'You were signed out of your YouCoded account. Friends see you as offline until you sign in again.';
const SESSION_LOST_BUTTON = 'Sign in again';

/** Long: it is about being offline to friends. */
export function announceSessionLost(signInAgain: () => void, durationMs = 30_000): void {
  announce(SESSION_LOST_MESSAGE, { durationMs, action: { label: SESSION_LOST_BUTTON, onClick: signInAgain } });
}
