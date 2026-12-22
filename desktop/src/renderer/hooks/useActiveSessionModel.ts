import { useSessionSelector } from '../state/chat-context';
import type { SessionChatState } from '../state/chat-types';
import { type ModelAlias } from '../components/StatusBar';
import { claudeAliasForModelId, isPlaceholderModelId } from '../../shared/model-ids';

// The model alias of a chat's latest reply (null if none or unknown): a primitive, so App can reconcile the chip without
// re-rendering on every dispatch.
function modelOf(session: SessionChatState): ModelAlias | null {
  // The computer's announced switch first: a screen that did not make it would otherwise lag until the next reply.
  if (session.modelAnnounced) {
    const announced = claudeAliasForModelId(session.modelAnnounced.model);
    if (announced) return announced;
  }

  // Latest assistant turn with a model, skipping `<synthetic>` notice turns, which are last exactly when a limit is hit and
  // would leave the chip stuck on 'unknown'.
  let latestModel: string | null = null;
  for (let i = session.timeline.length - 1; i >= 0; i--) {
    const entry = session.timeline[i];
    if (entry.kind === 'assistant-turn') {
      const turn = session.assistantTurns.get(entry.turnId);
      if (turn?.model && !isPlaceholderModelId(turn.model)) { latestModel = turn.model; break; }
    }
  }
  if (!latestModel) return null;

  return claudeAliasForModelId(latestModel);
}

export function useActiveSessionModel(sessionId: string | null): ModelAlias | null {
  return useSessionSelector(sessionId, modelOf, null);
}
