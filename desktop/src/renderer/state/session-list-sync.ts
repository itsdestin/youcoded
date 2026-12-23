// After a remote reconnect, drops pills for conversations that ended or moved while away
// (`session:created` replays only add). Pure, so tested without mounting App.
import { useOnRemoteReconnect } from '../hooks/useOnRemoteReconnect';

/** Pill ids the computer no longer lists. `keep` leaves alone a pending hand-off tab and a
 *  conversation another device took over (its "moved" gate needs the pill). */
export function endedSessionIds(
  current: ReadonlyArray<{ id: string }>,
  listed: unknown,
  keep: (id: string) => boolean,
): string[] {
  // Anything but a real list is "no answer", never "everything ended".
  if (!Array.isArray(listed)) return [];
  const live = new Set(listed.map((x: { id?: unknown }) => x?.id));
  return current.filter((s) => !keep(s.id) && !live.has(s.id)).map((s) => s.id);
}

/** A replayed `session:created` can only change the name. Same array when unchanged. */
export function withAnnouncedName<T extends { id: string; name?: string }>(prev: T[], info: { id: string; name?: string }): T[] {
  const known = prev.find((s) => s.id === info.id);
  if (!known || !info.name || known.name === info.name) return prev;
  return prev.map((s) => (s.id === info.id ? { ...s, name: info.name } : s));
}

/** Only ids present when the reconnect FIRES can be dropped: a session created while the
 *  computer builds its list is not in the reply. A failed ask changes nothing. */
export function useDropEndedSessionsOnReconnect(
  registry: { get(): { sessions: ReadonlyArray<{ id: string }>; moved: ReadonlyMap<string, unknown>; ended: ReadonlyMap<string, unknown> } },
  remove: (id: string) => void,
): void {
  useOnRemoteReconnect(() => {
    // Moved and crashed pills stay: each is on screen to say what happened.
    const keep = (id: string) => String(id).startsWith('pending-handoff:') || registry.get().moved.has(id) || registry.get().ended.has(id);
    const heldThen = registry.get().sessions.map((s) => ({ id: s.id }));
    void (window.claude.session.list() as Promise<unknown>).then((list) => { for (const id of endedSessionIds(heldThen, list, keep)) remove(id); }).catch(() => {});
  });
}
