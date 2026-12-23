// "Always allow" on a Claude Code request is Claude Code's own offer: its `permission_suggestions`, shown in words
// and handed back whole. It reads them from inside the hook's `decision` (main/hook-relay.ts puts them there).

/** What Claude Code offered with this request. */
export function offeredUpdates(suggestions: unknown): object[] {
  return Array.isArray(suggestions) ? suggestions.filter((s): s is object => !!s && typeof s === 'object') : [];
}

/** The answer's updates that Claude Code really offered: a screen can pick from the offer, never add to it. */
export function chosenUpdates(answer: unknown, offered: readonly object[]): object[] {
  const known = new Set(offered.map((o) => JSON.stringify(o)));
  return offeredUpdates(answer).filter((u) => known.has(JSON.stringify(u)));
}
