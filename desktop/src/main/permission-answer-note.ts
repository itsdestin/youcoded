// permission-answer-note.ts — remembers WHICH of the person's other devices answered a permission request, for the few milliseconds between the answer
// arriving and the "this ask is closed" event leaving (Destin, watching deck W-12: "a line added inside of an active/complete permission card when expanded").
//
// WHY a tiny side table and not a new field on the answer: the request is answered through two different doors (the assistant's own broker and Claude Code's hook
// relay) and both announce the closing with the same `PermissionResolved` event that only knows the request id. Each door asks `takeAnswerNote(id)` as it
// announces, so the name rides the event it already sends and neither door's answer path changes.
// WHY it holds only a name and a yes/no: nothing about what was asked or what the tool was; the card already has that.
export interface AnswerNote { device: string; allowed: boolean }
const notes = new Map<string, AnswerNote>();
/** A note for an answer that never gets announced (the ask was gone) must not live forever: the oldest are let go past this many. */
const MAX_NOTES = 64;

/** Called by the permission channel when a paired device (not this window) answered. */
export function noteAnswerFromDevice(requestId: string, note: AnswerNote): void {
  notes.set(requestId, note);
  if (notes.size > MAX_NOTES) notes.delete(notes.keys().next().value as string);
}
/** The note for a request that is being announced as closed, or an empty object (so it can be spread into the event's payload). Consumed: said once. */
export function takeAnswerNote(requestId: string): { answeredFrom?: AnswerNote } {
  const n = notes.get(requestId);
  if (!n) return {};
  notes.delete(requestId);
  return { answeredFrom: n };
}
