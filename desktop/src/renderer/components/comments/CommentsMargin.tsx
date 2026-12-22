// The Comments-mode list for text documents, and (`narrow`) a rail of markers that open a
// popover or bottom sheet (narrow-viewport.md: never just hide a control).
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CommentCard } from './CommentCard';
import { CheckIcon } from '../Icons';
import { Scrim, OverlayPanel, POPOVER_Z } from '../overlays/Overlay';
import { CloseButton } from '../ui/CloseButton';
import { EmptyState } from '../ui/states';
import { CommentsPaneFrame } from './CommentsPaneFrame';
import { revealSheet } from './sheet-reveal';
import { useNarrowViewport } from '../../hooks/use-narrow-viewport';
import { useDocComments, type DocComment } from '../../state/doc-comments-store';
// Highlights come from the hook ReadingHighlights also uses; the two are never mounted together.
import { useQuoteMarks, ACTIVE_CLASSES } from './use-quote-marks';

const GAP_PX = 10;
// Fixed height estimates: approximate non-overlapping marker stacking is enough, no second
// measuring pass. The one-time cost at real comment counts is measured in
// tests/CommentsMargin.test.tsx; re-measure before chunking or going past ~1,000 comments.
const OPEN_CARD_H = 150;
const REPLY_H = 46;
const RESOLVED_CARD_H = 46;
// Narrow mode's markers are 24px dots, so they stack by this, not by card height.
const MARKER_H = 28;

function estimateHeight(c: DocComment, narrow: boolean): number {
  if (narrow) return MARKER_H;
  return c.resolved ? RESOLVED_CARD_H : OPEN_CARD_H + c.replies.length * REPLY_H;
}

/** Each mark's offset from the top of the margin column. Both columns share one scroller, so
 *  rect deltas need no scroll listener. */
function useAnchorTops(
  marks: Map<string, HTMLElement[]>,
  marginRef: React.RefObject<HTMLElement | null>,
  containerRef: React.RefObject<HTMLElement | null>,
): Map<string, number> {
  const [tops, setTops] = useState<Map<string, number>>(new Map());
  useLayoutEffect(() => {
    const col = marginRef.current;
    if (!col) return;
    const measure = () => {
      const colTop = col.getBoundingClientRect().top;
      const next = new Map<string, number>();
      for (const [id, segs] of marks) {
        // Not clamped at 0: a cell scrolled above the grid's view is negative, and the rail's
        // overflow-hidden clips its marker instead of piling it at the top.
        next.set(id, segs[0].getBoundingClientRect().top - colTop);
      }
      setTops(next);
    };
    measure();
    // Observe the CONTENT column: width changes re-wrap the text and change its height (not
    // the margin's), and the layout settles over several frames.
    const target = containerRef.current ?? col;
    const ro = new ResizeObserver(measure);
    ro.observe(target);
    // A scroller inside the content (the grid) moves cells without resizing; scroll doesn't
    // bubble, so capture.
    target.addEventListener('scroll', measure, { capture: true, passive: true });
    return () => {
      ro.disconnect();
      target.removeEventListener('scroll', measure, { capture: true });
    };
  }, [marks, marginRef, containerRef]);
  return tops;
}

function stackedTops(order: DocComment[], rawTop: Map<string, number>, narrow: boolean): Map<string, number> {
  const sorted = order.slice().sort((a, b) => (rawTop.get(a.id) ?? 0) - (rawTop.get(b.id) ?? 0));
  const out = new Map<string, number>();
  let cursor = -Infinity; // negative tops allowed — see useAnchorTops
  for (const c of sorted) {
    const top = Math.max(rawTop.get(c.id) ?? Math.max(cursor, 0), cursor);
    out.set(c.id, top);
    cursor = top + estimateHeight(c, narrow) + GAP_PX;
  }
  return out;
}

interface Props {
  containerRef: React.RefObject<HTMLElement | null>;
  path: string;
  narrow: boolean;
  /** A request to focus this thread ("Open in comments"): scroll to it once. The caller has
   *  already made sure it isn't hidden behind "Show resolved". */
  openThreadId?: string;
  /** Forwarded to `useDocComments`. */
  projectRoot?: string;
}

/** The last thread request each file's margin acted on — outlives remounts. */
const HANDLED_THREADS = new Map<string, string>();
/** An explicit request (a click on a highlight or chip) is acted on even if it repeats. */
export function requestThreadAgain(path: string): void {
  HANDLED_THREADS.delete(path);
}

export function CommentsMargin({ containerRef, path, narrow, openThreadId, projectRoot }: Props) {
  // showResolved comes from the shared store: CommentsPaneFrame owns the toggle.
  const {
    comments, focusId, showResolved, setCommentText, commitDraft, addReply, resolveComment, reopenComment, removeComment,
    editComment, editReply, deleteComment, deleteReply,
  } = useDocComments(path, projectRoot);
  const visible = useMemo(
    () => comments.filter((c) => showResolved || !c.resolved).sort((a, b) => a.createdAt - b.createdAt),
    [comments, showResolved],
  );
  const marginRef = useRef<HTMLDivElement>(null);
  const marks = useQuoteMarks(containerRef, visible);
  const rawTops = useAnchorTops(marks, marginRef, containerRef);
  // A comment with no mark (detached, or a cell on a hidden sheet tab) has no position: stacked
  // separately at the rail's bottom, or they would all pile at top 0.
  const positionedComments = useMemo(() => visible.filter((c) => marks.has(c.id)), [visible, marks]);
  const noMarkComments = useMemo(() => visible.filter((c) => !marks.has(c.id)), [visible, marks]);
  const tops = useMemo(() => stackedTops(positionedComments, rawTops, narrow), [positionedComments, rawTops, narrow]);
  const [openId, setOpenId] = useState<string | null>(null);
  // The marker a desktop popover opens beside (null: centred).
  const [openAnchor, setOpenAnchor] = useState<DOMRect | null>(null);
  // Phones get the bottom sheet; a narrow pane on desktop gets a popover by the marker.
  const phone = useNarrowViewport();
  // The desktop popover is portaled and positioned once, so anything that moves, resizes or
  // hides the rail closes it.
  useEffect(() => {
    if (!openId || phone) return;
    const rail = marginRef.current;
    const close = () => setOpenId(null);
    let first = true;
    const ro = rail ? new ResizeObserver(() => { if (first) { first = false; return; } close(); }) : null;
    if (rail) ro!.observe(rail);
    // Dragging the pane wider/narrower resizes the document, not the rail.
    let firstContent = true;
    const content = containerRef.current;
    const contentRo = content ? new ResizeObserver(() => { if (firstContent) { firstContent = false; return; } close(); }) : null;
    if (content) contentRo!.observe(content);
    // Scrolling the popover's own long thread must not close it.
    const onScroll = (e: Event) => {
      if (!(e.target as Element | null)?.closest?.('[data-marker-popover]')) close();
    };
    window.addEventListener('resize', close);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      ro?.disconnect();
      contentRo?.disconnect();
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [openId, phone]);
  useEffect(() => { if (!narrow) setOpenId(null); }, [narrow]);
  // activeId = under the pointer; selectedId = last clicked, stays lit.
  const [activeId, setActiveId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const litId = activeId ?? selectedId;
  const cardRefs = useRef(new Map<string, HTMLDivElement>());

  const jump = (id: string) => marks.get(id)?.[0]?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  // A cell comment on a hidden sheet tab has no mark yet: ask the viewer for the tab and
  // finish the jump once the cell is marked.
  const pendingJumpRef = useRef<string | null>(null);
  const focusThread = (id: string) => {
    setSelectedId(id);
    const c = comments.find((x) => x.id === id);
    if (!marks.has(id) && c?.sheet) { pendingJumpRef.current = id; revealSheet(path, c.sheet); }
    jump(id);
    cardRefs.current.get(id)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  };

  useEffect(() => {
    const id = pendingJumpRef.current;
    if (id && marks.has(id)) { pendingJumpRef.current = null; jump(id); }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- jump reads marks via closure; marks is the trigger
  }, [marks]);

  // Once per request: `openThreadId` stays set, so a re-run or remount (the pane crossing the
  // breakpoint) would replay it. HANDLED_THREADS survives the remount.
  useEffect(() => {
    if (!openThreadId || HANDLED_THREADS.get(path) === openThreadId || !marks.has(openThreadId)) return;
    HANDLED_THREADS.set(path, openThreadId);
    focusThread(openThreadId);
    if (narrow) {
      // Anchor to the thread's own marker when it is on screen.
      const marker = marginRef.current?.querySelector<HTMLElement>(`[data-marker-id="${openThreadId}"]`);
      setOpenAnchor(marker ? marker.getBoundingClientRect() : null);
      setOpenId(openThreadId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- jump/marks/narrow read via closure; openThreadId (+ marks becoming ready) is the real trigger
  }, [openThreadId, marks]);

  // <mark>s live outside React's tree: one listener set per mark.
  useEffect(() => {
    const offs: Array<() => void> = [];
    // Every segment of a multi-node quote links to the same card.
    for (const [id, segs] of marks) for (const mark of segs) {
      const enter = () => setActiveId(id);
      const leave = () => setActiveId((cur) => (cur === id ? null : cur));
      const click = () => focusThread(id);
      mark.addEventListener('mouseenter', enter);
      mark.addEventListener('mouseleave', leave);
      mark.addEventListener('click', click);
      offs.push(() => {
        mark.removeEventListener('mouseenter', enter);
        mark.removeEventListener('mouseleave', leave);
        mark.removeEventListener('click', click);
      });
    }
    return () => offs.forEach((off) => off());
    // eslint-disable-next-line react-hooks/exhaustive-deps -- jump reads marks via closure; marks is the real dep
  }, [marks]);

  useEffect(() => {
    for (const [id, segs] of marks) for (const mark of segs) {
      ACTIVE_CLASSES.forEach((cls) => mark.classList.toggle(cls, id === litId));
    }
  }, [marks, litId]);

  // The wide list is top-down in DOCUMENT order; comments whose text isn't found go last.
  const ordered = useMemo(() => {
    const withMark = visible.filter((c) => marks.has(c.id));
    withMark.sort((a, b) => {
      const pos = marks.get(a.id)![0].compareDocumentPosition(marks.get(b.id)![0]);
      return pos & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : pos & Node.DOCUMENT_POSITION_PRECEDING ? 1 : 0;
    });
    return [...withMark, ...visible.filter((c) => !marks.has(c.id))];
  }, [visible, marks]);

  if (narrow) {
    const openComment = visible.find((c) => c.id === openId) ?? null;
    return (
      <>
        <div ref={marginRef} className="relative w-9 shrink-0 overflow-hidden border-l border-edge bg-panel" style={{ minHeight: '100%' }}>
          {positionedComments.map((c) => (
            <button
              key={c.id}
              type="button"
              data-marker-id={c.id}
              onClick={(e) => { setOpenAnchor(e.currentTarget.getBoundingClientRect()); setOpenId(c.id); }}
              aria-label={`${c.resolved ? 'Resolved comment' : 'Comment'}: ${c.cell ?? c.quote}`}
              className={`absolute left-1.5 coarse-hit w-6 h-6 rounded-full border flex items-center justify-center text-2xs
                ${c.resolved ? 'bg-inset border-edge-dim text-fg-muted' : 'bg-panel border-edge text-fg-2'}`}
              style={{ top: tops.get(c.id) ?? 0 }}
            >
              {c.resolved ? <CheckIcon className="w-3 h-3" /> : '💬'}
            </button>
          ))}
          {/* A detached one looks muted and dashed; a cell on a hidden sheet tab (status
              undefined) keeps its normal look. */}
          {noMarkComments.length > 0 && (
            <div className="absolute inset-x-0 bottom-1 flex flex-col-reverse items-center gap-1">
              {noMarkComments.map((c) => {
                const detached = c.status === 'detached';
                const detachedLabel = c.cell ? 'cell no longer exists' : 'text no longer found';
                return (
                  <button
                    key={c.id}
                    type="button"
                    data-marker-id={c.id}
                    onClick={(e) => { setOpenAnchor(e.currentTarget.getBoundingClientRect()); setOpenId(c.id); }}
                    aria-label={
                      detached
                        ? `${c.resolved ? 'Resolved comment' : 'Comment'}: ${detachedLabel}`
                        : `${c.resolved ? 'Resolved comment' : 'Comment'}: ${c.cell ?? c.quote}`
                    }
                    className={`coarse-hit w-6 h-6 rounded-full border flex items-center justify-center text-2xs
                      ${c.resolved ? 'bg-inset border-edge-dim text-fg-muted'
                        : detached ? 'border-dashed border-edge-dim bg-inset text-fg-muted'
                        : 'bg-panel border-edge text-fg-2'}`}
                  >
                    {c.resolved ? <CheckIcon className="w-3 h-3" /> : '💬'}
                  </button>
                );
              })}
            </div>
          )}
        </div>
        {/* Portaled to <body>: inside the drawer's stacking context the composer and status
            bar painted over the sheet. */}
        {openComment && phone && createPortal(
          <>
            <Scrim layer={2} onClick={() => setOpenId(null)} />
            {/* Scrolls on an inner box: .layer-surface's `overflow: hidden` beats a Tailwind
                overflow class on the panel, which clipped long threads. */}
            <OverlayPanel layer={2} className="fixed inset-x-3 bottom-3 max-h-3/4 p-2 rounded-lg flex flex-col">
              <div className="flex justify-end mb-1 shrink-0">
                <CloseButton onClick={() => setOpenId(null)} label="Close comment" />
              </div>
              <div className="scroll-mask min-h-0 overflow-auto">
              <CommentCard
                comment={openComment}
                autoFocus={openComment.id === focusId}
                onTextChange={(t) => setCommentText(openComment.id, t)}
                onCommit={() => commitDraft(openComment.id)}
                onReply={(t) => addReply(openComment.id, 'user', t)}
                onResolve={() => { resolveComment(openComment.id, 'user'); setOpenId(null); }}
                onReopen={() => reopenComment(openComment.id)}
                onDelete={() => { removeComment(openComment.id); setOpenId(null); }}
                onEditText={(t) => editComment(openComment.id, t)}
                onDeleteComment={() => { deleteComment(openComment.id); setOpenId(null); }}
                onEditReply={(replyId, t) => editReply(openComment.id, replyId, t)}
                onDeleteReply={(replyId) => deleteReply(openComment.id, replyId)}
              />
              </div>
            </OverlayPanel>
          </>,
          document.body,
        )}
        {/* Desktop: a popover left of the marker, no dimming; outside click or Esc closes. */}
        {openComment && !phone && createPortal(
          <MarkerPopover anchor={openAnchor} onClose={() => setOpenId(null)}>
              <CommentCard
                comment={openComment}
                autoFocus={openComment.id === focusId}
                onTextChange={(t) => setCommentText(openComment.id, t)}
                onCommit={() => commitDraft(openComment.id)}
                onReply={(t) => addReply(openComment.id, 'user', t)}
                onResolve={() => { resolveComment(openComment.id, 'user'); setOpenId(null); }}
                onReopen={() => reopenComment(openComment.id)}
                onDelete={() => { removeComment(openComment.id); setOpenId(null); }}
                onEditText={(t) => editComment(openComment.id, t)}
                onDeleteComment={() => { deleteComment(openComment.id); setOpenId(null); }}
                onEditReply={(replyId, t) => editReply(openComment.id, replyId, t)}
                onDeleteReply={(replyId) => deleteReply(openComment.id, replyId)}
              />
          </MarkerPopover>,
          document.body,
        )}
      </>
    );
  }

  const list = (
    // pb-28: room to scroll the last card up past the floating actions.
    <div data-comments-list className="flex flex-col gap-2 p-2 pb-28">
      {ordered.length === 0 && <EmptyState message="No comments on this file yet." variant="inline" />}
      {ordered.map((c) => (
        <div
          key={c.id}
          ref={(el) => { if (el) cardRefs.current.set(c.id, el); else cardRefs.current.delete(c.id); }}
          // Clicking a card's background focuses its highlight, not clicks on its controls.
          onClick={(e) => {
            if ((e.target as HTMLElement).closest('button, input, textarea')) return;
            focusThread(c.id);
          }}
          className={`rounded-lg cursor-pointer transition-shadow ${c.id === litId ? 'ring-2 ring-accent/60' : ''}`}
          onMouseEnter={() => setActiveId(c.id)}
          onMouseLeave={() => setActiveId((cur) => (cur === c.id ? null : cur))}
        >
          <CommentCard
            comment={c}
            autoFocus={c.id === focusId}
            onTextChange={(t) => setCommentText(c.id, t)}
            onCommit={() => commitDraft(c.id)}
            onReply={(t) => addReply(c.id, 'user', t)}
            onResolve={() => resolveComment(c.id, 'user')}
            onReopen={() => reopenComment(c.id)}
            onDelete={() => removeComment(c.id)}
            onEditText={(t) => editComment(c.id, t)}
            onDeleteComment={() => deleteComment(c.id)}
            onEditReply={(replyId, t) => editReply(c.id, replyId, t)}
            onDeleteReply={(replyId) => deleteReply(c.id, replyId)}
          />
        </div>
      ))}
    </div>
  );

  return <CommentsPaneFrame path={path} frameRef={marginRef} projectRoot={projectRoot}>{list}</CommentsPaneFrame>;
}

const POPOVER_W = 288;
/** The desktop marker popover: beside the marker, clamped to the window. */
function MarkerPopover({ anchor, onClose, children }: { anchor: DOMRect | null; onClose: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState(anchor ? anchor.top : 80);
  const left = anchor ? Math.max(8, anchor.left - POPOVER_W - 8) : Math.max(8, (window.innerWidth - POPOVER_W) / 2);
  // Measured after paint so a tall thread near the bottom is lifted back on screen.
  useLayoutEffect(() => {
    const h = ref.current?.offsetHeight ?? 0;
    const want = anchor ? anchor.top - 8 : 80;
    setTop(Math.max(8, Math.min(want, window.innerHeight - h - 8)));
  }, [anchor]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    const onDown = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) onClose(); };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    return () => { document.removeEventListener('keydown', onKey); document.removeEventListener('mousedown', onDown); };
  }, [onClose]);
  return (
    <div ref={ref} data-marker-popover className="fixed" style={{ left, top, width: POPOVER_W, zIndex: POPOVER_Z }}>
      {/* Scrolls on an inner box, as in the phone sheet above. */}
      <OverlayPanel layer={4} className="p-2 max-h-3/4 flex flex-col" style={{ zIndex: 'auto', borderRadius: 'var(--radius-lg)' }}>
        <div className="scroll-mask min-h-0 overflow-auto">{children}</div>
      </OverlayPanel>
    </div>
  );
}
