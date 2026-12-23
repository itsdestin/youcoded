// Says aloud, to a screen reader, what a sighted person sees happen: a reply arrived, or the assistant is waiting
// for an answer. Only the chat on screen speaks. The two regions stay mounted and empty so changes are heard.
import { useEffect, useRef, useState } from 'react';
import type { ToolCallState } from '../../shared/types';
import type { AssistantTurn } from '../state/chat-types';
import { waitingAskText } from './tool-card/waiting-ask-text';

// Named only where the arrows really answer: not a question (Up and Down), the plan menu, a helper's click-only
// request (PermissionAsk.noKeyboard) or a card that can no longer be answered.
const arrowsAnswer = (tool: ToolCallState) =>
  tool.toolName !== 'AskUserQuestion' && tool.toolName !== 'ExitPlanMode' && !tool.specialist && !tool.expired && !!tool.requestId;
const spokenAsk = (tool: ToolCallState) =>
  arrowsAnswer(tool) ? `${waitingAskText(tool)}. Use left and right arrows to choose, then Enter` : waitingAskText(tool);

export function ChatAnnouncer({ visible, ask, thinking, turnId, turns }: {
  visible: boolean;
  /** The request on show, never one waiting behind it. */
  ask: ToolCallState | null;
  thinking: boolean;
  turnId: string | null;
  turns: ReadonlyMap<string, AssistantTurn>;
}) {
  const [reply, setReply] = useState('');
  const working = useRef(false);
  // The turn being written: ending it clears `turnId`, so it is remembered here.
  const writing = useRef<string | null>(null);
  const waiting = ask !== null;
  useEffect(() => {
    if (turnId) writing.current = turnId;
    if (thinking) { working.current = true; setReply(''); return; }
    // A turn that stopped to ask is not finished; the question is announced instead.
    if (!working.current || waiting) return;
    working.current = false;
    const turn = writing.current ? turns.get(writing.current) : undefined;
    writing.current = null;
    if (turn?.segments.some((s) => s.type === 'text' || s.type === 'plan')) setReply('Assistant replied');
  }, [thinking, turnId, turns, waiting]);
  // Said once: leaving the chat clears it, so coming back does not repeat an old reply.
  useEffect(() => { if (visible) return () => setReply(''); }, [visible]);

  return (
    <>
      {/* No role: an always-present "alert" would read as an error box on screen to anything looking for one. */}
      <div aria-live="polite" aria-atomic="true" data-announce="reply" className="sr-only">{visible ? reply : ''}</div>
      <div aria-live="assertive" aria-atomic="true" data-announce="ask" className="sr-only">{visible && ask ? spokenAsk(ask) : ''}</div>
    </>
  );
}
