import { useCallback, useSyncExternalStore } from 'react';
import { useChatStore } from '../state/chat-context';
import type { SessionChatState } from '../state/chat-types';
import { asString } from '../utils/tool-input';

/** The launching card's or command's description for a MANAGEMENT call's target (SendMessage `to`, TaskOutput/TaskStop
*  `task_id`, BashOutput/KillShell `shell_id`), so the card reads "Stopping "…"", not a hire. */

// One index per (toolCalls, backgroundCommands) pair; neither changes per streamed word (perf rule 4).
const cache = new WeakMap<object, { commands: object; index: Map<string, string> }>();

function buildIndex(session: SessionChatState): Map<string, string> {
  const index = new Map<string, string>();
  for (const c of Object.values(session.backgroundCommands)) {
    if (c.taskId) index.set(c.taskId, c.label);
    if (c.shellId) index.set(c.shellId, c.label);
  }
  for (const card of session.toolCalls.values()) {
    if (card.toolName !== 'Agent') continue;
    const id = card.ccBackground?.taskId ?? card.agentId;
    const desc = asString(card.input.description);
    if (id && desc) index.set(id, desc);
  }
  return index;
}

export function backgroundTargetLabel(session: SessionChatState, id: string): string | undefined {
  let hit = cache.get(session.toolCalls);
  if (!hit || hit.commands !== session.backgroundCommands) {
    hit = { commands: session.backgroundCommands, index: buildIndex(session) };
    cache.set(session.toolCalls, hit);
  }
  return hit.index.get(id);
}

/** '' when this card is not a management call. */
export function managementTargetId(toolName: string, input: Record<string, unknown>): string {
  switch (toolName) {
    case 'SendMessage': return asString(input.to) || asString(input.recipient);
    case 'TaskOutput':
    case 'TaskStop': return asString(input.task_id) || asString(input.taskId);
    case 'BashOutput':
    case 'KillShell': return asString(input.shell_id);
    default: return '';
  }
}

/** A card with no target subscribes to nothing. */
export function useBackgroundTarget(sessionId: string | undefined, id: string): string | undefined {
  const store = useChatStore();
  const subscribe = useCallback(
    (cb: () => void) => (sessionId && id ? store.subscribeSession(sessionId, cb) : () => {}),
    [store, sessionId, id],
  );
  const getSnapshot = useCallback(
    () => (sessionId && id ? backgroundTargetLabel(store.getSession(sessionId), id) : undefined),
    [store, sessionId, id],
  );
  return useSyncExternalStore(subscribe, getSnapshot);
}
