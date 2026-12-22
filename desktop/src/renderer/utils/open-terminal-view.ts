// A deep card asks for its session's terminal view by window event (App.tsx listens).
export const OPEN_TERMINAL_VIEW_EVENT = 'youcoded:open-terminal-view';

export function openTerminalView(sessionId: string): void {
  window.dispatchEvent(new CustomEvent(OPEN_TERMINAL_VIEW_EVENT, { detail: { sessionId } }));
}
