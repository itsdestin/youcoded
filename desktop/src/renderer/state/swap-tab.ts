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

/**
 * After typed text was carried to a chat's new tab (the chat moved away from this window), which tab must be on screen. WHY not left to `chooseAfterDestroyedHere` (two-computer run 11): the old tab had already closed by the time
 * the new tab was named, so another tab was selected and the carried text sat unseen in the background. The box that held the text keeps it VISIBLE: the new tab is shown now, or as soon as it appears (`wait`).
 */
export function showCarriedDraftTab(i: { carried: boolean; focusId: string; existingIds: string[]; /** the old tab was the one on screen when the chat moved */ wasOnScreen: boolean }): { select: string | null; wait: boolean } {
  // WHY only then: a person looking at a DIFFERENT chat is never switched away; the text just waits in the new tab.
  if (!i.carried || !i.wasOnScreen) return { select: null, wait: false };
  return i.existingIds.includes(i.focusId) ? { select: i.focusId, wait: false } : { select: null, wait: true };
}
