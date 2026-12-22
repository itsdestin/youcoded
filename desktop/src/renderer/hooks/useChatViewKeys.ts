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
      // A shell session is terminal-only. The header hides its toggle, but Ctrl+`
      // still lands here, so refuse rather than trust the callers.
      // WHY Antigravity only (not hasNoPty): an Antigravity chat has no terminal pane at all (an xterm mounted for nothing), while a native chat's
      // terminal view has always been reachable with Ctrl+` (SessionTerminal mounts it on first show). The header hides both toggles.
      const toggled = registry.find(sessionId)?.provider;
      if (toggled === 'shell' || toggled === 'antigravity' || pendingRef.current?.active?.tabId === sessionId) return;
      registry.dispatch({ type: 'view', id: sessionId, view: mode });
      // Batch 2 (§5): no broadcast. This screen's switch is this screen's own —
      // the Android-only `switch-view` broadcast moved the desktop and every
      // other phone along with it (contract R4).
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

  // ESC-passthrough: forward ESC to the active session's PTY when chat is
  // focused and no overlay consumed the event. Single \x1b byte — Claude Code
  // treats it as an interrupt. See
  // docs/archive/specs/2026-04-21-esc-chat-passthrough-design.md and
  // docs/PITFALLS.md -> "PTY Writes". Reactive state is read via a ref so the
  // listener isn't re-registered on every sessionId/viewMode change.
  const escPassthroughStateRef = useRef<{
    activeSessionId: string;
    viewMode: 'chat' | 'terminal';
    // Widened for the 'shell' provider (2026-09-05). ESC into a shell session is
    // correct — it reaches the PTY, which is what ESC does in any terminal.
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
      // Native sessions have no PTY — interrupt the in-process harness stream
      // directly. (native.interrupt is the provider-side equivalent of the ESC
      // byte; a raw \x1b would go nowhere.)
      // WHY a switch (was: native → interrupt, EVERYTHING ELSE → a Claude Escape): an Antigravity chat stops through
      // `session/cancel` (slice 2), and a shell has no assistant turn — neither may be sent Claude's Escape.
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

  // Ctrl+O toggles expand-all / collapse-all across every collapsible tool
  // card, tool group, and agent section in the chat view. The hook module
  // persists the current mode so child ToolCards that mount AFTER the
  // shortcut fires (e.g. inside a tool group that just opened) read the mode
  // via getInitialExpanded() and come up in the right state. Terminal view
  // ignores the shortcut so the keystroke passes to the PTY.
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
