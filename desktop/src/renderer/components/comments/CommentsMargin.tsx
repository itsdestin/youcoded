// The Comments-mode list for text documents.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { CommentCard } from './CommentCard';
import { EmptyState, ErrorState } from '../ui/states';
import { CommentsPaneFrame } from './CommentsPaneFrame';
import { revealSheet } from './sheet-reveal';
import { useDocComments } from '../../state/doc-comments-store';
// Highlights come from the hook ReadingHighlights also uses; the two are never mounted together.
import { useQuoteMarks, ACTIVE_CLASSES } from './use-quote-marks';

interface Props {
  containerRef: React.RefObject<HTMLElement | null>;
  path: string;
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

export function CommentsMargin({ containerRef, path, openThreadId, projectRoot }: Props) {
  // showResolved comes from the shared store: CommentsPaneFrame owns the toggle.
  const {
    comments, focusId, showResolved, setCommentText, commitDraft, addReply, resolveComment, reopenComment, removeComment,
    editComment, editReply, deleteComment, deleteReply, loadError, reload,
  } = useDocComments(path, projectRoot);
  const visible = useMemo(
    () => comments.filter((c) => showResolved || !c.resolved).sort((a, b) => a.createdAt - b.createdAt),
    [comments, showResolved],
  );
  const marginRef = useRef<HTMLDivElement>(null);
  const marks = useQuoteMarks(containerRef, visible);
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
    // eslint-disable-next-line react-hooks/exhaustive-deps -- jump/marks read via closure; openThreadId (+ marks becoming ready) is the real trigger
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

  // The list is top-down in DOCUMENT order; comments whose text isn't found go last.
  const ordered = useMemo(() => {
    const withMark = visible.filter((c) => marks.has(c.id));
    withMark.sort((a, b) => {
      const pos = marks.get(a.id)![0].compareDocumentPosition(marks.get(b.id)![0]);
      return pos & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : pos & Node.DOCUMENT_POSITION_PRECEDING ? 1 : 0;
    });
    return [...withMark, ...visible.filter((c) => !marks.has(c.id))];
  }, [visible, marks]);

  const list = (
    // pb-28: room to scroll the last card up past the floating actions.
    <div data-comments-list className="flex flex-col gap-2 p-2 pb-28">
      {loadError && <ErrorState message={loadError} onRetry={reload} />}
      {ordered.length === 0 && !loadError && <EmptyState message="No comments on this file yet." variant="inline" />}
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
