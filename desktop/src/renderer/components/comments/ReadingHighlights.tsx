// Reading mode's comment surface (no margin, document at full width):
//   - hover or click a highlight (HighlightHoverCard / Comments mode)
//   - release a text selection: buildContextMenu's OWN entries in the same <ContextMenu> as
//     right-click, so the two never drift. File viewer only; chat keeps right-click only.
//   - "Add comment": NewCommentPopover under the new highlight
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { HighlightHoverCard } from './HighlightHoverCard';
import { NewCommentPopover } from './NewCommentPopover';
import { ContextMenu } from '../context-menu/ContextMenu';
import { buildContextMenu, type MenuEntry } from '../context-menu/build-menu';
import { useQuoteMarks, ACTIVE_CLASSES, segmentsRect } from './use-quote-marks';
import { useDocComments } from '../../state/doc-comments-store';
import { isSummaryChipRef, type ComposeRef } from '../context-menu/compose-ref';

// Open delay so reading past a highlight doesn't fire it; close delay covers line-wrapped
// segments and the 8px trip onto the card.
const HOVER_OPEN_MS = 300;
const HOVER_CLOSE_MS = 250;
// A selection under this length isn't worth popping a menu over (item 1).
const MIN_SELECTION_CHARS = 2;

/** `range`: the selection the menu was opened for, kept so a selectionchange
 *  that did not actually change it can be told apart (see onSelChange). */
type SelectionMenu = { x: number; y: number; entries: MenuEntry[]; range: Range };

/** The selection's END, for anchoring — the last of its (possibly
 *  multi-line) client rects, not the bounding box of the whole selection. */
function lastRectOf(range: Range): DOMRect {
  const rects = range.getClientRects();
  return rects.length > 0 ? rects[rects.length - 1] : range.getBoundingClientRect();
}

/** The nearest element around `node` that a highlight redraw does not replace
 *  (skips the text node itself and any highlight <mark> it sits in). */
function anchorElementOf(node: Node): Element | undefined {
  const el = node instanceof Element ? node : node.parentElement;
  return el?.closest(':not(mark)') ?? undefined;
}

interface Props {
  containerRef: React.RefObject<HTMLElement | null>;
  path: string;
  onOpenComments: (commentId?: string) => void;
  /** Pop the right-click menu when a text selection is released. Off for
   *  spreadsheets, whose cells are commented by right-clicking the cell. */
  selectionMenu?: boolean;
  /** Narrow views have no marker rail: a finger tap opens the hover card instead. */
  popoverOnTouch?: boolean;
  /** Forwarded to `useDocComments`. */
  projectRoot?: string;
}

// Touch has no hover: a tap goes straight to the comment. Tracked per pointerdown because one
// device can have both (touchscreen laptop).
let lastPointerWasTouch = false;
if (typeof document !== 'undefined') {
  document.addEventListener('pointerdown', (e) => { lastPointerWasTouch = e.pointerType === 'touch'; }, true);
}
// A long-press selection gives no mouseup: the menu opens once the selection stops changing.
const TOUCH_SELECTION_SETTLE_MS = 500;

export function ReadingHighlights({ containerRef, path, onOpenComments, selectionMenu: selectionMenuOn = true, popoverOnTouch = false, projectRoot }: Props) {
  // No `addComment` here: build-menu.ts's "Add comment" writes to the store itself.
  const {
    comments, focusId, showResolved, setCommentText, addReply, resolveComment, reopenComment, removeComment, clearFocus,
    editComment, editReply, deleteComment, deleteReply,
  } = useDocComments(path, projectRoot);
  const visible = useMemo(() => comments.filter((c) => showResolved || !c.resolved), [comments, showResolved]);
  const marks = useQuoteMarks(containerRef, visible);

  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [cardRect, setCardRect] = useState<DOMRect | null>(null);
  const draftComment = visible.find((c) => c.id === focusId) ?? null;
  // The draft being composed stays marked while its popup is open.
  const activeId = draftComment?.id ?? hoveredId;
  const activeComment = !draftComment ? (visible.find((c) => c.id === activeId) ?? null) : null;

  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const clearOpenTimer = () => { if (openTimerRef.current) { window.clearTimeout(openTimerRef.current); openTimerRef.current = null; } };
  const clearCloseTimer = () => { if (closeTimerRef.current) { window.clearTimeout(closeTimerRef.current); closeTimerRef.current = null; } };
  // While a reply is being typed, pointer drift must not discard it: the card then closes only
  // on Esc or an outside click.
  const engagedRef = useRef(false);
  const [engaged, setEngaged] = useState(false);
  const [touchOpened, setTouchOpened] = useState(false);
  const onEngagedChange = useCallback((v: boolean) => { engagedRef.current = v; setEngaged(v); }, []);
  const scheduleClose = () => {
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      if (!engagedRef.current) setHoveredId(null);
    }, HOVER_CLOSE_MS);
  };

  // Same mark linking as CommentsMargin, so a highlight behaves alike in both modes.
  useEffect(() => {
    const offs: Array<() => void> = [];
    // A quote spanning several text nodes has several <mark>s; each opens the same card.
    for (const [id, segs] of marks) for (const mark of segs) {
      const enter = () => {
        if (lastPointerWasTouch) return; // no hover card on touch
        // Mid-reply, another highlight must not swap the card out.
        if (engagedRef.current) return;
        clearCloseTimer();
        clearOpenTimer();
        openTimerRef.current = window.setTimeout(() => {
          setHoveredId(id);
          setCardRect(segmentsRect(segs));
        }, HOVER_OPEN_MS);
      };
      const leave = () => {
        if (lastPointerWasTouch) return; // a tapped card closes explicitly, not on synthetic mouseleave
        clearOpenTimer();
        scheduleClose();
      };
      // A click opens Comments mode on this thread.
      const click = () => {
        clearOpenTimer();
        clearCloseTimer();
        // A narrow view has no marker rail, so a tap pins the hover card.
        if (popoverOnTouch && lastPointerWasTouch) {
          setHoveredId(id);
          setCardRect(segmentsRect(segs));
          setTouchOpened(true);
          return;
        }
        setHoveredId(null);
        onOpenComments(id);
      };
      mark.addEventListener('mouseenter', enter);
      mark.addEventListener('mouseleave', leave);
      mark.addEventListener('click', click);
      offs.push(() => {
        mark.removeEventListener('mouseenter', enter);
        mark.removeEventListener('mouseleave', leave);
        mark.removeEventListener('click', click);
      });
    }
    return () => {
      offs.forEach((off) => off());
      clearOpenTimer();
      clearCloseTimer();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- onOpenComments is the host's stable callback; marks is the real trigger
  }, [marks, popoverOnTouch]);

  // An engaged card (reply being typed) closes on Esc or a click outside it,
  // like every other popover — never on pointer drift.
  useEffect(() => {
    if (!hoveredId || (!engaged && !touchOpened)) return;
    // Separate touch-open state: ReplyField reports empty/unfocused on mount, which must not
    // remove outside-tap dismissal.
    const close = () => { setTouchOpened(false); onEngagedChange(false); setHoveredId(null); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    const onDown = (e: MouseEvent) => {
      if (!(e.target as Element | null)?.closest?.('[data-hover-card]')) close();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onDown);
    };
  }, [engaged, touchOpened, hoveredId, onEngagedChange]);

  useEffect(() => {
    for (const [id, segs] of marks) for (const mark of segs) {
      ACTIVE_CLASSES.forEach((cls) => mark.classList.toggle(cls, id === activeId));
    }
  }, [marks, activeId]);

  // A chip's click opens its thread here, only if this file is open. A summary chip carries no
  // `commentId` (the wire text has no ids): use the first open comment. Set `handled` only when
  // something opened, so jumpToRef can still open a closed file.
  useEffect(() => {
    const listener = (e: Event) => {
      const detail = (e as CustomEvent<{ ref?: ComposeRef; handled?: boolean }>).detail;
      const ref = detail?.ref;
      if (!detail || !ref || ref.path !== path) return;
      if (ref.commentId) {
        if (!marks.has(ref.commentId)) return;
        detail.handled = true;
        onOpenComments(ref.commentId);
        return;
      }
      if (isSummaryChipRef(ref)) {
        const firstOpen = comments.find((c) => !c.resolved);
        if (!firstOpen) return;
        detail.handled = true;
        onOpenComments(firstOpen.id);
      }
    };
    window.addEventListener('youcoded:jump-to-ref', listener);
    return () => window.removeEventListener('youcoded:jump-to-ref', listener);
  }, [marks, onOpenComments, comments, path]);

  // ── Selection → the SAME right-click menu (item 1) ──────────────────────
  const [selectionMenu, setSelectionMenu] = useState<SelectionMenu | null>(null);

  useEffect(() => {
    const root = containerRef.current;
    if (!root || !selectionMenuOn) return;
    const openForSelection = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !root.contains(sel.anchorNode)) return;
      if (sel.toString().trim().length < MIN_SELECTION_CHARS) return; // trivially small
      const entries = buildContextMenu(root);
      if (!entries) return;
      const range = sel.getRangeAt(0);
      const rect = lastRectOf(range);
      setSelectionMenu({ x: rect.right, y: rect.bottom + 4, entries, range: range.cloneRange() });
    };
    // Touch: wait for the long-press selection and handle drags to settle.
    let settleTimer: number | null = null;
    const onSelectionChange = () => {
      if (!lastPointerWasTouch) return;
      if (settleTimer) window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(() => {
        // A long-press can also fire `contextmenu`, which opens this same menu: don't stack.
        if (document.querySelector('[role="menu"]')) return;
        openForSelection();
      }, TOUCH_SELECTION_SETTLE_MS);
    };
    document.addEventListener('selectionchange', onSelectionChange);
    // Only a mouseup whose drag STARTED inside this viewer.
    let downInside = false;
    // Left button only: a right-click's mouseup would open this menu beside the real one.
    const onMouseDown = (e: MouseEvent) => { downInside = e.button === 0 && root.contains(e.target as Node); };
    const onMouseUp = (e: MouseEvent) => {
      if (e.button !== 0 || !downInside) return;
      downInside = false;
      // A tick later: the selection (a double-click's word-select) may not be final at mouseup.
      queueMicrotask(openForSelection);
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('mouseup', onMouseUp);
    return () => {
      if (settleTimer) window.clearTimeout(settleTimer);
      document.removeEventListener('selectionchange', onSelectionChange);
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('mouseup', onMouseUp);
    };
  }, [containerRef, selectionMenuOn]);

  // A right-click while the auto menu is up replaces it: only one menu at a time.
  useEffect(() => {
    if (!selectionMenu) return;
    const onContextMenu = () => setSelectionMenu(null);
    document.addEventListener('contextmenu', onContextMenu, true);
    return () => document.removeEventListener('contextmenu', onContextMenu, true);
  }, [selectionMenu]);

  useEffect(() => {
    if (!selectionMenu) return;
    // selectionchange fires after the fact, so the one for the very selection that opened the
    // menu can arrive late. Only a gone or different selection closes it.
    const opened = selectionMenu.range;
    const onSelChange = () => {
      const sel = window.getSelection();
      const now = sel && sel.rangeCount > 0 && !sel.isCollapsed ? sel.getRangeAt(0) : null;
      if (now && now.startContainer === opened.startContainer && now.startOffset === opened.startOffset
        && now.endContainer === opened.endContainer && now.endOffset === opened.endOffset) return;
      setSelectionMenu(null);
    };
    document.addEventListener('selectionchange', onSelChange);
    return () => document.removeEventListener('selectionchange', onSelChange);
  }, [selectionMenu]);

  // The new-comment box anchors to the draft's own highlight, read live, never to the text
  // selection: drawing the highlight (or a Word redraw) destroys the selection.
  const draftSegs = draftComment ? marks.get(draftComment.id) : undefined;
  const getDraftAnchor = useCallback(() => {
    const live = draftSegs?.filter((s) => s.isConnected);
    return live?.length ? segmentsRect(live) : null;
  }, [draftSegs]);

  return (
    <>
      {selectionMenu && (
        <ContextMenu
          x={selectionMenu.x}
          y={selectionMenu.y}
          entries={selectionMenu.entries}
          // Anchored to the selected words' element: without an anchor any scroll on the page
          // (the chat streaming beside the file) closes the menu. Not the text node or a
          // <mark>, which a highlight redraw replaces.
          anchor={anchorElementOf(selectionMenu.range.startContainer)}
          closeIfAnchorGone
          onClose={() => setSelectionMenu(null)}
        />
      )}
      {activeComment && cardRect && (
        <HighlightHoverCard
          comment={activeComment}
          anchorRect={cardRect}
          boundsEl={containerRef.current}
          onPointerEnter={clearCloseTimer}
          onPointerLeave={scheduleClose}
          onEngagedChange={onEngagedChange}
          onReply={(t) => addReply(activeComment.id, 'user', t)}
          // Resolving unmounts the card with no blur, so release the "typing" hold here.
          onResolve={() => { resolveComment(activeComment.id, 'user'); onEngagedChange(false); setHoveredId(null); }}
          onReopen={() => reopenComment(activeComment.id)}
          onEditText={(t) => editComment(activeComment.id, t)}
          // Deleting unmounts it too.
          onDeleteComment={() => { deleteComment(activeComment.id); onEngagedChange(false); setHoveredId(null); }}
          onEditReply={(replyId, t) => editReply(activeComment.id, replyId, t)}
          onDeleteReply={(replyId) => deleteReply(activeComment.id, replyId)}
        />
      )}
      {draftComment && (
        <NewCommentPopover
          comment={draftComment}
          getAnchor={getDraftAnchor}
          boundsEl={containerRef.current}
          onTextChange={(t) => setCommentText(draftComment.id, t)}
          onDone={clearFocus}
          onCancel={() => removeComment(draftComment.id)}
        />
      )}
    </>
  );
}
