import { useEffect, useRef, useState } from 'react';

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
  const [fast, setFast] = useState(false);
  const [effort, setEffort] = useState('auto');
  const [read, setRead] = useState(false);
  const shownFor = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const api = (window.claude as any)?.modes;
    if (!api) return;
    let cancelled = false;
    // only a CHANGE of chat hides the chips (a re-read after the picker closes keeps the last values on screen meanwhile)
    if (shownFor.current !== sessionId) { shownFor.current = sessionId; setRead(false); }
    Promise.resolve(api.get(sessionId ? { sessionId } : undefined)).then((m: { fast?: boolean; effort?: string } | null) => {
      if (cancelled) return;
      if (!m || typeof m !== 'object') { setRead(false); return; }   // null = nothing recorded for this chat (one that runs on another device)
      setFast(!!m.fast);
      if (m.effort) setEffort(m.effort);
      setRead(true);
    }).catch(() => { /* stay hidden / keep last values — silence over a false notice */ });
    return () => { cancelled = true; };
  }, [reloadKey, sessionId]);
  return { fast, effort, read };
}
