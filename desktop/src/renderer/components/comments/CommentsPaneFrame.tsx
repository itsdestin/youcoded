// The Comments-mode side panel, shared by CommentsMargin (text) and CodeCommentsRail (code).
// ActiveArtifactView measures [data-comments-pane] and [data-comments-list] to place the
// floating buttons beside the cards.
import { createContext, useContext, type ReactNode, type Ref } from 'react';
import { Toggle } from '../ui/Toggle';
import { CloseButton } from '../ui/CloseButton';
import { useDocComments } from '../../state/doc-comments-store';
import { CommentsFloatingActions } from './CommentsFloatingActions';
import type { ComposeRef } from '../context-menu/compose-ref';

/** Set when the host has no floating button cluster (Projects' file overlay): Ask Your
 *  Assistant then floats inside this panel. `beforeAsk` runs first. */
export const CommentsActionsInPaneContext = createContext<{
  beforeAsk?: () => void;
  /** Replaces the send: Projects asks for project and model in the new-session dialog. */
  sendVia?: (lead: string, refs: ComposeRef[]) => void;
} | null>(null);

/** Leaves Comments mode (the panel's ×). */
export const CommentsCloseContext = createContext<(() => void) | null>(null);

interface Props {
  path: string;
  children: ReactNode;
  /** The outer column, for callers that measure it. */
  frameRef?: Ref<HTMLDivElement>;
  /** Forwarded to `useDocComments`. */
  projectRoot?: string;
}

export function CommentsPaneFrame({ path, children, frameRef, projectRoot }: Props) {
  const { showResolved, setShowResolved } = useDocComments(path, projectRoot);
  const actionsInPane = useContext(CommentsActionsInPaneContext);
  const closePane = useContext(CommentsCloseContext);
  return (
    // w-68 + p-2: a 256px panel inset 8px so its rounded corners read.
    <div ref={frameRef} className="w-68 shrink-0 p-2">
      <div data-comments-pane className="relative h-full rounded-xl border border-edge bg-panel flex flex-col overflow-hidden">
        <div className="flex items-center justify-between gap-2 pl-3 pr-1.5 py-1.5 border-b border-edge shrink-0">
          <span className="font-semibold text-sm">Comments</span>
          {closePane && <CloseButton size="icon-sm" label="Close comments" onClick={closePane} />}
        </div>
        {/* text-2xs: the 11px floor (G-5). */}
        <div className="flex items-center justify-between gap-2 px-3 py-2 shrink-0">
          <label className="text-2xs font-medium text-fg-muted">Show resolved</label>
          <Toggle checked={showResolved} onChange={setShowResolved} aria-label="Show resolved" />
        </div>
        {/* Its own scroller: cards aren't tied to document positions. */}
        <div className="scroll-mask flex-1 min-h-0 overflow-y-auto">{children}</div>
        {/* Floats with no bar behind it; the list's pb-28 lets the last card scroll clear. */}
        {actionsInPane && (
          <div className="absolute inset-x-2 bottom-2">
            <CommentsFloatingActions path={path} beforeSend={actionsInPane.beforeAsk} sendVia={actionsInPane.sendVia} projectRoot={projectRoot} />
          </div>
        )}
      </div>
    </div>
  );
}
