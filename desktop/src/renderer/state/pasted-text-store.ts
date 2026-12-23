// The words of a long paste, kept on this screen (also after a reload, like the draft that holds the card): they
// are what Send sends, and what opening the card or putting it back uses. The saved file is the fallback when
// this copy is gone; the computer only hands a screen its first few KB (fs:read-head).
import { READ_HEAD_MAX_BYTES } from '../../shared/read-head';
import { isPastedTextPath } from '../../shared/pasted-text';

const PREFIX = 'youcoded-paste:';
const INDEX = 'youcoded-paste-index';
/** localStorage is small and shared with drafts: keep the newest pastes up to this many characters. */
const MAX_KEPT_CHARS = 1_500_000;

const memory = new Map<string, string>();

function index(): Array<[string, number]> {
  try {
    const v = JSON.parse(localStorage.getItem(INDEX) ?? '[]');
    return Array.isArray(v) ? v : [];
  } catch { return []; }
}

export function rememberPastedText(path: string, text: string): void {
  memory.set(path, text);
  if (text.length > MAX_KEPT_CHARS) return;
  try {
    const kept = index().filter(([p]) => p !== path);
    let total = text.length + kept.reduce((n, [, len]) => n + len, 0);
    while (total > MAX_KEPT_CHARS && kept.length) {
      const [old, len] = kept.shift()!;
      localStorage.removeItem(PREFIX + old);
      total -= len;
    }
    localStorage.setItem(PREFIX + path, text);
    localStorage.setItem(INDEX, JSON.stringify([...kept, [path, text.length]]));
  } catch { /* benign: storage is full or blocked; the card still sends, and opening it reads the file */ }
}

/** This screen's copy, at once: Send cannot wait for a read. */
function heldText(path: string): string | null {
  const inMemory = memory.get(path);
  if (inMemory !== undefined) return inMemory;
  try { return localStorage.getItem(PREFIX + path); } catch { return null; } // benign: storage blocked; the file is used
}

/** A card is sent as its words, in the message, exactly as the paste would have gone. A file path instead would make
 *  the assistant open it: Claude Code asks permission first, and a model without tools cannot at all. Without this
 *  screen's copy the file is attached after all. */
export function inlinePastedText<T extends { path: string }>(text: string, files: T[]): { text: string; files: T[] } {
  const words: string[] = [];
  const rest = files.filter((f) => {
    const held = isPastedTextPath(f.path) ? heldText(f.path) : null;
    if (held === null) return true;
    words.push(held);
    return false;
  });
  return words.length ? { text: [text.trim() ? text : '', ...words].filter(Boolean).join('\n\n'), files: rest } : { text, files };
}

/** `partial` = only the start could be read. null = the file is gone. */
export async function readPastedText(path: string): Promise<{ text: string; partial: boolean } | null> {
  const held = heldText(path);
  if (held !== null) return { text: held, partial: false };
  const head = await window.claude.fs.readHead(path, READ_HEAD_MAX_BYTES);
  return head.ok ? { text: head.text, partial: head.truncated } : null;
}
