// Comments mode for code files, in the same CommentsPaneFrame as text documents.
// CM6 virtualises its DOM, so there are no in-text <mark>s: a card links to its lines through
// ref-line-highlight.ts (hover washes them, click scrolls there and flashes).
import { useMemo, useState } from 'react';
import { CommentCard } from './CommentCard';
import { CommentsPaneFrame } from './CommentsPaneFrame';
import { EmptyState, ErrorState } from '../ui/states';
import { useDocComments, type DocComment } from '../../state/doc-comments-store';
import { dispatchRefHover, jumpToRef, type ComposeRef } from '../context-menu/compose-ref';
// A card's lines come from the live anchoring pass, not the comment's creation-time line numbers.
import { useCodeCommentAnchors, type ResolvedLines } from './use-code-comment-anchors';

interface Props {
  path: string;
  /** Forwarded to `useDocComments`. */
  projectRoot?: string;
}

/** A card's currently resolved lines as a ref, so highlights follow edits. `null` (no
 *  hover or jump) when the comment can't be anchored: never a stale highlight. */
function linesRef(c: DocComment, path: string, resolved: Map<string, ResolvedLines>): ComposeRef | null {
  const lines = resolved.get(c.id);
  if (!lines) return null;
  return { id: c.id, kind: 'doc', label: '', path, lineRange: [lines.startLine, lines.endLine] };
}

export function CodeCommentsRail({ path, projectRoot }: Props) {
  const {
    comments, focusId, showResolved, setCommentText, commitDraft, addReply, resolveComment, reopenComment, removeComment,
    editComment, editReply, deleteComment, deleteReply, loadError, reload,
  } = useDocComments(path, projectRoot);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // Must stay memoized: it feeds `useCodeCommentAnchors`'s effect deps, and a new array every
  // render loops forever ("Maximum update depth exceeded").
  const visible = useMemo(
    () => comments.filter((c) => showResolved || !c.resolved).sort((a, b) => (a.startLine ?? 0) - (b.startLine ?? 0) || a.createdAt - b.createdAt),
    [comments, showResolved],
  );
  const resolvedLines = useCodeCommentAnchors(path, visible);
  // What the user sees is ordered by CURRENT line (edits shift them); comments that can't be
  // anchored go last, in their existing order.
  const ordered = useMemo(() => {
    const anchored = visible.filter((c) => resolvedLines.has(c.id));
    anchored.sort((a, b) => resolvedLines.get(a.id)!.startLine - resolvedLines.get(b.id)!.startLine);
    const detached = visible.filter((c) => !resolvedLines.has(c.id));
    return [...anchored, ...detached];
  }, [visible, resolvedLines]);

  return (
    <CommentsPaneFrame path={path} projectRoot={projectRoot}>
      {/* pb-28: room to scroll the last card up past the floating Ask Your
          Assistant button. */}
      <div data-comments-list className="flex flex-col gap-2 p-2 pb-28">
        {loadError && <ErrorState message={loadError} onRetry={reload} />}
        {ordered.length === 0 && !loadError && (
          <EmptyState message="No comments on this file yet." variant="inline" />
        )}
        {ordered.map((c) => {
          const ref = linesRef(c, path, resolvedLines);
          return (
            <div
              key={c.id}
              // Clicking a card's background jumps the editor to its lines and
              // keeps the card lit; clicks on the card's own controls are left alone.
              onClick={(e) => {
                if (!ref || (e.target as HTMLElement).closest('button, input, textarea')) return;
                setSelectedId(c.id);
                jumpToRef(ref);
              }}
              onMouseEnter={ref ? () => dispatchRefHover(ref) : undefined}
              onMouseLeave={ref ? () => dispatchRefHover(null) : undefined}
              className={`rounded-lg transition-shadow ${ref ? 'cursor-pointer' : ''} ${c.id === selectedId ? 'ring-2 ring-accent/60' : ''}`}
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
          );
        })}
      </div>
    </CommentsPaneFrame>
  );
}
