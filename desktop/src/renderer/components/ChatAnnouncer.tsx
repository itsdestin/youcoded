// Says aloud, to a screen reader, what a sighted person sees happen: a reply arrived, or the assistant is waiting
// for an answer. Only the chat on screen speaks. The two regions stay mounted and empty so changes are heard.
import { useEffect, useRef, useState } from 'react';
import type { ToolCallState } from '../../shared/types';
import type { AssistantTurn } from '../state/chat-types';
import { waitingAskText } from './tool-card/waiting-ask-text';

// A question card moves with Up and Down and submits its own way, so only approvals name the arrows.
const spokenAsk = (tool: ToolCallState) =>
  tool.toolName === 'AskUserQuestion' ? waitingAskText(tool) : `${waitingAskText(tool)}. Use left and right arrows to choose, then Enter`;

export function ChatAnnouncer({ visible, asks, thinking, turnId, turns }: {
  visible: boolean;
  asks: readonly ToolCallState[];
  thinking: boolean;
  turnId: string | null;
  turns: ReadonlyMap<string, AssistantTurn>;
}) {
  const [reply, setReply] = useState('');
  const working = useRef(false);
  // The turn being written: ending it clears `turnId`, so it is remembered here.
  const writing = useRef<string | null>(null);
  const waiting = asks.length > 0;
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
      <div aria-live="assertive" aria-atomic="true" data-announce="ask" className="sr-only">{visible && waiting ? spokenAsk(asks[asks.length - 1]) : ''}</div>
    </>
  );
}
