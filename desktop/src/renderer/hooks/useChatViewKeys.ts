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
      // Antigravity has no terminal at all; a shell is terminal-only.
      const toggled = registry.find(sessionId)?.provider;
      if (toggled === 'shell' || toggled === 'antigravity' || pendingRef.current?.active?.tabId === sessionId || sessionId.startsWith('pending-handoff:')) return;
      registry.dispatch({ type: 'view', id: sessionId, view: mode });
      // Each screen's view is its own.
    },
    [sessionId],
  );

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

  // Escape that no overlay took interrupts the reply. A ref, so the listener is not re-added.
  const escPassthroughStateRef = useRef<{
    activeSessionId: string;
    viewMode: 'chat' | 'terminal';
    // A shell takes Escape as a terminal does.
    provider: SessionProvider | undefined;
  }>({ activeSessionId: '', viewMode: 'chat', provider: 'claude' });
  escPassthroughStateRef.current = {
    activeSessionId: sessionId ?? '',
    viewMode: currentViewMode,
    provider: sessions.find((s) => s.id === sessionId)?.provider,
  };

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const s = escPassthroughStateRef.current;
      const forward = shouldForwardEscToPty({
        defaultPrevented: e.defaultPrevented,
        viewMode: s.viewMode,
        // A pending tab has no process to interrupt.
        hasActiveSession: !!s.activeSessionId && !s.activeSessionId.startsWith('pending-handoff:'),
      });
      if (!forward) return;
      // Each engine stops its own way; only Claude gets the Escape byte.
      switch (s.provider) {
        case 'native': window.claude.native.interrupt(s.activeSessionId); return;
        // Claude: the CLI's native Escape, which also cancels a running tool.
        case 'claude': case undefined:
          // Before it has started there is no turn to stop, and Escape would decline a startup question.
          if (registry.get().started.has(s.activeSessionId)) stopClaudeTurn(s.activeSessionId);
          return;
        case 'shell': return; // the terminal view already forwards Escape to the shell itself
        // The Stop button's own function (agy is slow to act); nothing when idle.
        case 'antigravity': {
          const turn = turnWatchOf(chatStore, s.activeSessionId, s.provider);
          stopTurn({ sessionId: s.activeSessionId, provider: s.provider, turn: turn.running() ? turn : null });
          return;
        }
      }
    };
    // Bubble phase: read defaultPrevented after the capture-phase overlay handlers.
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, []);

  // Ctrl+O; terminal view passes it on.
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
