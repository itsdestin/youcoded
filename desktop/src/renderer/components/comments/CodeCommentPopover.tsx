// The "Add comment" box for code files: the same NewCommentPopover as text files, anchored
// through CodeMirror's `coordsAtPos` because CM6 has no in-text <mark> to hang it from.
// Only covers composing a fresh draft; saved code comments show in CodeCommentsRail.
import { useCallback, useEffect, useState } from 'react';
import { NewCommentPopover } from './NewCommentPopover';
import { useDocComments } from '../../state/doc-comments-store';
import { visibleEditorFor } from '../artifact-views/cm/editor-registry';

interface Props {
  path: string;
  /** Forwarded to `useDocComments`. */
  projectRoot?: string;
}

// A document position, not a rect: the box reads its anchor live, so it follows the code on scroll.
interface Anchor {
  view: NonNullable<ReturnType<typeof visibleEditorFor>>;
  pos: number;
  bounds: HTMLElement | null;
}

export function CodeCommentPopover({ path, projectRoot }: Props) {
  const { comments, focusId, setCommentText, removeComment, clearFocus } = useDocComments(path, projectRoot);
  const draftComment = comments.find((c) => c.id === focusId) ?? null;
  const [anchor, setAnchor] = useState<Anchor | null>(null);

  // Captured once per fresh draft, never per keystroke. "Add comment" never clears the CM6
  // selection, so it is still what was right-clicked when this runs.
  useEffect(() => {
    if (!focusId) { setAnchor(null); return; }
    const view = visibleEditorFor(path);
    if (!view) { setAnchor(null); return; }
    const comment = comments.find((c) => c.id === focusId);
    const range = view.state.selection.main;
    // The selection's end; else the line the comment was made on, if the selection moved on.
    const line = comment?.startLine != null
      ? Math.max(1, Math.min(comment.startLine, view.state.doc.lines))
      : null;
    const pos = !range.empty ? range.to : line != null ? view.state.doc.line(line).to : null;
    if (pos == null) { setAnchor(null); return; }
    // Bound to the viewer's content area (CodeEditorView sets the attribute), never the window.
    const bounds = view.dom.closest<HTMLElement>('[data-artifact-viewer]');
    setAnchor({ view, pos, bounds });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- read once per fresh draft (focusId); comments/path are looked up, not triggers
  }, [focusId]);

  const getAnchor = useCallback(() => {
    // A closed editor has nothing to measure (the box stays where it was).
    if (!anchor || !anchor.view.dom.isConnected) return null;
    // null while CodeMirror has the line scrolled out of its drawn range — the
    // box then stays where it last was.
    const c = anchor.view.coordsAtPos(anchor.pos);
    return c ? new DOMRect(c.right, c.bottom, 0, 0) : null;
  }, [anchor]);

  if (!draftComment || !anchor) return null;
  return (
    <NewCommentPopover
      comment={draftComment}
      getAnchor={getAnchor}
      boundsEl={anchor.bounds}
      onTextChange={(t) => setCommentText(draftComment.id, t)}
      onDone={clearFocus}
      onCancel={() => removeComment(draftComment.id)}
    />
  );
}
