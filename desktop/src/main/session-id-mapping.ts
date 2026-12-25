// Decides the desktop→Claude session id map: Claude Code rotates its id on `/clear` (not on `--resume`).
// Only SessionStart may remap, since subagent and tool events can carry child ids.

export type MappingAction = 'adopt' | 'ignore';

// SessionStart `source` is startup | resume | clear | compact. A `startup` on an already-mapped session
// is a nested `claude` (it inherits CLAUDE_DESKTOP_SESSION_ID); adopting it replays an unrelated
// transcript into the chat view.
export function resolveMappingAction(
  currentClaudeId: string | undefined,
  incomingClaudeId: string,
  hookEventName: string | undefined,
  // CC's SessionStart `source`. Optional and FAIL-OPEN on purpose — see below.
  source?: string,
): MappingAction {
  if (!currentClaudeId) return 'adopt';                      // first sighting
  if (currentClaudeId === incomingClaudeId) return 'ignore'; // no change
  if (hookEventName !== 'SessionStart') return 'ignore';

  // Fail open: if CC drops or renames `source`, adopt rather than strand the chat on a stale transcript.
  return source === 'startup' ? 'ignore' : 'adopt';
}

// The live session already holding a conversation: resuming it again would put two writers on one
// transcript, and not every door hides live rows. Only `liveSessions` count; the map can outlive an exit.
export function findLiveSessionForConversation<T extends { id: string; status?: string }>(
  conversationId: string,
  liveSessions: ReadonlyArray<T>,
  // desktop id → the conversation id it last adopted (undefined = not mapped)
  conversationIdOf: (desktopId: string) => string | undefined,
): T | undefined {
  const live = liveSessions.filter((s) => s.status !== 'destroyed');
  return live.find((s) => s.id === conversationId)
    ?? live.find((s) => conversationIdOf(s.id) === conversationId);
}
