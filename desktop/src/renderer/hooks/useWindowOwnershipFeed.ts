import { arriving } from '../state/session-registry';
import React, { useEffect, useRef } from 'react';
import { useChatDispatch } from '../state/chat-context';
import { type FirstPageLoader } from '../state/first-page-loader';
import type { SessionRegistry } from './useSessionRegistry';

export function useWindowOwnershipFeed({ registry, firstPages, setSessionId, setMyWindowId, setWindowDirectory, setLeaderWindowId, onChatLeft, onWordsArrived }: {
  registry: SessionRegistry;
  firstPages: FirstPageLoader;
  setSessionId: React.Dispatch<React.SetStateAction<string | null>>;
  setMyWindowId: (id: number) => void;
  setWindowDirectory: (directory: any) => void;
  setLeaderWindowId: (id: number) => void;
  onChatLeft: (sessionId: string, draftMoved: boolean) => void;
  /** Put a chat's unsent words in its box or saved draft. */
  onWordsArrived: (sessionId: string, words: string, paths: string[]) => void;
}) {
  const dispatch = useChatDispatch();
  const onChatLeftRef = useRef(onChatLeft);
  onChatLeftRef.current = onChatLeft;
  const onWordsArrivedRef = useRef(onWordsArrived);
  onWordsArrivedRef.current = onWordsArrived;
  // A chat handed to this window is filled from the computer's record.
  useEffect(() => {
    const det = window.claude?.detach;
    const getId = window.claude?.window?.getId;
    if (getId) getId().then((id: number) => {
      setMyWindowId(id);
      // For non-React code (SessionStrip drop resolution).
      (window as any).__youcodedWindowId = id;
    }).catch(() => {}); // benign: a window that cannot name itself only loses its place in the chat switcher
    if (!det) return;

    const cleanupDir = det.onDirectoryUpdated?.((dir: any) => {
      setWindowDirectory(dir);
      // Every push carries the leader: main announces only changes.
      if (typeof dir?.leaderWindowId === 'number') setLeaderWindowId(dir.leaderWindowId);
    });
    const cleanupLeader = det.onLeaderChanged?.((id: number) => setLeaderWindowId(id));
    // Also asked at once: the push may predate this listener.
    det.getDirectory?.().then((dir: any) => {
      if (!dir) return;
      setWindowDirectory(dir);
      if (typeof dir.leaderWindowId === 'number') setLeaderWindowId(dir.leaderWindowId);
    }).catch(() => {}); // benign: the next directory push brings the same snapshot

    // For both the push and the pull.
    const applyAcquired = (payload: any) => {
      const { sessionId: sid, sessionInfo, freshWindow, refocusOnly } = payload;
      if (refocusOnly) {
        // The switcher asked to focus an existing session.
        setSessionId(sid);
        return;
      }
      // WHY: only a new window opens the chat, and only an opened chat's box reads what arrived on its record.
      // Elsewhere the words go to the chat's saved draft now, where a second move or a reload still finds them.
      let info = sessionInfo;
      if (!freshWindow && 'initialAttachments' in info) {
        const { initialInput, initialAttachments, ...rest } = info;
        info = rest;
        onWordsArrivedRef.current(sid, initialInput ?? '', initialAttachments ?? []);
      }
      // A boot-time list can race the ownership payload: keep the transferred draft.
      if (registry.has(sid) && 'initialAttachments' in info) registry.dispatch({ type: 'patch', id: sid,
        patch: { initialInput: info.initialInput, initialAttachments: info.initialAttachments } });
      // A transfer fires no session:created; a started one must not count as starting.
      // (a moved tab goes last: its place at launch belongs to the window it was put back in)
      const { launchPlace: _place, ...moved } = info;
      registry.dispatch({ type: 'add', arriving: [arriving(moved, { started: !info.awaitingStart })] });
      dispatch({ type: 'SESSION_INIT', sessionId: sid });
      if (freshWindow) setSessionId(sid);
      // Always `refill`: main holds this window's pushes until it answers.
      void firstPages.refill(sid, { fresh: true });
    };

    const cleanupAcquired = det.onOwnershipAcquired?.(applyAcquired);

    // A torn-off window is handed its chat before React exists, so main queues it.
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
      // A pending model-switch check would otherwise wait forever.
      onChatLeftRef.current(sid, payload.draftMoved === true);
      // SESSION_REMOVE, not PROCESS_EXITED: the session lives on in another window.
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
