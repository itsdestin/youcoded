// A very long paste shows as a card in the message box. It is also saved as a text file, whose path is what the
// draft holds, so the card survives a reload like any attachment. Send puts the words themselves in the message
// (renderer/state/pasted-text-store.ts).

/** A paste longer than this becomes a "Pasted text" card instead of filling the box. */
export const LONG_PASTE_CHARS = 5000;

export const PASTED_TEXT_LABEL = 'Pasted text';
export const PASTED_TEXT_PREFIX = 'youcoded-paste';

// A phone's upload adds a time stamp in front; the computer adds one and a random tail behind.
const PASTED_NAME = /^(\d+-)?youcoded-paste(-\d+-[a-z0-9]+)?\.txt$/;

export function isPastedTextPath(filePath: string): boolean {
  return PASTED_NAME.test(filePath.replace(/\\/g, '/').split('/').pop() ?? '');
}
