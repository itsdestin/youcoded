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
  // Multi-window ownership wiring (Phase 2 of detach feature).
  // Subscribes to directory/leader/ownership pushes from main and mutates
  // local session list + chat reducer in response. When this window acquires
  // a session (via detach or re-dock), we request transcript replay so the
  // reducer hydrates from disk — the reducer is deterministic from TRANSCRIPT_*
  // events and uuid dedup handles any overlap with live events.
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
      // The directory snapshot carries leaderWindowId too. Pull it from every
      // directory push so non-leader windows still learn who the leader is —
      // main only fires WINDOW_LEADER_CHANGED when the id *changes* from the
      // previously broadcast value, so window 2+ would otherwise never hear
      // about the existing leader and stay stuck on "Connecting…" forever.
      if (typeof dir?.leaderWindowId === 'number') setLeaderWindowId(dir.leaderWindowId);
    });
    const cleanupLeader = det.onLeaderChanged?.((id: number) => setLeaderWindowId(id));
    // Pull the current directory immediately — the push from main may have
    // fired before this effect ran (on a brand-new window, React mounts after
    // registerWindow already broadcast, so we'd miss it). Same applies to the
    // leader — hydrate both from this response.
    det.getDirectory?.().then((dir: any) => {
      if (!dir) return;
      setWindowDirectory(dir);
      if (typeof dir.leaderWindowId === 'number') setLeaderWindowId(dir.leaderWindowId);
    }).catch(() => {}); // benign: the next directory push brings the same snapshot

    // Named, not inline: BOTH the push (onOwnershipAcquired) and the pull
    // (claimPending, below) run the identical acquisition. See claimPending's
    // WHY — a fresh tear-off window is handed its session before this
    // subscription exists, and that push is dropped, not queued.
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
      // Fill from the computer's record (one-core R5-2): the newest page read to the end of the file, the record's recent past (a native
      // answer still streaming exists only in memory) and what only memory holds (an ask still waiting, a helper's run, the idle
      // marker). This used to be a page read here plus a separate replayLiveState call chained after it, and a Claude Code session's
      // open ask was not part of it at all. Main holds this window's pushes for the session until the answer is out, so the answer
      // and the live stream never overlap or leave a gap.
      // Always fill (never `load`, which does nothing for an id this window already loaded or gave up on): the host holds this window's
      // pushes for the conversation from the transfer until the answer is out, so a window that does not ask would sit frozen.
      void firstPages.refill(sid, { fresh: true });
    };

    const cleanupAcquired = det.onOwnershipAcquired?.(applyAcquired);

    // The pull half. A window created BY a tear-off is handed its session one
    // statement after `new BrowserWindow()` — long before this React tree
    // exists — and Electron DROPS a send with no listener rather than queueing
    // it (measured on 41.10.7). Every tear-off into a fresh window therefore
    // skipped the whole handoff: no history hydration (so the conversation
    // ended at the moment the session was resumed), no "open on the session you
    // just dragged", no re-send of an open permission ask. Main queues the
    // payload for a window that has not pulled yet; this drains that queue.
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
