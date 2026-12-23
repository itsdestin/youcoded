// A page's frame may not show pop-ups or download files (PageHost's sandbox), and the browser drops them without a
// word: a delete that "asks first" does nothing, an export saves nothing. The page reports each one and this says so.
import { useEffect, useRef } from 'react';
import { Callout } from '../ui';

/** A notice over a page gives its height, so the page can start below it. The words wrap differently on every width,
 *  so the room is measured. */
export function useNoticeHeight(onHeight: (px: number) => void) {
  const boxRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = boxRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => onHeight(el.offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, [onHeight]);
  return boxRef;
}

export type PageBlockedKind = 'alert' | 'confirm' | 'prompt' | 'download';

/** The words for one report, or null when it is not one. The page wrote `text`: one line, cut short, quoted. */
export function blockedWords(kind: unknown, text: unknown): string | null {
  if (typeof text !== 'string') return null;
  const flat = text.replace(/\s+/g, ' ').trim();
  const said = flat.length > 160 ? `${flat.slice(0, 159)}…` : flat;
  const ask = ' Ask your assistant to change the page so it does this on the page itself.';
  if (kind === 'alert') return said ? `This page says: “${said}”` : null;
  if (kind === 'confirm') return `The page asked “${said}” in a pop-up YouCoded can’t show, so it got “No”.${ask}`;
  if (kind === 'prompt') return `The page asked “${said}” in a pop-up YouCoded can’t show, so it got no answer.${ask}`;
  if (kind === 'download') return `The page tried to download ${said ? `“${said}”` : 'a file'}. Pages can’t download files, so nothing was saved. Ask your assistant to save it another way.`;
  return null;
}

export function PageBlockedNotice({ words, top, onHeight, onDismiss }: { words: string; top: number; onHeight: (px: number) => void; onDismiss: () => void }) {
  const boxRef = useNoticeHeight(onHeight);
  return (
    <div ref={boxRef} className="absolute inset-x-0 z-10 p-3" style={{ top }} data-page-blocked>
      {/* The warning tint is see-through: the plain surface under it keeps the page's words from showing through. */}
      <div className="bg-panel rounded-lg">
        <Callout tone="warning" role="status" compact onDismiss={onDismiss}>{words}</Callout>
      </div>
    </div>
  );
}
