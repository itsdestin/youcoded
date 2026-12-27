import { useEffect, useState } from 'react';
import { MODES_SAVED_EVENT } from '../state/modes-saved';

/**
 * Saved Fast and Effort for the status chips. `read` stays false until a real answer, so chips hide instead of showing
 * defaults as a choice; a failed answer keeps what is there. Re-reads when `reloadKey` changes and after a typed command saves.
 * WHY per chat (Destin, 2026-12-18): the chips follow the OPEN chat's own values; `read` goes false on a chat change or a null answer, so another chat's values never sit under this one's name.
 */
export function useModelModes(reloadKey: unknown, sessionId?: string | null) {
  // WHY one state value that remembers WHICH chat it answered for: hiding the chips on a chat change is then a comparison while drawing, not a state write that redraws on every tab switch.
  const [got, setGot] = useState<{ id: string | null | undefined; fast: boolean; effort: string; read: boolean }>({ id: undefined, fast: false, effort: 'auto', read: false });
  const [saved, setSaved] = useState(0);
  useEffect(() => {
    const again = () => setSaved((n) => n + 1);
    window.addEventListener(MODES_SAVED_EVENT, again);
    return () => window.removeEventListener(MODES_SAVED_EVENT, again);
  }, []);
  useEffect(() => {
    const api = window.claude?.modes;
    if (!api) return;
    let cancelled = false;
    Promise.resolve(api.get(sessionId ? { sessionId } : undefined)).then((m: { fast?: boolean; effort?: string } | null) => {
      if (cancelled) return;
      // null = nothing recorded for this chat (one that runs on another device)
      if (!m || typeof m !== 'object') { setGot((p) => (p.id === sessionId && !p.read ? p : { id: sessionId, fast: false, effort: 'auto', read: false })); return; }
      const fast = !!m.fast;
      // a re-read that changes nothing writes nothing
      setGot((p) => { const effort = m.effort || (p.id === sessionId ? p.effort : 'auto'); return p.id === sessionId && p.read && p.fast === fast && p.effort === effort ? p : { id: sessionId, fast, effort, read: true }; });
    }).catch(() => { /* stay hidden / keep last values — silence over a false notice */ });
    return () => { cancelled = true; };
  }, [reloadKey, saved, sessionId]);
  // a chat with no answer of its own yet shows no chip
  const mine = got.id === sessionId;
  return { fast: mine ? got.fast : false, effort: mine ? got.effort : 'auto', read: mine && got.read };
}
