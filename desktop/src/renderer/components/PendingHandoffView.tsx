import React from 'react';
import type { PendingTab } from '../state/pending-handoff';
import SessionPreviewPane from './SessionPreviewPane';
import { HandoffFreshnessInline } from './HandoffFreshnessInline';
import { NoticeBand } from './NoticeBand';
import { SessionDrawer } from './SessionDrawer';
import { useActiveProject } from '../hooks/useActiveProject';
import { ScreenMark } from '../shoot-mode';
import ErrorBoundary from './ErrorBoundary';

/** WHY: the saved provider-local transcript is a read-only preview, not a
 * fabricated writer. Its pager never opens a native host or Claude process. */
export default function PendingHandoffView({ tab, visible, onRetry, onContinue, drawerOpen, expanded, gamePane, note }: {
  tab: PendingTab;
  visible: boolean;
  onRetry: () => void;
  onContinue: () => void;
  drawerOpen: boolean;
  expanded: boolean;
  gamePane: React.ReactNode;
  /** A sentence about the last move attempt ("Couldn't take over from your other computer…"), shown here and nowhere else.
   *  WHY sentence only (Destin, waiting-notice deck R-screen): this screen already has its own Try again and Continue buttons,
   *  so a floating notice with a button of its own would show two sets of buttons for one problem. */
  note?: string | null;
}) {
  const gameOpen = !!gamePane;
  const activeProject = useActiveProject(tab.cwd, drawerOpen && !gameOpen);
  return (
    <div className="absolute inset-0 flex flex-col" style={{ visibility: visible ? 'visible' : 'hidden' }}>
      {/* WHY: use ChatView's right-slot geometry, not a full-width imitation.
          The notice remains full width of the CHAT column with a drawer/game open. */}
      <div className={`framed-shell${drawerOpen || gameOpen ? ' drawer-open' : ''}${expanded && drawerOpen && !gameOpen ? ' drawer-expanded' : ''}`}>
        <div className="frame-edge" />
        <div className="chat-pane">
          {visible && <ScreenMark name="chat/handoff" />}
          <div className="flex-1 min-h-0 overflow-hidden" style={{ paddingTop: 'var(--top-chrome-bottom, 3rem)', paddingBottom: 'var(--bottom-chrome-height, 5rem)' }}>
            <SessionPreviewPane provider={tab.provider} id={tab.conversationId} title={tab.name} projectSlug={tab.projectSlug} backdrop={false} />
          </div>
          {note && (
            <div className="absolute inset-x-3 text-sm text-fg-2 layer-surface px-4 py-2" role="status" style={{ top: 'calc(var(--top-chrome-bottom, 3rem) + 0.5rem)' }}>{note}</div>
          )}
          {tab.phase === 'failed' ? (
            // WHY NoticeBand, not ErrorState (Destin, 2026-11-30: "i dont see why this would have unique styling"): ErrorState is
            // the see-through red box made for flat pages; floating over the chat, the chat showed through it. Every other notice
            // on this screen and in the chat's strip is this solid band. No Dismiss: the move has to be retried to go on.
            <NoticeBand
              className="handoff-freshness-toast absolute inset-x-3"
              tone="error"
              text="Couldn't finish moving this conversation here."
              actions={[{ label: 'Try again', primary: true, onClick: onRetry }]}
            />
          ) : <HandoffFreshnessInline phase={tab.phase} onRetry={onRetry} onContinue={onContinue} />}
        </div>
        {visible && (gameOpen ? (
          <><div className="frame-divider" /><div className="drawer-pane game-pane">{gamePane}</div></>
        ) : drawerOpen && (
          <><div className="frame-divider" /><div className="drawer-pane">
            {/* WHY its own boundary: see ChatView's drawer. */}
            <ErrorBoundary name="Files">
              <SessionDrawer sessionId={tab.tabId} cwd={tab.cwd} projectRoot={activeProject?.path ?? ''}
                projectId={activeProject?.id ?? ''} projectName={activeProject?.name ?? 'project'} />
            </ErrorBoundary>
          </div></>
        ))}
        <div className="frame-edge" />
      </div>
    </div>
  );
}
