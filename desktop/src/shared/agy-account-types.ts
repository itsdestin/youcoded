// What the app knows about this computer's Antigravity sign-in (main/agy/account.ts). No token, email or plan is ever in it: Antigravity
// owns its sign-in, and YouCoded only learns "yes", "no" or "cannot tell" from Antigravity's own answers.
export interface AgyAccountStatus {
  /** `signed-out` ONLY after Antigravity itself answered "Authentication required"; `unknown` = nothing observed, and never blocks anything. */
  state: 'signed-in' | 'signed-out' | 'not-installed' | 'unknown';
  /** A browser sign-in is open right now (started from any window or chat). */
  signingIn?: true;
  /** Only with `unknown`: Antigravity was signed in when the app last heard, in an earlier run. A hint for what to show until it is asked. */
  signedInLastTime?: true;
  /** Why the latest sign-in did not finish, as a sentence for the screen. Cleared by the next attempt and by Cancel. */
  signInFailed?: string;
  /** This is a test copy of the app, which must not change the computer's sign-in: signing in and out are refused. */
  testCopy?: true;
  /** Only with `not-installed`: YouCoded can install Antigravity itself on this computer (main/agy/install.ts inAppInstallHere: Linux, macOS and Windows);
   *  without it, Google's install page is linked. */
  installHere?: true;
}
