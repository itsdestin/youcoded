// What a phone or browser says when a computer stops taking it. Shared by the sign-in gate (at launch) and
// remote-shim (mid-session), so the two cannot word the same refusal differently.
import { DEVICE_EXPIRY_DAYS } from '../shared/remote-close-codes';
import type { SignInFailure } from './remote-shim';

/** A saved PASSWORD the computer turned down at launch. Only a refused credential means it is wrong. */
export const savedPasswordRefusedNotice = (name: string, reason = 'invalid-credentials') =>
  reason === 'no-password-configured'
    ? `${name} has no remote access password set yet. Set one on that computer, in Settings → Remote access.`
    : reason === 'invalid-credentials'
      ? `${name} didn't accept the saved password. Update it in Settings → Connect to Desktop.`
      : reason === 'revoked' || reason === 'unknown'
        ? `${name} removed or signed out this phone. Connect again in Settings → Connect to Desktop.`
        : reason === 'expired'
          ? `${name} signed this phone out after ${DEVICE_EXPIRY_DAYS} days without use. Enter the password again in Settings → Connect to Desktop.`
          : `${name} refused this sign-in.`;

/** The computer dropped this phone's key mid-session and the app went back to the phone's own runtime. */
export function droppedByComputerNotice(reason: string): string {
  const back = "so these are the phone's own chats.";
  if (reason === 'unsupported-version') return `Update YouCoded on this phone to connect to your computer again. Until then, these are the phone's own chats.`;
  if (reason === 'expired') return `Your computer signed this phone out after ${DEVICE_EXPIRY_DAYS} days without use, ${back} Connect again in Settings → Connect to Desktop.`;
  return `Your computer removed or signed out this phone, ${back} Connect again in Settings → Connect to Desktop.`;
}

/** A typed-password sign-in that failed, in words. Each says only what the failure proves: a phone with no signal
 *  is not a wrong password. */
export function signInFailureText(failure: SignInFailure): string {
  // 'no-answer': the phone gave up waiting, so saying the computer closed the connection would be untrue.
  if (failure.kind !== 'refused') {
    return { unreachable: "Can't reach your computer.", closed: 'Your computer closed the connection before sign-in finished.', 'no-answer': "Your computer didn't answer the sign-in." }[failure.kind];
  }
  if (failure.reason === 'no-password-configured') return 'This computer has no remote access password yet. Set one on the computer itself, in Settings → Remote access.';
  if (failure.reason === 'invalid-credentials') return 'Invalid password';
  if (failure.busy) return 'Your computer is busy. Try again in a moment.';
  // The computer pauses tries after repeated wrong ones.
  if (failure.reason === 'too-many-attempts') return 'Too many wrong passwords. Wait a few minutes and try again.';
  return 'Your computer refused this sign-in.';
}
