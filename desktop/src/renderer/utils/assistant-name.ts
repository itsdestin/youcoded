import type { SessionProvider } from '../../shared/types';

/**
* The user-facing name for the assistant: one, whatever the provider. NOT for product names:
* "Claude Code", "Claude Pro/Max", account sign-in and model names MUST stay. `provider` is
* kept for a future per-provider name.
*/
export function assistantName(
  _provider?: SessionProvider | undefined,
  opts?: { capitalized?: boolean },
): string {
  return opts?.capitalized ? 'Your assistant' : 'your assistant';
}
