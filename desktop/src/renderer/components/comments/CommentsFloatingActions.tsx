// Comments mode's one primary action, "Ask Your Assistant": sends every open comment as a
// batch. SessionDrawer floats it over the panel; on Projects, CommentsPaneFrame does.
import { Button } from '../ui/Button';
import { MenuIcon } from '../context-menu/menu-icons';
import { basenameOf, useDocComments } from '../../state/doc-comments-store';
import { genRefId, type ComposeRef } from '../context-menu/compose-ref';
import { chatCopyFolder } from '../../utils/chat-shell';
import { commentsAsText, pathInChatFolder } from './comments-as-text';

/** Puts every open comment on `path` into the composer as pills and sends. */
function useSendOpenComments(path: string, beforeSend?: () => void, sendVia?: (lead: string, refs: ComposeRef[]) => void, projectRoot?: string, watchedSession?: string) {
  const { comments } = useDocComments(path, projectRoot);
  const open = comments.filter((c) => !c.resolved);
  const send = () => {
    if (open.length === 0) return;
    // a chat another device runs gets the comments' own words: that device has none of them (comments-as-text.ts)
    if (watchedSession) {
      const text = commentsAsText(pathInChatFolder(path, projectRoot, chatCopyFolder(watchedSession)), open);
      beforeSend?.();
      window.dispatchEvent(new CustomEvent('youcoded:compose-send-comments', { detail: { text } }));
      return;
    }
    // ONE chip for the whole set, not one per comment: it carries every comment id, so hover
    // lights them all and click jumps to the first. The assistant reads them with its tools.
    const fileName = basenameOf(path);
    const refs: ComposeRef[] = [{
      id: genRefId(),
      kind: 'doc',
      path,
      fileName,
      commentId: open[0].id,
      commentIds: open.map((c) => c.id),
      label: `${open.length} ${open.length === 1 ? 'comment' : 'comments'} · ${fileName}`,
    }];
    const lead = 'Please work through';
    // A window event: InputBar (the composer) shares no near ancestor. Its normal send path.
    if (sendVia) { sendVia(lead, refs); return; }
    const dispatch = () => window.dispatchEvent(new CustomEvent('youcoded:compose-send-comments', { detail: { lead, refs } }));
    if (!beforeSend) { dispatch(); return; }
    // No composer on this screen (Projects): go to the chat first, send once it has drawn —
    // a send into a hidden chat does nothing visible.
    beforeSend();
    requestAnimationFrame(() => requestAnimationFrame(dispatch));
  };
  return { openCount: open.length, send };
}

export function CommentsFloatingActions({ path, beforeSend, sendVia, projectRoot, watchedSession }: { path: string; beforeSend?: () => void; sendVia?: (lead: string, refs: ComposeRef[]) => void; projectRoot?: string; /** set for a chat another device runs */ watchedSession?: string }) {
  const { openCount, send } = useSendOpenComments(path, beforeSend, sendVia, projectRoot, watchedSession);
  const askTitle = openCount === 0
    ? 'No open comments to ask about'
    : `Ask your assistant to work through ${openCount === 1 ? 'the open comment' : `the ${openCount} open comments`}`;

  // Full width of the comment column, one primary; counts are never an accent badge (G-8).
  return (
    <div className="flex flex-col gap-2 w-full">
      <Button
        variant="primary"
        size="md"
        disabled={openCount === 0}
        title={askTitle}
        onClick={send}
        // solid-accent: opaque on wallpaper themes.
        className="solid-accent pointer-events-auto w-full"
      >
        <MenuIcon name="ask" />
        Ask Your Assistant
      </Button>
    </div>
  );
}
