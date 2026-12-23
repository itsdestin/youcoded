// One comment thread in a comments panel: note, replies, resolve/reopen, edit/delete.
import React, { useEffect, useRef, useState } from 'react';
import { ErrorState } from '../ui/states';
import { CompleteToggle } from '../SessionCardDetails';
import { formatRelativeTime, formatFullDateTime } from '../../utils/format-time';
import { Tooltip } from '../ui/Tooltip';
import type { DocComment } from '../../state/doc-comments-store';
import { Avatar, authorName, authorNameInline } from './Avatar';
import { ReplyField } from './ReplyField';
import { CommentRowActions, InlineEditField, DeleteConfirmRow, deleteCommentLabel } from './CommentActions';
import { CommentComposer } from './CommentComposer';

interface Props {
  comment: DocComment;
  autoFocus?: boolean;
  onTextChange: (text: string) => void;
  // Typing persists nothing; this card's Enter/blur on a draft is what saves it.
  onCommit?: () => void;
  onReply: (text: string) => void;
  onResolve: () => void;
  onReopen: () => void;
  onDelete: () => void;
  // These act on a saved comment or reply (delete confirms first). `onDelete` above only
  // drops a still-empty, never-saved draft, with no confirm.
  onEditText?: (text: string) => void;
  onDeleteComment?: () => void;
  onEditReply?: (replyId: string, text: string) => void;
  onDeleteReply?: (replyId: string) => void;
}

// A detached comment still shows, saying only what is known (the text or cell isn't there)
// and quoting it: never guess a cause.
function truncateQuote(quote: string, max = 60): string {
  const trimmed = quote.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max).trimEnd()}…`;
}

function DetachedNote({ comment }: { comment: DocComment }) {
  const isCell = Boolean(comment.cell);
  const message = isCell ? 'Cell no longer exists in this file.' : 'Text no longer found in this file.';
  const quoted = !isCell && comment.quote ? truncateQuote(comment.quote) : null;
  return (
    <p className="mt-1 text-2xs text-fg-muted" data-detached-note>
      {message}
      {quoted && <> “{quoted}”</>}
    </p>
  );
}

// 'unchecked' = the file is past the anchoring size bound, so nothing was looked up:
// distinct from 'detached' ("not found").
function UncheckedNote() {
  return (
    <p className="mt-1 text-2xs text-fg-muted" data-unchecked-note>
      This file is too large to show where this comment points.
    </p>
  );
}

function StatusNote({ comment }: { comment: DocComment }) {
  if (comment.status === 'unchecked') return <UncheckedNote />;
  if (comment.status === 'detached') return <DetachedNote comment={comment} />;
  return null;
}

export function CommentCard({
  comment, autoFocus, onTextChange, onCommit, onReply, onResolve, onReopen, onDelete,
  onEditText, onDeleteComment, onEditReply, onDeleteReply,
}: Props) {
  const textRef = useRef<HTMLTextAreaElement>(null);

  // Set only by clicks and keys on the edit controls, never derived from comment text, so a
  // store refresh mid-edit can't unmount an open editor.
  const [isEditingComment, setIsEditingComment] = useState(false);
  const [confirmingDeleteComment, setConfirmingDeleteComment] = useState(false);
  const [editingReplyId, setEditingReplyId] = useState<string | null>(null);
  const [confirmingDeleteReplyId, setConfirmingDeleteReplyId] = useState<string | null>(null);

  // A fresh comment opens with its box focused.
  useEffect(() => {
    if (autoFocus) textRef.current?.focus();
  }, [autoFocus]);

  // Local state captured at mount, NOT derived from the live `comment.text`: the first keystroke
  // would swap <textarea> for <p>, drop focus, and the chat input would grab the next keys.
  const [editingDraft, setEditingDraft] = useState(
    () => comment.text.trim() === '' && comment.replies.length === 0 && !comment.resolved,
  );
  // A reply or resolve landing mid-compose still shows the normal thread layout.
  const isDraft = editingDraft && comment.replies.length === 0 && !comment.resolved;

  // There is no Delete button on a draft: Escape or blur while empty is what drops it.
  // Only Enter/blur/Escape may end drafting, never a keystroke (see `editingDraft`).
  const postDraft = () => { if (comment.text.trim()) { setEditingDraft(false); onCommit?.(); } };
  const discardDraftIfEmpty = () => { if (!comment.text.trim()) onDelete(); };

  // The same CompleteToggle the Resume card uses. A draft has nothing to resolve.
  const resolveToggle = !isDraft && (
    <CompleteToggle
      done={comment.resolved}
      name="this comment"
      onToggle={(next) => (next ? onResolve() : onReopen())}
      titles={{ set: 'Resolved. Click to reopen.', unset: 'Resolve this comment?' }}
      className="shrink-0"
    />
  );
  // While editing, CommentRowActions replaces the whole cluster, `trailing` included.
  const topRightActions = !isDraft && (
    onEditText && onDeleteComment ? (
      <CommentRowActions
        editing={isEditingComment}
        onEdit={() => { setIsEditingComment(true); setConfirmingDeleteComment(false); }}
        onDelete={() => { setConfirmingDeleteComment(true); setIsEditingComment(false); }}
        onCancelEdit={() => setIsEditingComment(false)}
        editLabel="Edit comment"
        deleteLabel="Delete comment"
        trailing={resolveToggle}
      />
    ) : (
      // cursor-pointer: see ICON_BUTTON (CommentActions.tsx).
      <div className="flex items-center gap-0.5 shrink-0 cursor-pointer">{resolveToggle}</div>
    )
  );
  // No quoted text on a card (it sits beside its highlight), so a spreadsheet comment names
  // its cell, plus the tab in a multi-sheet workbook. Thread header only.
  const cellRef = comment.cell ? (comment.sheet ? `${comment.sheet} · ${comment.cell}` : comment.cell) : undefined;
  // `cell` gets its own line or it squeezes the author's name. `actions` sits on the name line,
  // not in a third column, so the text and edit box get the card's full width.
  const header = (c: { author: DocComment['author']; createdAt: number }, cell?: string, actions?: React.ReactNode) => (
    <>
      <div className="flex items-center gap-1.5 min-w-0">
        {/* In a narrow panel the time drops under the name rather than cutting it to "Assista…". */}
        <div className="flex-1 min-w-0 flex flex-wrap items-baseline gap-x-1.5">
          <span className="font-medium text-fg truncate max-w-full">{authorName(c.author)}</span>
          {/* Tooltip gives the exact time and adds no wrapper element; a missing time shows none. */}
          <Tooltip text={formatFullDateTime(c.createdAt)}>
            <span className="text-2xs text-fg-muted shrink-0">{formatRelativeTime(c.createdAt)}</span>
          </Tooltip>
        </div>
        {actions && <div className="shrink-0">{actions}</div>}
      </div>
      {cell && <div className="text-2xs text-fg-muted truncate">{cell}</div>}
    </>
  );

  // Shared by the open and resolved branches; `muted` is for resolved threads.
  const replyRow = (r: DocComment['replies'][number], muted: boolean) => {
    const isEditingThis = editingReplyId === r.id;
    const isConfirmingThis = confirmingDeleteReplyId === r.id;
    return (
      <div key={r.id} className="flex items-start gap-2 mt-2 pl-1 group">
        <Avatar author={r.author} />
        <div className="flex-1 min-w-0">
          {header(r, undefined, onEditReply && onDeleteReply && !isConfirmingThis && (
            <CommentRowActions
              editing={isEditingThis}
              onEdit={() => { setEditingReplyId(r.id); setConfirmingDeleteReplyId(null); }}
              onDelete={() => { setConfirmingDeleteReplyId(r.id); setEditingReplyId(null); }}
              onCancelEdit={() => setEditingReplyId(null)}
              editLabel="Edit reply"
              deleteLabel="Delete reply"
            />
          ))}
          {isEditingThis ? (
            <InlineEditField
              text={r.text}
              onSave={(text) => { onEditReply?.(r.id, text); setEditingReplyId(null); }}
              onCancel={() => setEditingReplyId(null)}
              onRequestDelete={() => { setEditingReplyId(null); setConfirmingDeleteReplyId(r.id); }}
            />
          ) : (
            <p className={`mt-0.5 whitespace-pre-wrap ${muted ? 'text-fg-muted' : 'text-fg-2'}`}>{r.text}</p>
          )}
          {isConfirmingThis && (
            <DeleteConfirmRow
              label="Delete this reply?"
              onConfirm={() => { onDeleteReply?.(r.id); setConfirmingDeleteReplyId(null); }}
              onCancel={() => setConfirmingDeleteReplyId(null)}
            />
          )}
        </div>
      </div>
    );
  };

  if (comment.resolved) {
    // A resolved thread stays fully readable, muted: full text and every reply, no reply box.
    return (
      // A card in a side pane is `inset` + `edge-dim`, no shadow; muted text, not faded opacity,
      // keeps contrast.
      <div className="rounded-lg border border-edge-dim bg-inset p-3 text-xs">
        <div className="flex items-start gap-2 group">
          <Avatar author={comment.author} />
          <div className="flex-1 min-w-0">
            {header(comment, cellRef, topRightActions)}
            {isEditingComment ? (
              <InlineEditField
                text={comment.text}
                onSave={(text) => { onEditText?.(text); setIsEditingComment(false); }}
                onCancel={() => setIsEditingComment(false)}
                onRequestDelete={() => { setIsEditingComment(false); setConfirmingDeleteComment(true); }}
              />
            ) : (
              <p className="mt-0.5 text-fg-muted whitespace-pre-wrap">{comment.text}</p>
            )}
            <StatusNote comment={comment} />
          </div>
        </div>
        <p className="mt-1.5 text-fg-muted">Resolved by {authorNameInline(comment.resolvedBy ?? 'user')}</p>

        {confirmingDeleteComment && (
          <DeleteConfirmRow
            label={deleteCommentLabel(comment.replies.length)}
            onConfirm={() => { onDeleteComment?.(); setConfirmingDeleteComment(false); }}
            onCancel={() => setConfirmingDeleteComment(false)}
          />
        )}

        {comment.replies.map((r) => replyRow(r, true))}

        {/* A failed reopen rolls back to resolved, so its error shows on this branch. */}
        {comment.error && (
          <ErrorState className="mt-1.5" message={comment.error.message} onRetry={comment.error.onRetry} />
        )}
      </div>
    );
  }



  return (
    <div className="rounded-lg border border-edge-dim bg-inset p-3 text-xs w-full">
      <div className="flex items-start gap-2 group">
        <Avatar author={comment.author} />
        <div className="flex-1 min-w-0">
          {header(comment, cellRef, topRightActions)}
          {isEditingComment ? (
            <InlineEditField
              text={comment.text}
              onSave={(text) => { onEditText?.(text); setIsEditingComment(false); }}
              onCancel={() => setIsEditingComment(false)}
              onRequestDelete={() => { setIsEditingComment(false); setConfirmingDeleteComment(true); }}
            />
          ) : isDraft ? (
            // Enter posts; Escape discards only while empty; blur posts or discards, so an
            // empty card can't stay open.
            <CommentComposer
              className="mt-1"
              textRef={textRef}
              value={comment.text}
              onChange={onTextChange}
              onSubmit={postDraft}
              onEscape={discardDraftIfEmpty}
              // Blur is this draft's only other save path (typing never persists).
              onBlur={() => { postDraft(); discardDraftIfEmpty(); }}
              placeholder="Add a comment…"
              ariaLabel="New comment"
              sendLabel="Post comment"
            />
          ) : (
            <p className="mt-0.5 text-fg-2 whitespace-pre-wrap">{comment.text}</p>
          )}
          {!isDraft && <StatusNote comment={comment} />}
        </div>
      </div>

      {/* The reply box hides while the delete confirm is up. */}
      {confirmingDeleteComment && (
        <DeleteConfirmRow
          label={deleteCommentLabel(comment.replies.length)}
          onConfirm={() => { onDeleteComment?.(); setConfirmingDeleteComment(false); }}
          onCancel={() => setConfirmingDeleteComment(false)}
        />
      )}

      {comment.replies.map((r) => replyRow(r, false))}

      {/* The error lives on the comment, so each card shows its own. */}
      {comment.error && (
        <ErrorState className="mt-2" message={comment.error.message} onRetry={comment.error.onRetry} />
      )}

      {/* Hidden while anything in the thread is being edited, so Enter can't land in the wrong box. */}
      {!isDraft && !confirmingDeleteComment && !isEditingComment && !editingReplyId && <ReplyField onSend={onReply} />}
    </div>
  );
}
