// A paste over LONG_PASTE_CHARS is saved as a file and attached as a "Pasted text" card. Saving takes a moment
// (longer from a phone), so the chat it was pasted into holds Send until the card is there. If it cannot be
// saved, the words go into the box as an ordinary paste would have: a paste is never lost.
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { LONG_PASTE_CHARS } from '../../../shared/pasted-text';
import { rememberPastedText } from '../../state/pasted-text-store';

/** A long paste from the right-click menu, which inserts text without a paste event. */
export const PASTE_TEXT_EVENT = 'youcoded:composer-paste-text';

interface Args {
  sessionId: string;
  enabled: boolean;
  /** This message box: a menu paste asked on another box is not this one's. */
  box: RefObject<HTMLElement | null>;
  /** Attach the saved file to this chat's draft, on screen or not. */
  attach: (sessionId: string, path: string) => void;
  /** It could not be saved: put the words in this chat's box. */
  insert: (sessionId: string, text: string) => void;
}

export function useLongPaste(args: Args) {
  const latest = useRef(args);
  latest.current = args;
  const pending = useRef(new Map<string, number>());
  const [, redraw] = useState(0);

  /** True when this paste becomes a card. */
  const take = useCallback((text: string): boolean => {
    const { sessionId, enabled } = latest.current;
    if (!enabled || text.length <= LONG_PASTE_CHARS) return false;
    const count = (by: number) => { pending.current.set(sessionId, (pending.current.get(sessionId) ?? 0) + by); redraw((n) => n + 1); };
    count(1);
    void Promise.resolve()
      .then(() => window.claude.fs.savePastedText(text))
      .catch(() => null) // benign: the words go into the box below, which says it plainly enough
      .then((path) => {
        if (path) { rememberPastedText(path, text); latest.current.attach(sessionId, path); }
        else latest.current.insert(sessionId, text);
        count(-1);
      });
    return true;
  }, []);

  useEffect(() => {
    const listener = (e: Event) => {
      if (e.target instanceof Node && !latest.current.box.current?.contains(e.target)) return;
      // preventDefault tells the menu the words were taken (context-menu/build-menu.ts).
      if (take((e as CustomEvent<{ text?: string }>).detail?.text ?? '')) e.preventDefault();
    };
    window.addEventListener(PASTE_TEXT_EVENT, listener);
    return () => window.removeEventListener(PASTE_TEXT_EVENT, listener);
  }, [take]);

  return {
    take,
    /** Read at send time: state would be a render behind. */
    busy: (sessionId: string) => (pending.current.get(sessionId) ?? 0) > 0,
  };
}
