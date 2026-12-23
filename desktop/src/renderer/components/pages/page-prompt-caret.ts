// A message a PAGE wrote starts with the caret at the top, so a long one shows from its start.
// Keyed by the text, since session:created can arrive before the create call returns an id.
const waiting: string[] = [];
const KEEP = 8;

export function markCaretAtStart(text: string): void {
  waiting.push(text);
  // Bounded: a cancelled window leaves its note.
  if (waiting.length > KEEP) waiting.shift();
}

/** One use. */
export function takeCaretAtStart(text: string): boolean {
  const i = waiting.indexOf(text);
  if (i < 0) return false;
  waiting.splice(i, 1);
  return true;
}
