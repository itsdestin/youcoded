import { useSessionSelector } from '../state/chat-context';
import type { SessionChatState } from '../state/chat-types';
import { type ModelAlias } from '../components/StatusBar';
import { claudeAliasForModelId, isPlaceholderModelId } from '../../shared/model-ids';

// The ModelAlias of a chat's most recent reply with a known model (null: no chat, no reply yet, unrecognized).
// WHY its own selector: App reconciles a chat's model chip when a reply reveals a new model AND when you switch into a
// chat that drifted in the background; a primitive per chat gives both without redrawing App on every dispatch.
function modelOf(session: SessionChatState): ModelAlias | null {
  // The model the computer announced for this session (a /model typed or picked on ANY screen) until a later reply proves otherwise.
  // WHY first (one-core R5-4a): the walk below only learns of a switch from the next assistant turn, so a screen that did not make the
  // switch kept the old model on its chip until the next reply (roadmap: "model label corrects only on the next reply").
  if (session.modelAnnounced) {
    const announced = claudeAliasForModelId(session.modelAnnounced.model);
    if (announced) return announced;
  }

  // Walk backward through the timeline for the most recent assistant-turn
  // with a known model. turn.model is null until the first assistant-text
  // arrives, so new/empty sessions return null here.
  //
  // Fix: skip CC's `<synthetic>` placeholder turns (limit / out-of-credits /
  // auth notices). They are stamped onto real assistant turns by the reducer
  // like any other model, and they are the LAST thing in the timeline exactly
  // when you hit a limit — so stopping on one returned null from this hook,
  // which makes AppInner's drift-reconciliation effect bail at its
  // `if (!activeSessionModel) return` guard. A pill sitting on the red
  // 'unknown' sentinel then stayed stuck there instead of self-healing.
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
