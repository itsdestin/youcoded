// swap-tab.ts — a watch tab of a chat is replaced by the local session of the SAME chat (the chat came back to this device).
//
// WHY (live review): the old tab was simply closed, which lost any text typed in its box and threw the selection to an arbitrary tab. The main process now names the local session as the "focus" of the close.
// Which tab is selected afterwards lives here so it can be tested without a window. (The typed text needs no moving: a chat's tabs share one draft, state/chat-draft.ts.)

/** On this computer: unchanged unless the destroyed tab was on screen; then the focus the main process named (the local session of the same chat), else the last remaining tab (the long-standing rule). */
export function chooseAfterDestroyedHere(i: { destroyedId: string; currentId: string | null; remainingIds: string[]; focusSessionId?: string | null }): string | null {
  if (i.currentId !== i.destroyedId) return i.currentId;
  if (i.focusSessionId && i.focusSessionId !== i.destroyedId && i.remainingIds.includes(i.focusSessionId)) return i.focusSessionId;
  return i.remainingIds.length > 0 ? i.remainingIds[i.remainingIds.length - 1] : null;
}
