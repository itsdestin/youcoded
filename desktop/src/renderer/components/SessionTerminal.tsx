import React, { useEffect, useState } from 'react';
import TerminalView from './TerminalView';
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
  // hasNoPty, not `=== 'native'`. Unknown provider = legacy Claude: mount at once.
  if (hasNoPty(provider) && !everVisible) return null;
  return <TerminalView sessionId={sessionId} visible={visible} />;
}
