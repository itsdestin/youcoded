// Reading mode's "add a comment" box, right at the selection (Comments mode uses the card's
// own textarea). The anchor is read LIVE through `getAnchor`, never frozen: adding a comment
// often destroys the selection (the highlight splits it; a Word file redraws).
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ErrorState } from '../ui/states';
import { OverlayPanel, POPOVER_Z } from '../overlays/Overlay';
import { placeBubble, visibleRectOf } from '../ui/anchor-position';
import type { DocComment } from '../../state/doc-comments-store';
import { CommentComposer } from './CommentComposer';

const GAP = 6;
// Clears the floating Edit button (SessionDrawer), which the box must not land on.
const FAB_RESERVED_BOTTOM = 90;

interface Props {
  comment: DocComment;
  /** Where the commented words are now (viewport rect), or null while not drawn. */
  getAnchor: () => DOMRect | null;
  /** The viewer's content area: the box stays inside its visible part. */
  boundsEl: HTMLElement | null;
  onTextChange: (text: string) => void;
  /** Keeps the comment. */
  onDone: () => void;
  onCancel: () => void;
}

export function NewCommentPopover({ comment, getAnchor, boundsEl, onTextChange, onDone, onCancel }: Props) {
  const textRef = useRef<HTMLTextAreaElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: 0, top: 0 });
  // While the words are briefly not drawn, the box stays where it was.
  const lastAnchorRef = useRef<DOMRect | null>(null);

  const place = useCallback(() => {
    const live = getAnchor();
    if (live) lastAnchorRef.current = live;
    // No anchor yet: top-left of the visible panel, never the whole document's rect.
    const rect = live ?? lastAnchorRef.current
      ?? (boundsEl ? (() => { const v = visibleRectOf(boundsEl); return new DOMRect(v.left, v.top, 0, 0); })() : new DOMRect());
    const trigger = { getBoundingClientRect: () => rect } as unknown as HTMLElement;
    const next = placeBubble(
      trigger,
      panelRef.current,
      { placement: 'bottom', align: 'start', gapBelow: GAP, gapAbove: GAP, reserveBottom: FAB_RESERVED_BOTTOM },
      boundsEl,
    );
    setPos((p) => (p.left === next.left && p.top === next.top ? p : next));
  }, [getAnchor, boundsEl]);

  useLayoutEffect(() => { place(); }, [place, comment.id]);

  // Follow the words on scroll or resize, one placement per frame (performance.md rule 6).
  // Capture phase: the viewer's scroll events don't bubble to window.
  useEffect(() => {
    let frame = 0;
    const onMove = (e: Event) => {
      // Only scrolls that can move the words, never the chat's or this box's own.
      const t = e.target;
      if (e.type === 'scroll' && boundsEl && t instanceof Node && t !== document && !t.contains(boundsEl)) return;
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; place(); });
    };
    window.addEventListener('scroll', onMove, { capture: true, passive: true });
    window.addEventListener('resize', onMove);
    // Text can re-wrap with no scroll or window resize (divider drag, font or picture load),
    // so watch the content's size too.
    const ro = boundsEl && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => onMove(new Event('reflow'))) : null;
    if (ro && boundsEl) ro.observe(boundsEl);
    // A font load can re-wrap without changing the content's size.
    const fonts = typeof document !== 'undefined' ? document.fonts : undefined;
    const onFonts = () => onMove(new Event('reflow'));
    fonts?.addEventListener?.('loadingdone', onFonts);
    return () => {
      ro?.disconnect();
      fonts?.removeEventListener?.('loadingdone', onFonts);
      if (frame) cancelAnimationFrame(frame);
      window.removeEventListener('scroll', onMove, { capture: true });
      window.removeEventListener('resize', onMove);
    };
  }, [place, boundsEl]);

  // A box brought back by a failed save leaves the keyboard where the person is now.
  useEffect(() => { if (!comment.error) textRef.current?.focus(); }, []);

  // Click-away keeps a non-empty note and drops an empty one. An unsaved one stays put: posting it
  // again on every click elsewhere would fail and reopen the box.
  const failed = !!comment.error;
  useEffect(() => {
    const onDown = (e: Event) => {
      if (failed || panelRef.current?.contains(e.target as Node)) return;
      if (comment.text.trim()) onDone(); else onCancel();
    };
    window.addEventListener('mousedown', onDown, true);
    return () => window.removeEventListener('mousedown', onDown, true);
  }, [comment.text, failed, onDone, onCancel]);

  // Portaled: inside the file pane's backdrop roots it couldn't frost, and the fade may clip it.
  return createPortal(
    // p-3: the guide's 12px card padding.
    <OverlayPanel
      ref={panelRef}
      layer={4}
      className="fixed w-64 p-3 text-xs"
      style={{ zIndex: POPOVER_Z, left: pos.left, top: pos.top, borderRadius: 'var(--radius-lg)' }}
    >
      {/* A cell comment names its cell: the value alone wouldn't say which one. */}
      <p className="text-2xs text-fg-muted truncate mb-1.5">
        {comment.cell ? `Cell ${comment.cell}${comment.sheet ? ` on ${comment.sheet}` : ''}` : <>&ldquo;{comment.quote}&rdquo;</>}
      </p>
      <CommentComposer
        textRef={textRef}
        value={comment.text}
        onChange={onTextChange}
        onSubmit={onDone}
        onEscape={onCancel}
        placeholder="Add a comment…"
        ariaLabel="New comment"
        sendLabel="Post comment"
        keepFocusOnSend
      />
      {/* A failed add keeps the draft open with the real cause and Retry. */}
      {comment.error && (
        <ErrorState
          className="mt-1.5" message={comment.error.message} onRetry={comment.error.onRetry}
          moreActions={[{ label: 'Discard', onClick: onCancel }]}
        />
      )}
    </OverlayPanel>,
    document.body,
  );
}
