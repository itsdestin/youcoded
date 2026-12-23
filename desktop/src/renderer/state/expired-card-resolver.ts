import type { SessionChatState } from './chat-types';

/**
 * A card kept by a 'hook-closed' expiry settles only after Claude Code's menu has been absent
 * for TWO buffer flushes. One races both ways: a terminal answer can close the socket before
 * the menu is removed, and the fallback menu draws a beat after a hook is killed.
 */
const MENU_ABSENT_FLUSHES_TO_RESOLVE = 2;

/** The session's kept (awaiting and expired) cards, from all of toolCalls, not just this turn. */
export function expiredToolIds(session: SessionChatState): string[] {
  const ids: string[] = [];
  for (const [id, tool] of session.toolCalls) {
    if (tool.status === 'awaiting-approval' && tool.expired) ids.push(id);
  }
  return ids;
}

/** One flush: a menu on screen resets the count; an absent one counts up and settles. */
export function nextAbsentCount(menuPresent: boolean, prevCount: number): { count: number; resolve: boolean } {
  if (menuPresent) return { count: 0, resolve: false };
  const count = prevCount + 1;
  return { count, resolve: count >= MENU_ABSENT_FLUSHES_TO_RESOLVE };
}
