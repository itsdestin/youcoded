// Try again on the in-chat "Couldn't compact / clear" card. Wired by the renderer from the
// entry's `op` because timeline entries are data only. A failed retry raises its own card.
import type React from 'react';
import { getCapabilities } from '../platform';
import { refusedWhileDisconnected } from './not-connected';
import type { ChatAction, ControlFailureOp, SessionChatState } from './chat-types';
import { runNativeSlashAction } from './native-slash-actions';

export async function retryControlFailure(
  sessionId: string, op: ControlFailureOp, dispatch: React.Dispatch<ChatAction>,
  getSession?: (id: string) => SessionChatState | undefined,
): Promise<boolean> {
  if (refusedWhileDisconnected()) return false; // the card stays, so the button does too
  // Draw the working card first, unless the computer's record draws it for every screen.
  // The card id doubles as the operation id, so a failed retry ends exactly this spinner.
  const cardId = `compact-${Date.now()}`;
  const draws = op === 'compact' && !getCapabilities().sessionRecord;
  if (draws) dispatch({ type: 'COMPACTION_PENDING', sessionId, cardId, beforeContextTokens: null, awaitsResult: true });
  const operationId = draws ? cardId : getSession?.(sessionId)?.compactionPending?.id;
  const ok = await runNativeSlashAction({ kind: op }, { sessionId, dispatch, getSession, compactionOperationId: operationId });
  if (ok) dispatch({ type: 'CONTROL_FAILURE_CLEARED', sessionId, op });
  return ok;
}
