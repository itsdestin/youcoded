// The open chat's keys: Ctrl+` (chat or terminal), Escape to stop a reply, Ctrl+O to open or close every tool card.
import { type ViewMode } from '../state/session-registry';
import { useEffect, useRef, useCallback } from 'react';
import { stopClaudeTurn } from '../state/claude-control';
import { stopTurn, turnWatchOf } from '../state/phone-actions';
import { PendingHandoff } from '../state/pending-handoff';
import { useChatStore } from '../state/chat-context';
import { broadcastExpandAll, broadcastCollapseAll, isInExpandAllMode } from './useExpandAllToggle';
import type { SessionProvider } from '../../shared/types';
import { shouldForwardEscToPty } from '../state/should-forward-esc-to-pty';
import type { SessionRegistry } from './useSessionRegistry';

export function useChatViewKeys({ sessionId, sessions, registry, currentViewMode, pendingRef }: {
  sessionId: string | null;
  sessions: any[];
  registry: SessionRegistry;
  currentViewMode: ViewMode;
  pendingRef: { current: PendingHandoff | null };
}) {
  const chatStore = useChatStore();
  const handleToggleView = useCallback(
    (mode: ViewMode) => {
      if (!sessionId) return;
      // A shell chat is terminal-only and Ctrl+` still lands here, so refuse. WHY Antigravity only: it has no terminal at all, while
      // a native chat's can be opened with Ctrl+`.
      const toggled = registry.find(sessionId)?.provider;
      if (toggled === 'shell' || toggled === 'antigravity' || pendingRef.current?.active?.tabId === sessionId) return;
      registry.dispatch({ type: 'view', id: sessionId, view: mode });
      // Each screen's switch is its own: nothing is broadcast.
    },
    [sessionId],
  );

  // Ctrl+` toggles between chat and terminal view
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.key === '`') {
        e.preventDefault();
        handleToggleView(currentViewMode === 'chat' ? 'terminal' : 'chat');
      }
    };
    window.addEventListener('keydown', handler, true);
    return () => window.removeEventListener('keydown', handler, true);
  }, [handleToggleView, currentViewMode]);

  // Escape in the chat, when no overlay took it, interrupts the reply (one \x1b byte). Read through a ref so the listener is not
  // re-added on every switch.
  const escPassthroughStateRef = useRef<{
    activeSessionId: string;
    viewMode: 'chat' | 'terminal';
    // A shell chat takes Escape as any terminal does.
    provider: SessionProvider | undefined;
  }>({ activeSessionId: '', viewMode: 'chat', provider: 'claude' });
  escPassthroughStateRef.current = {
    activeSessionId: sessionId ?? '',
    viewMode: currentViewMode,
    // Inlined (not currentSession, which is declared below) — this ref is
    // assigned during render before currentSession exists.
    provider: sessions.find((s) => s.id === sessionId)?.provider,
  };

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const s = escPassthroughStateRef.current;
      const forward = shouldForwardEscToPty({
        defaultPrevented: e.defaultPrevented,
        viewMode: s.viewMode,
        hasActiveSession: !!s.activeSessionId,
      });
      if (!forward) return;
      // Each engine stops its own way: native has no terminal, Antigravity uses session/cancel, and a shell has no reply to stop.
      // Neither may be sent Claude's Escape.
      switch (s.provider) {
        case 'native': window.claude.native.interrupt(s.activeSessionId); return;
        // WHY: Stop and popup dismissal keep the CLI's native Escape behavior, including running-tool cancellation.
        case 'claude': case undefined: stopClaudeTurn(s.activeSessionId); return;
        case 'shell': return; // the terminal view already forwards Escape to the shell itself
        // WHY the Stop button's own function: agy can take seconds to act, and the button then shows that Stop was heard. No watch
        // in an idle chat: there is nothing to show or to say about it.
        case 'antigravity': {
          const turn = turnWatchOf(chatStore, s.activeSessionId, s.provider);
          stopTurn({ sessionId: s.activeSessionId, provider: s.provider, turn: turn.running() ? turn : null });
          return;
        }
      }
    };
    // Bubble phase on purpose — EscCloseProvider owns capture phase, and we
    // need to read e.defaultPrevented AFTER capture-phase overlay handlers run.
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, []);

  // Ctrl+O opens or closes every tool card. The mode is remembered so cards mounted later match; terminal view passes it on.
  const viewModeRef = useRef(currentViewMode);
  viewModeRef.current = currentViewMode;
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      if (e.shiftKey || e.altKey) return;
      if (e.key !== 'o' && e.key !== 'O') return;
      if (viewModeRef.current !== 'chat') return;
      e.preventDefault();
      if (isInExpandAllMode()) {
        broadcastCollapseAll();
      } else {
        broadcastExpandAll();
      }
    };
    window.addEventListener('keydown', handler, true);
    return () => window.removeEventListener('keydown', handler, true);
  }, []);

  return { handleToggleView };
}
