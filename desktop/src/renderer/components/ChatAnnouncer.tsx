// Says aloud, to a screen reader, what a sighted person sees happen: a reply arrived, or the assistant is waiting
// for an answer. Only the chat on screen speaks. The two regions stay mounted and empty so changes are heard.
import { useEffect, useRef, useState } from 'react';
import type { ToolCallState } from '../../shared/types';
import type { AssistantTurn } from '../state/chat-types';
import { waitingAskText } from './tool-card/waiting-ask-text';
import { useHireCannotStart } from './ask-card/hire-words';
import { useSpecialistDefinition } from '../hooks/useSpecialists';
import { useArtifactSelectorOptional } from '../state/ArtifactContext';

// Keys are named only where they really answer: not the plan menu, a helper's click-only request
// (PermissionAsk.noKeyboard), a hire that offers only No, or a card that can no longer be answered.
function spokenAsk(tool: ToolCallState, hireBlocked: boolean): string {
  const text = waitingAskText(tool);
  if (tool.expired || !tool.requestId) return text;
  if (tool.toolName === 'AskUserQuestion') return `${text}. Use up and down arrows to choose, Enter to select, Control Enter to send`;
  if (tool.toolName === 'ExitPlanMode' || tool.specialist || hireBlocked) return text;
  return `${text}. Use left and right arrows to choose, then Enter`;
}

// The same lookup as ToolCard's buttons, so the hint and the buttons never disagree about a hire.
function HireAsk({ tool, sessionId }: { tool: ToolCallState; sessionId?: string }) {
  const cwd = useArtifactSelectorOptional((s) => (sessionId ? s.sessionCwd?.[sessionId] : undefined));
  const definition = useSpecialistDefinition(cwd, String(tool.input.agent));
  return <>{spokenAsk(tool, useHireCannotStart(true, tool, definition))}</>;
}

export function ChatAnnouncer({ sessionId, visible, ask, thinking, turnId, turns }: {
  sessionId?: string;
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
  // Only a hire needs a lookup, and mounting it only then keeps every other open chat free of its listeners.
  const hire = ask?.toolName === 'Task' && !ask.input.task_id && !!ask.input.agent;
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
      <div aria-live="assertive" aria-atomic="true" data-announce="ask" className="sr-only">{!visible || !ask ? '' : hire ? <HireAsk tool={ask} sessionId={sessionId} /> : spokenAsk(ask, false)}</div>
    </>
  );
}
