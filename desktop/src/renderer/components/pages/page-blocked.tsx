// A page's frame may not show pop-ups, print or download files (PageHost's sandbox), and the browser drops them
// without a word: a delete that "asks first" does nothing, an export saves nothing. A script error is as silent.
// The page reports each one and this says so.
import { useEffect, useRef } from 'react';
import { Button, Callout } from '../ui';
import { PAGE_SESSION_HIDDEN_CHARS } from '../../../shared/pages-types';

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

/** The page wrote it: one line, no hidden characters, cut short. */
function saidByPage(text: string): string {
  const flat = text.replace(new RegExp(PAGE_SESSION_HIDDEN_CHARS.source, 'gu'), ' ').replace(/\s+/g, ' ').trim();
  return flat.length > 160 ? `${flat.slice(0, 159)}…` : flat;
}

/** The message a script error puts in the page chat's box, for the person to send (never sent for them). */
export function pageErrorDraft(text: string): string {
  return `This page shows an error: “${saidByPage(text)}”. Please find the cause and fix it.`;
}

/** The words for one report, or null when it is not one. The page's `text` is quoted. */
export function blockedWords(kind: unknown, text: unknown): string | null {
  if (typeof text !== 'string') return null;
  const said = saidByPage(text);
  const ask = ' Ask your assistant to change the page so it does this on the page itself.';
  if (kind === 'alert') return said ? `This page says: “${said}”` : null;
  if (kind === 'confirm') return `The page asked “${said}” in a pop-up YouCoded can’t show, so it got “No”.${ask}`;
  if (kind === 'prompt') return `The page asked “${said}” in a pop-up YouCoded can’t show, so it got no answer.${ask}`;
  if (kind === 'print') return 'The page tried to print. Pages can’t print, so nothing happened. Ask your assistant to save it as a file instead.';
  if (kind === 'error') return said ? `Something in this page stopped working: “${said}”` : null;
  if (kind === 'download') return `The page tried to download ${said ? `“${said}”` : 'a file'}. Pages can’t download files, so nothing was saved. Ask your assistant to save it another way.`;
  return null;
}

export function PageBlockedNotice({ words, top, onHeight, onDismiss, onFix }: { words: string; top: number; onHeight: (px: number) => void; onDismiss: () => void; onFix?: () => void }) {
  const boxRef = useNoticeHeight(onHeight);
  return (
    <div ref={boxRef} className="absolute inset-x-0 z-10 p-3" style={{ top }} data-page-blocked>
      {/* The warning tint is see-through: the plain surface under it keeps the page's words from showing through. */}
      <div className="bg-panel rounded-lg">
        <Callout tone={onFix ? 'danger' : 'warning'} role="status" compact onDismiss={onDismiss}
          actions={onFix ? <Button size="sm" onClick={onFix}>Fix in chat</Button> : undefined}>{words}</Callout>
      </div>
    </div>
  );
}

/** A saved key the service or device turned away. Without `onPaste` this screen cannot take one (a phone). */
export function PageKeyNotice({ service, top, onHeight, onPaste }: { service: string; top: number; onHeight: (px: number) => void; onPaste?: () => void }) {
  const boxRef = useNoticeHeight(onHeight);
  return (
    <div ref={boxRef} className="absolute inset-x-0 z-10 p-3" style={{ top }} data-page-key-refused>
      <div className="bg-panel rounded-lg">
        <Callout tone="warning" role="status" compact actions={onPaste ? <Button size="sm" onClick={onPaste}>Paste a new key</Button> : undefined}>
          {onPaste ? `${service} refused your saved key.` : `${service} refused your saved key. Open this page on your computer to paste a new one.`}
        </Callout>
      </div>
    </div>
  );
}
