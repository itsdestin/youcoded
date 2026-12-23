// Two message boxes can hold one chat's unsent words: the main one, and the one beside a page or in the buddy
// window. The saved draft is what they share; this brings a box up to date when another one has changed it.
import { useCallback, useEffect, useRef } from 'react';
import { draftClearedSince, readRecoveryDraft } from '../../state/draft-recovery';
import { readComposerDraft } from '../composer-draft-recovery';

type Draft = { text: string; attachments: string[] };
const keyOf = (id: string) => `composer:${id}`;
const stamp = (id: string): string => {
  const saved = readRecoveryDraft(keyOf(id));
  return saved ? JSON.stringify([saved.text, saved.attachments ?? []]) : '';
};

export function useDraftSync(sessionId: string, covered: boolean | undefined, adopt: (draft: Draft) => void) {
  const live = useRef({ sessionId, adopt });
  live.current = { sessionId, adopt };
  const seen = useRef<{ id: string; stamp: string; at: number } | null>(null);
  /** The box and the saved copy agree as of now. */
  const note = useCallback((id: string) => { seen.current = { id, stamp: stamp(id), at: Date.now() }; }, []);
  if (!seen.current) note(sessionId);

  /** Another box sent, erased or rewrote it. A saved copy that was only lost does not count. */
  const changedElsewhere = useCallback((id: string): boolean => {
    const last = seen.current;
    if (!last || last.id !== id) return false;
    const now = stamp(id);
    return now !== last.stamp && (now !== '' || draftClearedSince(keyOf(id), last.at));
  }, []);

  /** Takes the newer saved draft into the box, and returns it; null when the box is already current. */
  const sync = useCallback((): Draft | null => {
    const id = live.current.sessionId;
    if (!changedElsewhere(id)) return null;
    const saved = readComposerDraft(keyOf(id));
    const draft = { text: saved?.text ?? '', attachments: saved?.attachments ?? [] };
    note(id);
    live.current.adopt(draft);
    return draft;
  }, [changedElsewhere, note]);

  useEffect(() => { if (!covered) sync(); }, [covered, sync]);
  useEffect(() => {
    window.addEventListener('focus', sync);
    return () => window.removeEventListener('focus', sync);
  }, [sync]);

  /** Whether a copy a box kept in memory at `at` may still be given back. */
  const stillHeld = useCallback((id: string, at: number) => !draftClearedSince(keyOf(id), at), []);
  return { note, sync, changedElsewhere, stillHeld };
}
