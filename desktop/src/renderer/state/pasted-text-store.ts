// The words of a long paste, kept on this screen so its card can be opened or turned back into box text (also
// after a reload, like the draft that holds the card). The file on disk is what gets sent; the computer only
// hands a screen the first few KB of it (fs:read-head), which is what is shown when this copy is gone.
import { READ_HEAD_MAX_BYTES } from '../../shared/read-head';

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

/** `partial` = only the start could be read. null = the file is gone. */
export async function readPastedText(path: string): Promise<{ text: string; partial: boolean } | null> {
  const held = memory.get(path) ?? localStorage.getItem(PREFIX + path);
  if (held !== null && held !== undefined) return { text: held, partial: false };
  const head = await window.claude.fs.readHead(path, READ_HEAD_MAX_BYTES);
  return head.ok ? { text: head.text, partial: head.truncated } : null;
}
