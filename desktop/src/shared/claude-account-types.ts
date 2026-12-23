// Claude Code's own sign-in, read LIVE from `claude auth status`. Shared between main and renderer; keep free of
// Node/Electron imports.
//
// WHY live: the setup wizard's saved notes are a record of the past (a later launch carries none, and a logout or
// expired token never updates them), which greyed out working models or kept dead ones "signed in".

/**
 * What the live probe found. `unknown` is load-bearing: a probe that timed out or gave unparsable output must NOT
 * grey out a model; only `signed-out` or `not-installed` do. A settled product decision ("leave the models switched
 * on"): do not reverse it without asking.
 */
export type ClaudeAccountStatus =
  /** `claude auth status` said `loggedIn: true`. */
  | {
      state: 'signed-in';
      /** The account's email as the CLI reports it; absent when the auth carries none (API key). */
      email?: string;
      /** `subscriptionType` verbatim ('max', 'pro', …), free-form. Absent for API-key auth. */
      plan?: string;
      /** The login is an API key, so the card says so instead of promising plan limits. */
      apiKey: boolean;
      /** `claude auth status`'s `loginExpiresAt`, ISO time; shown on the Settings card. Absent for API keys and older CLIs. */
      expiresAt?: string;
      /** The expiry has passed, or a reply came back "sign-in failed" since the last good check. Models stay ON; this only
       *  changes the words and offers Sign in again. */
      expired?: boolean;
    }
  /** The CLI ran and said `loggedIn: false`. */
  | { state: 'signed-out' }
  /** No `claude` binary on PATH. Different from signed-out, and it needs
   *  different words: signing in is not the fix. */
  | { state: 'not-installed' }
  /** This device cannot run Claude Code at all (iPhone: no app may start a program). No Install or Sign in button:
   *  the fix is using Claude through a computer. */
  | { state: 'not-possible' }
  /** The probe could not produce an answer (timed out, unparsable output).
   *  Treated as "assume it works" everywhere — see the type comment. */
  | { state: 'unknown' };

/** 'max' → 'Max plan'; unknown strings pass through title-cased. Mirrors `chatGptPlanLabel`. */
export function claudePlanLabel(plan: string | undefined): string {
  const p = (plan ?? '').trim();
  if (!p) return 'Claude plan';
  return `${p.charAt(0).toUpperCase()}${p.slice(1)} plan`;
}

/**
 * The ONE place "can Claude Code run a model?" is answered, so the model menu, Default model row and new-session
 * forms agree. `unknown` answers yes.
 */
export function claudeCanRun(status: ClaudeAccountStatus | null | undefined): boolean {
  if (!status) return true; // not asked yet — never accuse a working install
  return status.state === 'signed-in' || status.state === 'unknown';
}

/** The words on a greyed model row, or null when Claude Code can run it. */
export function claudeUnavailableReason(status: ClaudeAccountStatus | null | undefined): string | null {
  if (claudeCanRun(status)) return null;
  if (status?.state === 'not-possible') return 'Needs a computer';
  return status?.state === 'not-installed' ? 'Claude Code not installed' : 'Sign in to use';
}
