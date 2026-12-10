// swap-tab.ts — a watch tab of a chat is replaced by the local session of the SAME chat (the chat came back to this device).
//
// WHY (live review): the old tab was simply closed, which lost any text typed in its box and threw the selection to an arbitrary tab. The main process now names the local session as the "focus" of the close.
// Two plain rules live here so they can be tested without a window: which tab is selected afterwards, and when the typed text moves to the new tab.

/** On this computer: unchanged unless the destroyed tab was on screen; then the focus the main process named (the local session of the same chat), else the last remaining tab (the long-standing rule). */
export function chooseAfterDestroyedHere(i: { destroyedId: string; currentId: string | null; remainingIds: string[]; focusSessionId?: string | null }): string | null {
  if (i.currentId !== i.destroyedId) return i.currentId;
  if (i.focusSessionId && i.focusSessionId !== i.destroyedId && i.remainingIds.includes(i.focusSessionId)) return i.focusSessionId;
  return i.remainingIds.length > 0 ? i.remainingIds[i.remainingIds.length - 1] : null;
}

interface DraftBox { readDraftPayload(id?: string): { text: string; attachments: string[] }; transferDraft(from: string, to: string): void }
/** Move the typed text (and attached files) of the closing tab to the tab that replaces it. Nothing is moved when there is nothing typed, or when the new tab already has its own text (never overwritten). Returns whether it moved. */
export function carryDraft(box: DraftBox | null | undefined, from: string, to: string): boolean {
  if (!box || from === to) return false;
  const mine = box.readDraftPayload(from); if (mine.text.trim() === '' && mine.attachments.length === 0) return false;
  const theirs = box.readDraftPayload(to); if (theirs.text.trim() !== '' || theirs.attachments.length > 0) return false;
  box.transferDraft(from, to);
  return true;
}
