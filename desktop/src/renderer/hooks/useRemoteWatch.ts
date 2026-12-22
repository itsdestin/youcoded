import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createWatchSet } from '../state/watch-set';
import type { FirstPageLoader } from '../state/first-page-loader';

type Outcome = 'ok' | 'failed';

/**
* Which conversations a PHONE watches (the computer's windows own theirs; `enabled` false):
* the one on screen plus the last few (state/watch-set.ts). Watching is `session:open`; one
* that drops out is `session:unwatch`ed and keeps what was drawn. The rest get only the
* computer's summary.
*/
export function useRemoteWatch(opts: {
  enabled: boolean;
  activeId: string | null;
  sessionIds: readonly string[];
  /** Before the computer's list arrives, empty `sessionIds` means "not known yet". */
  listLoaded?: boolean;
  loader: FirstPageLoader;
}) {
  const { enabled, activeId, sessionIds, listLoaded = true, loader } = opts;
  const setRef = useRef(createWatchSet());
  /** Fills running now: their screen shows loading, not empty. */
  const [filling, setFilling] = useState<ReadonlySet<string>>(new Set());

  const watch = useCallback((sid: string): Promise<Outcome> => {
    // A past chat's tab is not a session the computer knows.
    if (!enabled || !sid || sid.startsWith('pending-handoff:') || sid.startsWith('past:')) return Promise.resolve('ok');
    const { added, evicted } = setRef.current.touch(sid);
    for (const old of evicted) {
      // A running open belongs to the ending watch; the next must start anew.
      loader.abandon(old);
      // Fire and forget: a lost message only costs extra pushes until reconnect.
      try { Promise.resolve((window.claude.session as { unwatch?: (id: string) => Promise<unknown> }).unwatch?.(old)).catch(() => {}); } catch { /* bridge without it */ }
    }
    if (!added) return Promise.resolve('ok');
    setFilling((prev) => new Set(prev).add(sid));
    return loader.watch(sid).then((outcome) => outcome, () => 'failed' as const).then((outcome) => {
      setFilling((prev) => { if (!prev.has(sid)) return prev; const n = new Set(prev); n.delete(sid); return n; });
      return outcome;
    });
  }, [enabled, loader]);

  // The active one is always watched (a tap calls `watch` first so loading shows before the switch).
  useEffect(() => { if (activeId) void watch(activeId); }, [activeId, watch]);

  // Forget ended conversations, only once the list is in, or a reopened phone forgets and refills.
  useEffect(() => {
    if (!listLoaded) return;
    const live = new Set(sessionIds);
    for (const id of setRef.current.ids()) if (!live.has(id)) setRef.current.forget(id);
  }, [sessionIds, listLoaded]);

  return useMemo(() => ({
    watch,
    /** Refill after reconnect or Refresh: watched ones only. */
    watchedIds: () => (enabled ? setRef.current.ids() : null),
    /** Still waiting for first content? Also true for the one frame between switching and the
    *  fill starting, so an empty conversation is never drawn. Used only while the timeline is empty. */
    isFilling: (sid: string) => enabled && (filling.has(sid) || (sid === activeId && !setRef.current.has(sid))),
  }), [watch, enabled, filling, activeId]);
}
