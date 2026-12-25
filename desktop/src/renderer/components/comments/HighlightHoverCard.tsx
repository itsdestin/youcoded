// Reading mode's hover preview of a highlighted comment (clicking the highlight opens Comments
// mode). It takes the pointer, so you can reply, resolve, edit and delete from it.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { CompleteToggle } from '../SessionCardDetails';
import { formatRelativeTime, formatFullDateTime } from '../../utils/format-time';
import { Tooltip } from '../ui/Tooltip';
import { OverlayPanel, POPOVER_Z } from '../overlays/Overlay';
import { ErrorState } from '../ui/states';
import { placeBubble } from '../ui/anchor-position';
import { Avatar, authorName } from './Avatar';
import { ReplyField } from './ReplyField';
import { CommentRowActions, InlineEditField, DeleteConfirmRow, deleteCommentLabel } from './CommentActions';
import type { DocComment } from '../../state/doc-comments-store';

const GAP = 8;

interface Props {
  comment: DocComment;
  /** Viewport rect of the highlight this card answers for. */
  anchorRect: DOMRect;
  /** The viewer's content area: the card stays inside it. */
  boundsEl: HTMLElement | null;
  /** Pointer arrived on the card — the host cancels its close timer. */
  onPointerEnter: () => void;
  /** Pointer left the card — the host schedules the close. */
  onPointerLeave: () => void;
  /** True while a reply is focused or non-empty, so the host keeps the card open. */
  onEngagedChange: (engaged: boolean) => void;
  onReply: (text: string) => void;
  onResolve: () => void;
  onReopen: () => void;
  // Optional: without them the card offers only resolve.
  onEditText?: (text: string) => void;
  onDeleteComment?: () => void;
  onEditReply?: (replyId: string, text: string) => void;
  onDeleteReply?: (replyId: string) => void;
}

export function HighlightHoverCard({
  comment, anchorRect, boundsEl, onPointerEnter, onPointerLeave, onEngagedChange, onReply, onResolve, onReopen,
  onEditText, onDeleteComment, onEditReply, onDeleteReply,
}: Props) {
  // Set only by clicks and keys, as in CommentCard: a store refresh can't unmount an open editor.
  const [isEditingComment, setIsEditingComment] = useState(false);
  const [confirmingDeleteComment, setConfirmingDeleteComment] = useState(false);
  const [editingReplyId, setEditingReplyId] = useState<string | null>(null);
  const [confirmingDeleteReplyId, setConfirmingDeleteReplyId] = useState<string | null>(null);
  // Focus covers "clicked in, not typed yet"; text covers "typed, then clicked elsewhere".
  const [focused, setFocused] = useState(false);
  const [hasText, setHasText] = useState(false);
  useEffect(() => { onEngagedChange(focused || hasText); }, [focused, hasText, onEngagedChange]);
  const panelRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: anchorRect.left, top: anchorRect.bottom + GAP });

  // Two passes: the panel is 0-sized on its first render.
  useLayoutEffect(() => {
    const trigger = { getBoundingClientRect: () => anchorRect } as unknown as HTMLElement;
    const { left, top } = placeBubble(
      trigger,
      panelRef.current,
      { placement: 'bottom', align: 'start', gapBelow: GAP, gapAbove: GAP },
      boundsEl,
    );
    setPos({ left, top });
  }, [comment.id, anchorRect, boundsEl]);

  // Portaled: inside the document's scroll mask this glass card couldn't frost what's behind it.
  return createPortal(
    // The outer div carries position; the panel inside is the app's shared popup surface.
    <div
      ref={panelRef}
      role="dialog"
      data-hover-card
      aria-label={`Comment from ${authorName(comment.author)}`}
      className="fixed w-64"
      style={{ zIndex: POPOVER_Z, left: pos.left, top: pos.top }}
      onMouseEnter={onPointerEnter}
      onMouseLeave={onPointerLeave}
    >
    <OverlayPanel layer={4} className="p-3 text-xs" style={{ zIndex: 'auto', borderRadius: 'var(--radius-lg)' }}>
      <Entry
        author={comment.author}
        createdAt={comment.createdAt}
        text={comment.text}
        clamp={!isEditingComment}
        editing={isEditingComment}
        onSaveEdit={(text) => { onEditText?.(text); setIsEditingComment(false); }}
        onCancelEdit={() => setIsEditingComment(false)}
        onRequestDelete={() => { setIsEditingComment(false); setConfirmingDeleteComment(true); }}
        below={confirmingDeleteComment && (
          <DeleteConfirmRow
            label={deleteCommentLabel(comment.replies.length)}
            onConfirm={() => { onDeleteComment?.(); setConfirmingDeleteComment(false); }}
            onCancel={() => setConfirmingDeleteComment(false)}
          />
        )}
        trailing={
          onEditText && onDeleteComment ? (
            <CommentRowActions
              editing={isEditingComment}
              onEdit={() => { setIsEditingComment(true); setConfirmingDeleteComment(false); }}
              onDelete={() => { setConfirmingDeleteComment(true); setIsEditingComment(false); }}
              onCancelEdit={() => setIsEditingComment(false)}
              editLabel="Edit comment"
              deleteLabel="Delete comment"
              trailing={
                <CompleteToggle
                  done={comment.resolved}
                  name="this comment"
                  onToggle={(next) => (next ? onResolve() : onReopen())}
                  titles={{ set: 'Resolved. Click to reopen.', unset: 'Resolve this comment?' }}
                  className="shrink-0"
                />
              }
            />
          ) : (
            // cursor-pointer: see ICON_BUTTON (CommentActions.tsx).
            <div className="flex items-center gap-0.5 shrink-0 cursor-pointer">
              <CompleteToggle
                done={comment.resolved}
                name="this comment"
                onToggle={(next) => (next ? onResolve() : onReopen())}
                titles={{ set: 'Resolved. Click to reopen.', unset: 'Resolve this comment?' }}
                className="shrink-0"
              />
            </div>
          )
        }
      />
      {/* A long thread scrolls so the reply box stays on screen. */}
      {comment.replies.length > 0 && (
        <div className="scroll-mask max-h-40 overflow-y-auto">
          {comment.replies.map((r) => (
            <div key={r.id} className="mt-2 pl-1">
              <Entry
                author={r.author}
                createdAt={r.createdAt}
                text={r.text}
                editing={editingReplyId === r.id}
                onSaveEdit={(text) => { onEditReply?.(r.id, text); setEditingReplyId(null); }}
                onCancelEdit={() => setEditingReplyId(null)}
                onRequestDelete={() => { setEditingReplyId(null); setConfirmingDeleteReplyId(r.id); }}
                below={confirmingDeleteReplyId === r.id && (
                  <DeleteConfirmRow
                    label="Delete this reply?"
                    onConfirm={() => { onDeleteReply?.(r.id); setConfirmingDeleteReplyId(null); }}
                    onCancel={() => setConfirmingDeleteReplyId(null)}
                  />
                )}
                trailing={onEditReply && onDeleteReply && confirmingDeleteReplyId !== r.id && (
                  <CommentRowActions
                    editing={editingReplyId === r.id}
                    onEdit={() => { setEditingReplyId(r.id); setConfirmingDeleteReplyId(null); }}
                    onDelete={() => { setConfirmingDeleteReplyId(r.id); setEditingReplyId(null); }}
                    onCancelEdit={() => setEditingReplyId(null)}
                    editLabel="Edit reply"
                    deleteLabel="Delete reply"
                  />
                )}
              />
            </div>
          ))}
        </div>
      )}
      {/* Errors show here, on the card that is on screen. */}
      {comment.error && (
        <ErrorState className="mt-2" message={comment.error.message} onRetry={comment.error.onRetry} />
      )}
      {/* Hidden while anything in the thread is being edited. */}
      {!confirmingDeleteComment && !isEditingComment && !editingReplyId && (
        <ReplyField onSend={onReply} onFocusChange={setFocused} onDraftChange={setHasText} />
      )}
    </OverlayPanel>
    </div>,
    document.body,
  );
}

/** One author · time · text row, shaped like CommentCard's header. */
function Entry({ author, createdAt, text, clamp, trailing, editing, onSaveEdit, onCancelEdit, onRequestDelete, below }: {
  author: DocComment['author']; createdAt: number; text: string; clamp?: boolean; trailing?: ReactNode;
  editing?: boolean; onSaveEdit?: (text: string) => void; onCancelEdit?: () => void; onRequestDelete?: () => void; below?: ReactNode;
}) {
  return (
    <div className="flex items-start gap-2 group">
      <Avatar author={author} />
      <div className="flex-1 min-w-0">
        {/* `trailing` sits on the name line, not in a third column, so text gets full width. */}
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="font-medium text-fg truncate">{authorName(author)}</span>
          {/* Exact date and time on hover, as in CommentCard. */}
          <Tooltip text={formatFullDateTime(createdAt)}>
            <span className="text-2xs text-fg-muted shrink-0">{formatRelativeTime(createdAt)}</span>
          </Tooltip>
          {trailing && <div className="ml-auto shrink-0">{trailing}</div>}
        </div>
        {editing && onSaveEdit && onCancelEdit ? (
          <InlineEditField text={text} onSave={onSaveEdit} onCancel={onCancelEdit} onRequestDelete={onRequestDelete ?? onCancelEdit} />
        ) : (
          <p className={`mt-0.5 text-fg-2 whitespace-pre-wrap${clamp ? ' line-clamp-4' : ''}`}>{text}</p>
        )}
        {below}
      </div>
    </div>
  );
}
