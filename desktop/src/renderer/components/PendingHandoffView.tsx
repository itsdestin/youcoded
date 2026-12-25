import React from 'react';
import type { PendingTab } from '../state/pending-handoff';
import SessionPreviewPane from './SessionPreviewPane';
import { HandoffFreshnessInline } from './HandoffFreshnessInline';
import { NoticeBand } from './NoticeBand';
import { SessionDrawer } from './SessionDrawer';
import { useActiveProject } from '../hooks/useActiveProject';
import { ScreenMark } from '../shoot-mode';
import ErrorBoundary from './ErrorBoundary';
import { useMeasuredHeight } from '../hooks/use-measured-height';

/** The saved transcript is a read-only preview; paging it never starts a native host or Claude. */
export default function PendingHandoffView({ tab, visible, onRetry, onContinue, drawerOpen, expanded, gamePane, note }: {
  tab: PendingTab;
  visible: boolean;
  onRetry: () => void;
  onContinue: () => void;
  drawerOpen: boolean;
  expanded: boolean;
  gamePane: React.ReactNode;
  /** Last move attempt's sentence; no button (this screen has its own). */
  note?: string | null;
}) {
  const gameOpen = !!gamePane;
  const [bandRef, bandHeight] = useMeasuredHeight();
  const activeProject = useActiveProject(tab.cwd, drawerOpen && !gameOpen);
  return (
    <div className="absolute inset-0 flex flex-col" style={{ visibility: visible ? 'visible' : 'hidden' }}>
      {/* ChatView's right-slot geometry. */}
      <div className={`framed-shell${drawerOpen || gameOpen ? ' drawer-open' : ''}${expanded && drawerOpen && !gameOpen ? ' drawer-expanded' : ''}`}>
        <div className="frame-edge" />
        <div className="chat-pane">
          {visible && <ScreenMark name="chat/handoff" />}
          <div className="flex-1 min-h-0 overflow-hidden" style={{ paddingTop: 'var(--top-chrome-bottom, 3rem)', paddingBottom: 'var(--bottom-chrome-height, 5rem)' }}>
            <SessionPreviewPane provider={tab.provider} id={tab.conversationId} title={tab.name} projectSlug={tab.projectSlug} backdrop={false} bottomInset={bandHeight} />
          </div>
          {note && (
            <div className="absolute inset-x-3 text-sm text-fg-2 layer-surface px-4 py-2" role="status" style={{ top: 'calc(var(--top-chrome-bottom, 3rem) + 0.5rem)' }}>{note}</div>
          )}
          {tab.phase === 'failed' ? (
            // NoticeBand, not ErrorState: the see-through box shows the chat through it.
            <div ref={bandRef} className="handoff-freshness-toast absolute inset-x-3">
              <NoticeBand
                tone="error"
                text="Couldn't finish moving this conversation here."
                actions={[{ label: 'Try again', primary: true, onClick: onRetry }]}
              />
            </div>
          ) : <HandoffFreshnessInline ref={bandRef} phase={tab.phase} onRetry={onRetry} onContinue={onContinue} />}
        </div>
        {visible && (gameOpen ? (
          <><div className="frame-divider" /><div className="drawer-pane game-pane">{gamePane}</div></>
        ) : drawerOpen && (
          <><div className="frame-divider" /><div className="drawer-pane">
            {/* Own boundary: see ChatView's drawer. */}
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
