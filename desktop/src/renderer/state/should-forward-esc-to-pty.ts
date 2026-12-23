// Whether App's ESC goes to the PTY: not if an overlay consumed it (defaultPrevented), not in
// terminal view (xterm already forwards it), and only with a session.
export function shouldForwardEscToPty(params: {
  defaultPrevented: boolean;
  viewMode: 'chat' | 'terminal';
  hasActiveSession: boolean;
}): boolean {
  return !params.defaultPrevented
    && params.viewMode === 'chat'
    && params.hasActiveSession;
}
