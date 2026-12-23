import { useEffect, useRef } from 'react';
import type { ChatAction, SessionChatState } from '../state/chat-types';

export const COMPACTION_WATCHDOG_MS = 180_000;

interface WatchedStore {
  getState(): ReadonlyMap<string, SessionChatState>;
  subscribeAll(cb: () => void): () => void;
}

/** A spinner THIS screen raised: not the computer's (main/session-live.ts) or a native call's (`awaitsResult`). */
const watchedHere = (s: SessionChatState): boolean => !!s.compactionPending && !s.compactionPending.awaitsResult && !s.compactionPending.hostOwned;

/**
* Fails a compaction only after 180s with NO reducer update (a large session legitimately takes longer than any fixed timer).
* Needed even with a session record: ChatView raises its own spinner for "Resume from summary".
*/
export function useCompactionWatchdog(store: WatchedStore, dispatch: (a: ChatAction) => void, limitMs: number = COMPACTION_WATCHDOG_MS): void {
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const observed = new Map<string, SessionChatState>();
    const check = () => {
      const map = store.getState();
      // Runs on every dispatch: short-circuit when idle.
      if (timers.current.size === 0) {
        let any = false;
        for (const s of map.values()) if (watchedHere(s)) { any = true; break; }
        if (!any) return;
      }
      for (const [sid, session] of map) {
        const existing = timers.current.get(sid);
        if (watchedHere(session)) {
          // Another session's dispatch must not postpone this timeout.
          if (existing && observed.get(sid) === session) continue;
          observed.set(sid, session);
          if (existing) clearTimeout(existing);
          const pending = session.compactionPending!;
          const timer = setTimeout(() => {
            // A queued old callback must not expire a newer operation.
            if (timers.current.get(sid) !== timer) return;
            timers.current.delete(sid);
            observed.delete(sid);
            const current = store.getState().get(sid)?.compactionPending;
            if (current && (pending.id !== undefined ? current.id === pending.id : current === pending)) {
              dispatch({ type: 'COMPACTION_COMPLETE', sessionId: sid, operationId: pending.id, markerId: `compact-timeout-${Date.now()}`, afterContextTokens: null, aborted: true });
            }
          }, limitMs);
          timers.current.set(sid, timer);
        } else if (existing) {
          clearTimeout(existing);
          timers.current.delete(sid);
          observed.delete(sid);
        }
      }
      for (const [sid, timer] of timers.current) if (!map.has(sid)) {
        clearTimeout(timer); timers.current.delete(sid); observed.delete(sid);
      }
    };
    check();
    const unsubscribe = store.subscribeAll(check);
    return () => {
      unsubscribe();
      for (const timer of timers.current.values()) clearTimeout(timer);
      timers.current.clear();
    };
  }, [store, dispatch, limitMs]);
}
