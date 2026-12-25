// Tags + note for a PREVIEWED (past) conversation in SessionDrawer. Optimistic apply, revert
// on refusal or throw, as ResumeBrowser does.
import { useEffect, useState, useRef } from 'react';
import { announceFailed, announceNoteNotSaved, announceNoteSaved } from '../utils/announce';
import { plainMessage } from '../utils/ipc-error';
import type { SessionFlagName } from '../../shared/types';

interface PreviewMetaState {
  /** Tag ids, not labels. */
  tags: string[];
  note: string;
  /** Reserved flags (priority, complete). */
  flags: Partial<Record<SessionFlagName, boolean>>;
  loading: boolean;
  /** Why tags and note could not be read, or null. Writes are refused while set: saveNote
  *  writes the WHOLE text and would replace a note nobody was shown. */
  unreadable: string | null;
}

export interface PreviewMetaApi extends PreviewMetaState {
  toggleTag: (tagId: string, next: boolean) => Promise<void>;
  saveNote: (note: string) => Promise<void>;
  toggleFlag: (flag: SessionFlagName, next: boolean) => Promise<void>;
  /** Retry an unreadable read. */
  reload: () => void;
}

const EMPTY: PreviewMetaState = { tags: [], note: '', flags: {}, loading: false, unreadable: null };

/** null when nothing is previewed. */
export function usePreviewMeta(id: string | null): PreviewMetaApi {
  const [state, setState] = useState<PreviewMetaState>(EMPTY);
  // reload() bumps this.
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    // Drop a superseded answer.
    let cancelled = false;
    if (!id) { setState(EMPTY); return; }
    setState({ ...EMPTY, loading: true });
    // Async IIFE: a host without the channel degrades to empty instead of throwing on `.then`.
    (async () => {
      try {
        const res: any = await window.claude?.session?.getMeta?.(id);
        if (cancelled) return;
        if (typeof res?.unreadable === 'string' && res.unreadable) {
          setState({ ...EMPTY, unreadable: res.unreadable });
          return;
        }
        setState({
          tags: Array.isArray(res?.tags) ? res.tags : [],
          note: typeof res?.note === 'string' ? res.note : '',
          // An older peer omits flags.
          flags: res?.flags && typeof res.flags === 'object' ? res.flags : {},
          loading: false,
          unreadable: null,
        });
      } catch (e) {
        if (!cancelled) setState({ ...EMPTY, unreadable: plainMessage(e) });
      }
    })();
    return () => { cancelled = true; };
  }, [id, attempt]);

  // A write can answer (or be retried from its notice) after another conversation is on screen: only the one
  // it was for is redrawn.
  const shown = useRef(id);
  shown.current = id;
  const redraw = (target: string, change: (s: PreviewMetaState) => PreviewMetaState) => {
    if (shown.current === target) setState(change);
  };

  // Not memoized, so rollback sees the latest state.
  const toggleTag = async (tagId: string, next: boolean) => {
    // Never write what could not be read.
    if (!id || state.unreadable) return;
    const apply = (val: boolean) => redraw(id, (s) => ({
      ...s,
      tags: val ? [...new Set([...s.tags, tagId])] : s.tags.filter((t) => t !== tagId),
    }));
    const failed = (cause: unknown) => { apply(!next); announceFailed('save this tag change', cause); };
    apply(next);
    try {
      const res: any = await window.claude.session.setTag(id, tagId, next);
      if (res && res.ok === false) failed(res);
    } catch (e) { failed(e); }
  };

  const writeNote = async (target: string, note: string, prevNote: string) => {
    const apply = (text: string) => redraw(target, (s) => ({ ...s, note: text }));
    const failed = (cause: unknown) => { apply(prevNote); announceNoteNotSaved(target, cause, () => { void writeNote(target, note, prevNote); }); };
    apply(note);
    try {
      const res: any = await window.claude.session.setNote(target, note);
      if (res && res.ok === false) failed(res);
      else announceNoteSaved(target);
    } catch (e) { failed(e); }
  };

  const saveNote = async (note: string) => {
    // Never overwrite an unread note.
    if (!id || state.unreadable) return;
    await writeNote(id, note, state.note);
  };

  const toggleFlag = async (flag: SessionFlagName, next: boolean) => {
    if (!id || state.unreadable) return;
    const apply = (val: boolean) => redraw(id, (s) => ({ ...s, flags: { ...s.flags, [flag]: val } }));
    const failed = (cause: unknown) => { apply(!next); announceFailed('save this change', cause); };
    apply(next);
    try {
      const res: any = await window.claude.session.setFlag(id, flag, next);
      if (res && res.ok === false) failed(res);
    } catch (e) { failed(e); }
  };

  return { ...state, toggleTag, saveNote, toggleFlag, reload: () => setAttempt((a) => a + 1) };
}
