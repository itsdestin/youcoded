// The written words of recordings in message boxes. Kept beside the saved drafts, which bring the attachment
// back after a restart: without its words the assistant gets a sound it cannot hear.
const KEY = 'youcoded:recording-copies';
/** Only unsent ones matter; the oldest fall off. */
const MAX = 20;
/** This window's own, for when local storage is off or full. */
const here = new Map<string, string>();

function stored(): Map<string, string> {
  try { return new Map(JSON.parse(localStorage.getItem(KEY) ?? '[]')); }
  catch { return new Map(); } // benign: unreadable storage means only this window's copies are known
}

function store(all: Map<string, string>): void {
  try { localStorage.setItem(KEY, JSON.stringify([...all].slice(-MAX))); }
  catch { /* benign: storage off or full; this window still holds the words */ }
}

export const readWrittenCopy = (path: string): string | undefined => here.get(path) ?? stored().get(path);

export function keepWrittenCopy(path: string, words: string): void {
  here.set(path, words);
  store(stored().set(path, words));
}

export function forgetWrittenCopy(path: string): void {
  here.delete(path);
  const all = stored();
  if (all.delete(path)) store(all);
}
