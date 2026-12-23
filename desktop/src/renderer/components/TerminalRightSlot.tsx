import React from 'react';
import { SessionDrawer } from './SessionDrawer';
import { useActiveProject } from '../hooks/useActiveProject';
import { useBrowserExpanded } from '../state/browser-store';
import ErrorBoundary from './ErrorBoundary';

interface Props {
  sessionId: string;
  cwd?: string;
  /** Active game pane, or null. */
  gamePane: React.ReactNode;
  /** Artifact drawer open for this session. */
  drawerOpen: boolean;
  /** Drawer expand-in-place (the game pane never expands). */
  expanded: boolean;
}

/**
 * Terminal view's right slot: ChatView is hidden there, so this floats a clone of its
 * .framed-shell drawer over the terminal. Only the drawer takes pointer events. ChatView gates
 * its copy on `visible`, so one instance mounts at a time.
 */
export default function TerminalRightSlot({ sessionId, cwd, gamePane, drawerOpen, expanded }: Props) {
  // The Browser panel's Expand.
  const sidePaneExpanded = useBrowserExpanded(sessionId);
  const gameOpen = !!gamePane;
  // Project only needed for the artifact drawer.
  const activeProject = useActiveProject(cwd, drawerOpen && !gameOpen);

  return (
    <div className="terminal-panel-shell">
      <div className={`framed-shell drawer-open${(expanded && !gameOpen) || (gameOpen && sidePaneExpanded) ? ' drawer-expanded' : ''}`}>
        {/* Spacer for the chat pane; click-through via CSS. */}
        <div className="chat-pane terminal-panel-spacer" />
        {gameOpen ? (
          <>
            <div className="frame-divider" />
            <div className="drawer-pane game-pane">{gamePane}</div>
          </>
        ) : (
          <>
            <div className="frame-divider" />
            <div className="drawer-pane">
              {/* Own boundary: see ChatView's drawer. */}
              <ErrorBoundary name="Files"><SessionDrawer
                // Keyed: this one instance follows the ACTIVE session, so without it open file and
                // scroll state leak between sessions.
                key={sessionId}
                sessionId={sessionId}
                cwd={cwd ?? ''}
                projectRoot={activeProject?.path ?? ''}
                projectId={activeProject?.id ?? ''}
                projectName={activeProject?.name ?? 'project'}
              /></ErrorBoundary>
            </div>
          </>
        )}
        <div className="frame-edge" />
      </div>
    </div>
  );
}
