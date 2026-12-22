import { useCallback, useEffect, useRef, useState } from 'react';
import { META_UNSUPPORTED_FALLBACK, type SessionFlagName, type SessionMetaResult } from '../../shared/types';
import type { TagRecord } from '../../shared/tags';
import { useOnRemoteReconnect } from './useOnRemoteReconnect';
import { plainMessage } from '../utils/ipc-error';
import { announceFailed } from '../utils/announce';

export interface SessionMetaApi {
  tags: Set<string>;   // applied tag ids
  /** Name/colour of the applied tags as the answering device knows them (a watched chat's tags may not be in this device's own list). */
  tagDefs: TagRecord[];
  note: string;
  /** Reserved flags set. A host that does not report them means none. */
  flags: Partial<Record<SessionFlagName, boolean>>;
  /** False when the backend refuses writes, or the tags and note could not be READ (so nothing
  *  overwrites what was never shown). Disable the controls. */
  supported: boolean;
  /** Why `supported` is false, for the tooltip. */
  unsupportedReason: string;
  setTag: (tagId: string, next: boolean) => void;
  setNote: (text: string) => void;
  setFlag: (flag: SessionFlagName, next: boolean) => void;
}

export function useSessionMeta(sessionId: string | null): SessionMetaApi {
  const [tags, setTags] = useState<Set<string>>(new Set());
  const [flags, setFlags] = useState<Partial<Record<SessionFlagName, boolean>>>({});
  const [tagDefs, setTagDefs] = useState<TagRecord[]>([]);
  const [note, setNoteState] = useState('');
  // True so controls do not flash disabled.
  const [supported, setSupported] = useState(true);
  // Last value the backend CONFIRMED: the rollback target (not the previous optimistic value).
  const savedNote = useRef('');
  const confirmedTags = useRef<Set<string>>(new Set());
  const confirmedFlags = useRef<Partial<Record<SessionFlagName, boolean>>>({});
  // Counts note edits: a read started before the latest keystroke must not snap letters back.
  const noteEdits = useRef(0);
  // Only the newest read may land.
  const readSeq = useRef(0);
  const [unsupportedReason, setUnsupportedReason] = useState(META_UNSUPPORTED_FALLBACK);
  // A refused write rolls back and says so, only while this conversation is on screen.
  // Newest save per field wins: an older answer neither rolls back nor speaks.
  const fieldSeq = useRef<Record<string, number>>({});
  const nextSeq = (key: string) => (fieldSeq.current[key] = (fieldSeq.current[key] ?? 0) + 1);
  const liveSession = useRef<string | null>(sessionId);
  liveSession.current = sessionId;
  useEffect(() => () => { liveSession.current = null; }, []);
  const sayRefused = useCallback((forSession: string, what: string, res: any) => {
    if (liveSession.current !== forSession || res?.unsupported) return;
    announceFailed(what, res?.error);
  }, []);

  // Only an explicit `unsupported` refusal flips `supported`; other failures never touch it.
  const noteRefusal = useCallback((res: any) => {
    if (!res?.unsupported) return;
    setSupported(false);
    // Not res.error: it can be a machine string. Only an explicit user-facing reason is shown.
    if (res.unsupportedReason) setUnsupportedReason(String(res.unsupportedReason));
  }, []);

  const refetch = useCallback((opts?: { keepOnFailure?: boolean }) => {
    if (!sessionId) { setTags(new Set()); setFlags({}); setNoteState(''); savedNote.current = ''; confirmedTags.current = new Set(); confirmedFlags.current = {}; setSupported(true); return; }
    const editsAtStart = noteEdits.current;
    const mine = ++readSeq.current;
    // A failed read locks the editor: setNote saves the WHOLE text, so typing into an empty
    // editor would replace a note nobody was shown.
    const markUnreadable = (reason: string) => {
      setTags(new Set()); setFlags({}); setNoteState(''); savedNote.current = ''; confirmedTags.current = new Set(); confirmedFlags.current = {};
      setSupported(false);
      setUnsupportedReason(`Couldn't load this conversation's tags and note, so they can't be changed here: ${reason}`);
    };
    Promise.resolve(window.claude.session.getMeta(sessionId))
      .then((m: SessionMetaResult) => {
        if (mine !== readSeq.current) return;
        if (m?.unreadable) { markUnreadable(m.unreadable); return; }
        setTags(new Set(m?.tags ?? []));
        setTagDefs(Array.isArray(m?.tagDefs) ? m.tagDefs : []);
        confirmedTags.current = new Set(m?.tags ?? []);   // server truth is the rollback target
        // An older peer omits the field.
        setFlags(m?.flags ?? {});
        confirmedFlags.current = { ...(m?.flags ?? {}) };
        if (noteEdits.current === editsAtStart) {
          setNoteState(m?.note ?? '');
          // Server truth resets the rollback target.
          savedNote.current = m?.note ?? '';
        }
        // A missing field means supported.
        setSupported(m?.supported !== false);
        setUnsupportedReason(m?.unsupportedReason || META_UNSUPPORTED_FALLBACK);
      })
      .catch((err: unknown) => {
        if (mine !== readSeq.current) return;
        // A failed re-read keeps what is shown; a failed first read is unreadable (writes disabled).
        if (opts?.keepOnFailure) return;
        markUnreadable(plainMessage(err));
      });
  }, [sessionId]);

  // Changes made while the phone was away sent no event.
  useOnRemoteReconnect(() => refetch({ keepOnFailure: true }));

  useEffect(() => {
    refetch();
    // Refetch on ANY meta change, not gated on the id: a live session's event carries the Claude
    // id while this hook holds the desktop id.
    const off = window.claude.on?.sessionMetaChanged?.(() => refetch());
    return () => { readSeq.current++; if (typeof off === 'function') off(); };
  }, [sessionId, refetch]);

  const setTag = useCallback((tagId: string, next: boolean) => {
    if (!sessionId) return;
    const mine = nextSeq(`tag:${tagId}`);
    const isNewest = () => fieldSeq.current[`tag:${tagId}`] === mine;
    // Roll back to what the server last accepted.
    const revert = () => setTags((prev) => {
      const s = new Set(prev); if (confirmedTags.current.has(tagId)) s.add(tagId); else s.delete(tagId); return s;
    });
    setTags((prev) => { const s = new Set(prev); if (next) s.add(tagId); else s.delete(tagId); return s; });
    // Optimistic, rolled back on ok:false. A transport rejection keeps the optimistic value.
    try {
      Promise.resolve(window.claude.session.setTag(sessionId, tagId, next))
        .then((res: any) => {
          // Only the newest save confirms, and never for a conversation we have left.
          if (liveSession.current !== sessionId) return;
          if (!res || res.ok !== false) { if (isNewest()) { if (next) confirmedTags.current.add(tagId); else confirmedTags.current.delete(tagId); } return; }
          if (isNewest()) { revert(); noteRefusal(res); sayRefused(sessionId, 'save this tag change', res); }
        })
        .catch(() => {});
    } catch { /* backend logs */ }
  }, [sessionId, noteRefusal, sayRefused]);

  const setNote = useCallback((text: string) => {
    if (!sessionId) return;
    const myEdit = ++noteEdits.current;
    // The confirmed text is a ref, current across two calls.
    setNoteState(text);
    try {
      Promise.resolve(window.claude.session.setNote(sessionId, text))
        .then((res: any) => {
          if (liveSession.current !== sessionId) return;   // another conversation is on screen now: this answer is not about it
          if (!res || res.ok !== false) { if (noteEdits.current === myEdit) savedNote.current = text; return; }   // only the newest edit confirms
          if (noteEdits.current === myEdit) { setNoteState(savedNote.current); noteRefusal(res); sayRefused(sessionId, 'save the note', res); }
        })
        .catch(() => {});
    } catch { /* backend logs */ }
  }, [sessionId, noteRefusal, sayRefused]);

  // Same optimistic-then-revert contract as setTag.
  const setFlag = useCallback((flag: SessionFlagName, next: boolean) => {
    if (!sessionId) return;
    const mine = nextSeq(`flag:${flag}`);
    setFlags((f) => ({ ...f, [flag]: next }));
    try {
      Promise.resolve(window.claude.session.setFlag(sessionId, flag, next))
        .then((res: any) => {
          if (liveSession.current !== sessionId) return;   // answer for a conversation we have left
          if (!res || res.ok !== false) { if (fieldSeq.current[`flag:${flag}`] === mine) confirmedFlags.current[flag] = next; return; }   // only the newest save confirms
          if (fieldSeq.current[`flag:${flag}`] === mine) { setFlags((f) => ({ ...f, [flag]: !!confirmedFlags.current[flag] })); noteRefusal(res); sayRefused(sessionId, 'save this change', res); }
        })
        .catch(() => {});
    } catch { /* backend logs */ }
  }, [sessionId, noteRefusal, sayRefused]);

  return { tags, tagDefs, flags, note, supported, unsupportedReason, setTag, setNote, setFlag };
}
