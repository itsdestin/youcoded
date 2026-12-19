import { announce } from './announce';

// The one-time heads-up that this copy of the app cannot ask for the computer's password (Linux, card #370; why and
// when: main/linux-relaunch.ts). Words live here so the photo-only build shows the very same toast.
// WHY "to fix this" is not promised: in a locked-down sandbox reopening changes nothing, so the words say what to try.
export const PASSWORD_BLOCKED_MESSAGE = "Your assistant can't do things that need your computer's password right now. Try quitting YouCoded and opening it again.";

export function announcePasswordBlocked(): void {
  announce(PASSWORD_BLOCKED_MESSAGE, { untilClosed: true }); // it needs the person to act, so it stays until closed (K-7)
}
