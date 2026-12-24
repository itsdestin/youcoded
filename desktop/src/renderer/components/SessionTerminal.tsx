import { useEffect, useState } from 'react';
import TerminalView from './TerminalView';
import WatchedTerminal from './mesh/WatchedTerminal';
import { EmptyState } from './ui';
import { useWatchedNotice } from '../state/watch-state';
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
  // A chat another device runs: no terminal is started here. Its screen is drawn look-only from what that device sends; the assistant's own chats have no terminal and keep the one-line notice.
  const notice = useWatchedNotice(sessionId);
  if (notice !== null) {
    if (!hasNoPty(provider)) return <WatchedTerminal sessionId={sessionId} visible={visible} notice={notice} />;
    return visible ? <div className="absolute inset-0 flex items-center justify-center" data-watched-terminal><EmptyState message={notice} /></div> : null;
  }
  // hasNoPty, not `=== 'native'`. Unknown provider = legacy Claude: mount at once.
  if (hasNoPty(provider) && !everVisible) return null;
  return <TerminalView sessionId={sessionId} visible={visible} />;
}
