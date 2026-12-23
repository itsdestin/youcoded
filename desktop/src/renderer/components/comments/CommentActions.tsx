// Edit/delete icons, inline editor and delete confirm, shared by CommentCard and
// HighlightHoverCard. Product decisions: anyone's comment or reply can be edited or deleted;
// deleting a thread's first comment deletes the thread; delete asks first, inline; no
// "edited" marker. Icons are hover-revealed, always visible on touch.
import React, { useEffect, useRef, useState } from 'react';
import { Button, FOCUS_RING } from '../ui/Button';
import { FIELD_SIZE, FIELD_TEXT } from '../ui/field';
import { Tooltip } from '../ui';
import { useEscInField } from '../../hooks/use-esc-close';

/** The app's inline-icon convention (menu-icons.tsx, detail-tool-icons.tsx). */
function IconSvg({ children, className = 'w-3.5 h-3.5' }: { children: React.ReactNode; className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      {children}
    </svg>
  );
}

// `className` lets EditingPill shrink the glyph.
function EditGlyph({ className }: { className?: string } = {}) {
  return (
    <IconSvg className={className}>
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </IconSvg>
  );
}

function DeleteGlyph() {
  return (
    <IconSvg>
      <path d="M3 6h18" />
      <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
      <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
    </IconSvg>
  );
}

/** `.touch-reveal`/`.coarse-hit`: hover-only controls have no touch path (narrow-viewport.md).
 *  A bare <button> because lint's `no-restyle` forbids overriding <Button>'s opacity.
 *  `cursor-pointer` is explicit, here and on the wrapping rows: a button's default cursor
 *  would flicker against the card's pointer in the gaps between icons. */
const ICON_BUTTON =
  'rounded-sm p-0.5 text-fg-faint hover:text-fg-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent coarse-hit cursor-pointer ' +
  'opacity-0 group-hover:opacity-100 focus-visible:opacity-100 touch-reveal transition-opacity';

// Not exported (knip): only CommentRowActions uses it.
function EditDeleteButtons({ onEdit, onDelete, editLabel, deleteLabel }: {
  onEdit: () => void;
  onDelete: () => void;
  editLabel: string;
  deleteLabel: string;
}) {
  return (
    // cursor-pointer on the row too: the gaps between buttons are this <div> (see ICON_BUTTON).
    <div className="flex items-center gap-0.5 shrink-0 cursor-pointer">
      <Tooltip text={editLabel}>
        <button type="button" onClick={(e) => { e.stopPropagation(); onEdit(); }} aria-label={editLabel} className={ICON_BUTTON}>
          <EditGlyph />
        </button>
      </Tooltip>
      <Tooltip text={deleteLabel}>
        <button type="button" onClick={(e) => { e.stopPropagation(); onDelete(); }} aria-label={deleteLabel} className={ICON_BUTTON}>
          <DeleteGlyph />
        </button>
      </Tooltip>
    </div>
  );
}

/** Plain muted text and pencil, no pill; still a button (cancels the edit). */
const EDITING_PILL =
  'inline-flex items-center gap-1 shrink-0 text-2xs text-fg-muted hover:text-fg-2 cursor-pointer coarse-hit transition-colors ' +
  FOCUS_RING;

/** Stands where the row's Edit/Delete controls were while editing; clicking it cancels. */
function EditingPill({ onCancel }: { onCancel: () => void }) {
  return (
    <Tooltip text="Cancel editing">
      <button
        type="button"
        onClick={(e) => { e.stopPropagation(); onCancel(); }}
        aria-label="Cancel editing"
        className={EDITING_PILL}
      >
        Editing
        <EditGlyph className="w-2.5 h-2.5" />
      </button>
    </Tooltip>
  );
}

/** While `editing`, the pill replaces Edit, Delete and `trailing` (the Resolve toggle). */
export function CommentRowActions({ editing, onEdit, onDelete, onCancelEdit, editLabel, deleteLabel, trailing }: {
  editing: boolean;
  onEdit: () => void;
  onDelete: () => void;
  onCancelEdit: () => void;
  editLabel: string;
  deleteLabel: string;
  trailing?: React.ReactNode;
}) {
  if (editing) return <EditingPill onCancel={onCancelEdit} />;
  return (
    <div className="flex items-center gap-0.5 shrink-0 cursor-pointer">
      <EditDeleteButtons onEdit={onEdit} onDelete={onDelete} editLabel={editLabel} deleteLabel={deleteLabel} />
      {trailing}
    </div>
  );
}

/** Comment boxes grow with the text up to a cap. CSS `field-sizing` avoids measuring the
 *  box on every keystroke (performance.md rule 6). */
const GROWING_FIELD_STYLE = { fieldSizing: 'content', minHeight: '3.2em', maxHeight: '14em', overflowY: 'auto' } as React.CSSProperties;

/** Inline editor for a comment or reply; nothing is saved until Save/Enter. Its edit-mode
 *  flag must never depend on typed text, or it unmounts mid-keystroke. An emptied box swaps
 *  Save for Delete, which opens the same confirm as the Delete icon. */
export function InlineEditField({ text, onSave, onCancel, onRequestDelete, className = 'mt-1' }: {
  text: string;
  onSave: (text: string) => void;
  onCancel: () => void;
  /** Empty-box Delete (button or Enter): the same confirm, never a second deletion path. */
  onRequestDelete: () => void;
  className?: string;
}) {
  const [value, setValue] = useState(text);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { ref.current?.focus(); ref.current?.select(); }, []);
  // Only while focus is in this box: left open beside the chat, Escape there is not ours.
  const [within, setWithin] = useState(false);
  useEscInField(within, onCancel);
  const isEmpty = value.trim().length === 0;
  const save = () => { if (!isEmpty) onSave(value.trim()); };
  const submit = () => { if (isEmpty) onRequestDelete(); else save(); };
  return (
    // One bordered box with both buttons inside. Not InputGroup: it allows only one action.
    <div
      className={`${className} w-full rounded-lg border border-edge-dim bg-inset focus-within:border-accent`}
      onFocus={() => setWithin(true)}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setWithin(false); }}
    >
      <textarea
        ref={ref}
        rows={2}
        style={GROWING_FIELD_STYLE}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); }
          else if (e.key === 'Escape') { e.preventDefault(); onCancel(); }
        }}
        placeholder="Edit…"
        // Bare: the wrapper owns the border. `scroll-mask` fades overflow past the height cap.
        className={`scroll-mask w-full resize-none bg-transparent border-0 outline-none leading-snug ${FIELD_TEXT} ${FIELD_SIZE.sm}`}
        data-edit-menu
      />
      <div className="flex items-center justify-end gap-1.5 px-1.5 pb-1.5 pt-1">
        <Button variant="ghost" size="sm" onClick={onCancel}>Cancel</Button>
        {isEmpty ? (
          <Button variant="danger" size="sm" onClick={onRequestDelete}>Delete</Button>
        ) : (
          <Button variant="primary" size="sm" onClick={save}>Save</Button>
        )}
      </div>
    </div>
  );
}

/** Inline delete confirm, placed where the content it removes was. */
export function DeleteConfirmRow({ label, onConfirm, onCancel, className = 'mt-2' }: {
  label: string;
  onConfirm: () => void;
  onCancel: () => void;
  className?: string;
}) {
  return (
    <div className={`rounded-md border border-destructive/40 bg-destructive/10 p-2 ${className}`.trim()}>
      <p className="text-2xs text-fg-2">{label}</p>
      <div className="mt-1.5 flex items-center justify-end gap-1.5">
        <Button variant="ghost" size="sm" onClick={onCancel}>Cancel</Button>
        <Button variant="danger" size="sm" onClick={onConfirm}>Delete</Button>
      </div>
    </div>
  );
}

/** The reply count tells the reader the whole thread is going. */
export function deleteCommentLabel(replyCount: number): string {
  if (replyCount === 0) return 'Delete this comment?';
  return `Delete this comment and its ${replyCount} repl${replyCount === 1 ? 'y' : 'ies'}?`;
}
