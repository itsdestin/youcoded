// A card deep in the chat asking for its session's terminal view (the workflow card when Stop could not work, deck
// cc-workflows-messaging C-3). A window event, as Manage models and the Library use, so no prop drills through the
// timeline; App.tsx listens and sets the same view mode its own "open terminal" paths set.
export const OPEN_TERMINAL_VIEW_EVENT = 'youcoded:open-terminal-view';

export function openTerminalView(sessionId: string): void {
  window.dispatchEvent(new CustomEvent(OPEN_TERMINAL_VIEW_EVENT, { detail: { sessionId } }));
}
