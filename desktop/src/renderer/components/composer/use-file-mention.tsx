// Typing "@" in the message box lists the files in the chat's folder; picking one attaches it. The box keeps the
// focus throughout: arrows, Enter and Tab are taken from its own key handler, Escape from the app's dismiss stack
// (which leaves the typed "@" where it is).
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { mentionAt, matchesMention, replaceMention } from '../../../shared/file-mention';
import { NO_FOLDER_CWD, NO_FOLDER_DIR_NAME } from '../../../shared/no-folder';
import { useEscClose } from '../../hooks/use-esc-close';
import { createFileSearch, type FoundFiles } from './file-search';
import { FileMentionList } from './FileMentionList';

const DEBOUNCE_MS = 100;

interface Args {
  sessionId: string;
  /** The chat's folder; absent = "@" is ordinary text. */
  folder: string | undefined;
  enabled: boolean;
  text: string;
  inputRef: React.RefObject<HTMLTextAreaElement | null>;
  onPick: (next: { text: string; caret: number }, path: string) => void;
}

const nameOf = (rel: string) => rel.slice(rel.lastIndexOf('/') + 1);

function joinPath(folder: string, rel: string): string {
  const windows = folder.includes('\\') && !folder.includes('/');
  return `${folder.replace(/[\\/]+$/, '')}${windows ? '\\' : '/'}${windows ? rel.replace(/\//g, '\\') : rel}`;
}

export function useFileMention({ sessionId, folder, enabled, text, inputRef, onPick }: Args) {
  /** Where the "@" that opened the list is. Only typing one sets it: a restored draft full of "@" stays quiet. */
  const [anchor, setAnchor] = useState<number | null>(null);
  const [caret, setCaret] = useState(0);
  const [index, setIndex] = useState(0);
  const moved = useRef(false);
  const [found, setFound] = useState<(FoundFiles & { folder: string; failed?: boolean }) | null>(null);
  const [attempt, setAttempt] = useState(0);

  const close = useCallback(() => { setAnchor(null); setFound(null); }, []);
  useEffect(close, [sessionId, close]);
  // The "@" was deleted, or the box was sent or cleared.
  useEffect(() => { if (anchor !== null && text[anchor] !== '@') close(); }, [anchor, text, close]);

  const at = anchor !== null && enabled && folder ? mentionAt(text, caret) : null;
  const mention = at && at.start === anchor ? at : null;
  const open = mention !== null;
  const query = mention?.query ?? null;
  const noFolder = folder === NO_FOLDER_CWD || folder?.replace(/[\\/]+$/, '').endsWith(NO_FOLDER_DIR_NAME) === true;

  const search = useMemo(() => (folder && anchor !== null ? createFileSearch(folder) : null), [folder, anchor, attempt]); // eslint-disable-line react-hooks/exhaustive-deps -- `attempt` is Try again: a fresh search
  useEffect(() => {
    if (query === null || !folder || noFolder || !search) return;
    let stale = false;
    const timer = setTimeout(() => {
      search(query).then(
        (r) => { if (!stale) setFound({ ...r, folder }); },
        () => { if (!stale) setFound({ files: [], truncated: false, folder, failed: true }); },
      );
    }, DEBOUNCE_MS);
    return () => { stale = true; clearTimeout(timer); };
  }, [query, folder, noFolder, search]);

  useEffect(() => { setIndex(0); moved.current = false; }, [query]);

  // Narrow what is already listed at once, so Enter can never pick a name that stopped matching.
  const files = found && found.folder === folder && query !== null ? found.files.filter((f) => matchesMention(f, query)) : [];
  const selected = Math.min(index, Math.max(0, files.length - 1));

  useEscClose(open, close, { notPopup: true });

  const pick = (rel: string) => {
    if (!mention || !folder) return;
    const next = replaceMention(text, mention.start, mention.start + 1 + mention.query.length, nameOf(rel));
    close();
    onPick(next, joinPath(folder, rel));
  };

  return {
    open,
    /** From the box's onChange, with the words before this change. */
    onChange(next: string, previous: string, at: number) {
      setCaret(at);
      if (enabled && folder && next.length === previous.length + 1 && next[at - 1] === '@' && mentionAt(next, at)) {
        setAnchor(at - 1);
        setFound(null);
      }
    },
    /** From the box's onSelect: the caret moved. */
    onCaret() { if (anchor !== null) setCaret(inputRef.current?.selectionStart ?? 0); },
    close,
    /** Photo-only build: open as if the last "@" of these words had just been typed. */
    openForShot(words: string) { setAnchor(words.lastIndexOf('@')); setCaret(words.length); },
    /** True when the key was used here. */
    onKeyDown(e: React.KeyboardEvent): boolean {
      if (!open || files.length === 0) return false;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        moved.current = true;
        setIndex((selected + (e.key === 'ArrowDown' ? 1 : files.length - 1)) % files.length);
        return true;
      }
      // With nothing typed after "@" and no arrow pressed, Enter still sends: nothing has been chosen.
      if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey && !e.nativeEvent.isComposing && (query || moved.current)) {
        e.preventDefault();
        e.stopPropagation();
        pick(files[selected]);
        return true;
      }
      return false;
    },
    list: open ? (
      <FileMentionList
        files={files}
        selected={selected}
        onPick={pick}
        status={noFolder ? 'no-folder' : found?.failed ? 'failed' : !found && files.length === 0 ? 'searching' : files.length === 0 ? 'none' : 'ok'}
        query={query ?? ''}
        truncated={!!found?.truncated}
        onRetry={() => { setFound(null); setAttempt((n) => n + 1); }}
      />
    ) : null,
  };
}
