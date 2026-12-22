import type { SessionProvider } from '../../shared/types';
import React from 'react';
import { Button } from './ui/Button';
import { useOptionalChatStore } from '../state/chat-context';
import { stopTurn, turnWatchOf } from '../state/phone-actions';
import { usePendingKeys } from '../state/pending-action';

interface StopButtonProps {
  sessionId: string;
  /** Picks which IPC call interrupts the turn. */
  provider?: SessionProvider;
  /** True while a turn is in flight, including stalls: a phone has no ESC, so Stop must stay reachable. */
  visible: boolean;
  /** True while actually working: the button holds still when stuck or waiting on you. */
  live?: boolean;
}

/**
 * Interrupt control for a streaming turn, mirroring App.tsx's ESC handler: native sessions interrupt the harness,
 * Claude Code sessions get one ESC byte.
 */
export default function StopButton({ sessionId, provider, visible, live = false }: StopButtonProps) {
  // On a phone (and everywhere for Antigravity) "stopping" shows at once, until the computer ends the turn.
  const store = useOptionalChatStore();
  const stopping = usePendingKeys('stop:').has(`stop:${sessionId}`);
  if (!visible) return null;
  return (
    <Button
      size="icon"
      aria-label="Stop generating"
      onClick={() => stopTurn({ sessionId, provider, turn: store && turnWatchOf(store, sessionId, provider) })}
      disabled={stopping}
      aria-busy={stopping}
      // Round, to tell it apart from Send. 24px; `coarse-hit` keeps the touch target.
      className={`relative shrink-0 rounded-full w-6 h-6 ${live && !stopping ? 'stop-live stop-live--glow' : ''}`}
      data-live={live && !stopping ? 'true' : 'false'}
      data-stopping={stopping ? 'true' : undefined}
    >
      <svg className="w-2.5 h-2.5 text-on-accent" viewBox="0 0 24 24" fill="currentColor">
        <rect x="6" y="6" width="12" height="12" rx="1.5" />
      </svg>
    </Button>
  );
}
