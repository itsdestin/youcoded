import { MeshWatchStripGate } from './mesh/mesh-gate';
import { phoneTerminalLayout } from '../device';
import { useEffect, useState } from 'react';
import TerminalView from './TerminalView';
import { EmptyState } from './ui';
import { useWatchState, useWatchedNotice } from '../state/watch-state';
import type { SessionProvider } from '../../shared/types';
import { hasNoPty } from '../../shared/session-capabilities';

// One session's terminal pane. Sessions without a PTY (native, Antigravity) mount only once their
// terminal view is selected, to save WebGL contexts (~16 limit). Claude Code and shell sessions
// mount at once: usePromptDetector reads the buffer from the start and TerminalView's signalReady
// releases the buffered PTY output.
export function SessionTerminal({ sessionId, provider, visible }: {
  sessionId: string;
  provider: SessionProvider | undefined;
  visible: boolean;
}) {
  const [everVisible, setEverVisible] = useState(visible);
  useEffect(() => { if (visible) setEverVisible(true); }, [visible]);
  // A chat another device runs has no terminal on this device (its screen lives on that device), so no terminal is started here and typing into one would reach nothing. The view switch stays; opening it says so.
  const notice = useWatchedNotice(sessionId);
  const watchedOff = useWatchState(sessionId)?.state === 'host-offline';
  if (notice !== null) return visible ? (
    <div className="absolute inset-0 flex items-center justify-center" data-watched-terminal>
      <EmptyState message={notice} />
      {/* A computer hides the message box in terminal view, and the offline bar with it, so it is drawn here; a phone keeps both (InputBar). */}
      {watchedOff && !phoneTerminalLayout() && <div className="absolute inset-x-0 bottom-0 p-3"><MeshWatchStripGate sessionId={sessionId} /></div>}
    </div>
  ) : null;
  // hasNoPty, not `=== 'native'`. Unknown provider = legacy Claude: mount at once.
  if (hasNoPty(provider) && !everVisible) return null;
  return <TerminalView sessionId={sessionId} visible={visible} />;
}
