// Several windows of this app: who leads, what the others hold, and chats torn off into or out of this one.
import { arriving } from '../state/session-registry';
import React, { useEffect, useRef } from 'react';
import { useChatDispatch } from '../state/chat-context';
import { type FirstPageLoader } from '../state/first-page-loader';
import type { SessionRegistry } from './useSessionRegistry';

export function useWindowOwnershipFeed({ registry, firstPages, setSessionId, setMyWindowId, setWindowDirectory, setLeaderWindowId, onChatLeft }: {
  registry: SessionRegistry;
  firstPages: FirstPageLoader;
  setSessionId: React.Dispatch<React.SetStateAction<string | null>>;
  setMyWindowId: (id: number) => void;
  setWindowDirectory: (directory: any) => void;
  setLeaderWindowId: (id: number) => void;
  /** A chat moved to another window. */
  onChatLeft: (sessionId: string) => void;
}) {
  const dispatch = useChatDispatch();
  const onChatLeftRef = useRef(onChatLeft);
  onChatLeftRef.current = onChatLeft;
  // A chat handed to this window is filled from the computer's record; the reducer drops anything already seen.
  useEffect(() => {
    const det = window.claude?.detach;
    const getId = window.claude?.window?.getId;
    if (getId) getId().then((id: number) => {
      setMyWindowId(id);
      // Stash globally so non-React code (SessionStrip drop resolution) can
      // identify this window without threading a prop through every consumer.
      (window as any).__youcodedWindowId = id;
    }).catch(() => {}); // benign: a window that cannot name itself only loses its place in the chat switcher
    if (!det) return;

    const cleanupDir = det.onDirectoryUpdated?.((dir: any) => {
      setWindowDirectory(dir);
      // Every directory push carries the leader: main announces a leader only when it changes, so a later window would never hear.
      if (typeof dir?.leaderWindowId === 'number') setLeaderWindowId(dir.leaderWindowId);
    });
    const cleanupLeader = det.onLeaderChanged?.((id: number) => setLeaderWindowId(id));
    // Also asked at once: the push may have fired before this window listened.
    det.getDirectory?.().then((dir: any) => {
      if (!dir) return;
      setWindowDirectory(dir);
      if (typeof dir.leaderWindowId === 'number') setLeaderWindowId(dir.leaderWindowId);
    }).catch(() => {}); // benign: the next directory push brings the same snapshot

    // One function for the push and the pull below.
    const applyAcquired = (payload: any) => {
      const { sessionId: sid, sessionInfo, freshWindow, refocusOnly } = payload;
      if (refocusOnly) {
        // Switcher asked us to focus an existing local session — just flip active.
        setSessionId(sid);
        return;
      }
      // WHY: a boot-time list can race the queued ownership payload. Even if
      // it listed the session first, retain the transferred unsent draft.
      if (registry.has(sid) && 'initialAttachments' in sessionInfo) registry.dispatch({ type: 'patch', id: sid,
        patch: { initialInput: sessionInfo.initialInput, initialAttachments: sessionInfo.initialAttachments } });
      // A transfer never fires session:created here. One already started on the source gets no "Initializing" cover.
      registry.dispatch({ type: 'add', arriving: [arriving(sessionInfo, { started: !sessionInfo.awaitingStart })] });
      dispatch({ type: 'SESSION_INIT', sessionId: sid });
      if (freshWindow) setSessionId(sid);
      // Always `refill`, never `load`: main holds this window's pushes for the chat until this answers, so not asking would freeze
      // it, even for an id loaded before.
      void firstPages.refill(sid, { fresh: true });
    };

    const cleanupAcquired = det.onOwnershipAcquired?.(applyAcquired);

    // A window created by a tear-off is handed its chat before React exists, and Electron drops a send with no listener, so main
    // queues it and this collects it.
    det.claimPending?.().then((queued: any[]) => {
      for (const payload of queued ?? []) applyAcquired(payload);
    }).catch(() => {}); // benign: nothing was queued for this window; a chat handed over later arrives by push

    const cleanupLost = det.onOwnershipLost?.((payload: any) => {
      const { sessionId: sid } = payload;
      const remaining = registry.get().sessions.filter((s) => s.id !== sid);
      registry.dispatch({ type: 'release', id: sid });
      setSessionId((curr) => {
        if (curr !== sid) return curr;
        return remaining.length > 0 ? remaining[remaining.length - 1].id : null;
      });
      // A model switch being checked on this chat would wait forever once another window has it.
      onChatLeftRef.current(sid);
      // Use SESSION_REMOVE — NOT SESSION_PROCESS_EXITED — because the session
      // is still alive, just owned by another window now.
      dispatch({ type: 'SESSION_REMOVE', sessionId: sid });
    });

    return () => {
      cleanupDir?.();
      cleanupLeader?.();
      cleanupAcquired?.();
      cleanupLost?.();
    };
  }, [dispatch]);
}
