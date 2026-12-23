// What "Always allow" hands back to Claude Code out of the `permission_suggestions` it sent with an ask.
// Claude Code reads them from inside the hook's `decision` (main/hook-relay.ts puts them there).

type Update = { type?: unknown; behavior?: unknown };

/**
 * The suggestions the button may apply: allow rules and folder access. A mode switch (`setMode`) is never one:
 * the button does not say it changes what the chat may do without asking. Where a switch is offered and no rule
 * is (file edits, `touch`), the rest would not stop the next ask, so the answer is nothing and the card offers
 * no "Always allow".
 */
export function rememberableUpdates(suggestions: unknown): object[] {
  if (!Array.isArray(suggestions)) return [];
  const all = suggestions.filter((s): s is Update => !!s && typeof s === 'object');
  const kept = all.filter((s) => (s.type === 'addRules' && s.behavior === 'allow') || s.type === 'addDirectories');
  if (all.some((s) => s.type === 'setMode') && !kept.some((s) => s.type === 'addRules')) return [];
  return kept;
}
