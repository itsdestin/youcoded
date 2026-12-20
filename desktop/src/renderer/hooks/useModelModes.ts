import { useEffect, useState } from 'react';

/**
 * Fast + Effort values for the status-bar chips, for the OPEN CHAT. `read` stays false until a real answer has arrived,
 * so the chips can stay hidden instead of showing "auto / off" as if the user had chosen that
 * (card #134 round 4, Destin Q-1). A failed or non-object answer (including a phone's "not available here")
 * leaves `read` as it was: hidden if never read, last real values if read before. No error is shown.
 * Re-reads whenever `reloadKey` changes (the model picker closing) and whenever the open chat changes.
 *
 * WHY per chat (Destin, 2026-12-18): the chips used to show one device-wide value, so they could be wrong for the chat on screen.
 * WHY `read` goes back to false on a chat change or a null answer: the previous chat's values must never sit under another chat's name while the answer is on its way,
 * and a chat that runs on another device and has nothing recorded yet (null) shows no chip rather than this device's own value.
 */
export function useModelModes(reloadKey: unknown, sessionId?: string | null) {
  // WHY one state value that remembers WHICH chat it answered for (render-budget fix): hiding the chips on a chat change used to be a state write inside the effect, which cost the whole app shell an extra
  // redraw on every tab switch. Now the chips are hidden by comparing, while drawing, the chat the answer belongs to with the chat on screen, so a switch writes nothing until the answer itself arrives.
  const [got, setGot] = useState<{ id: string | null | undefined; fast: boolean; effort: string; read: boolean }>({ id: undefined, fast: false, effort: 'auto', read: false });
  useEffect(() => {
    const api = (window.claude as any)?.modes;
    if (!api) return;
    let cancelled = false;
    Promise.resolve(api.get(sessionId ? { sessionId } : undefined)).then((m: { fast?: boolean; effort?: string } | null) => {
      if (cancelled) return;
      if (!m || typeof m !== 'object') { setGot((p) => (p.id === sessionId && !p.read ? p : { id: sessionId, fast: false, effort: 'auto', read: false })); return; }   // null = nothing recorded for this chat (one that runs on another device)
      const fast = !!m.fast;
      // a re-read that changes nothing writes nothing
      setGot((p) => { const effort = m.effort || (p.id === sessionId ? p.effort : 'auto'); return p.id === sessionId && p.read && p.fast === fast && p.effort === effort ? p : { id: sessionId, fast, effort, read: true }; });
    }).catch(() => { /* stay hidden / keep last values — silence over a false notice */ });
    return () => { cancelled = true; };
  }, [reloadKey, sessionId]);
  // another chat's answer is never shown under this chat's name; a chat with no answer yet shows no chip
  const mine = got.id === sessionId;
  return { fast: mine ? got.fast : false, effort: mine ? got.effort : 'auto', read: mine && got.read };
}
