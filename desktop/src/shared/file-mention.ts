// "@" in the message box: when the file list opens, what it may suggest, and in what order.
// Shared because the computer ranks its own search and a phone ranks the list it already may read.
import { protectedReadPath } from './artifacts/editable-path-policy';

export const MENTION_LIMIT = 50;
const MAX_QUERY = 100;

export interface Mention {
  /** Index of the "@". */
  start: number;
  /** What was typed after it. */
  query: string;
}

/** The "@word" the caret sits at the end of. "@" counts only at the start of a word, so an email address never does. */
export function mentionAt(text: string, caret: number): Mention | null {
  const m = /(?:^|\s)@([^\s@]*)$/.exec(text.slice(0, caret));
  if (!m || m[1].length > MAX_QUERY) return null;
  return { start: caret - m[1].length - 1, query: m[1] };
}

/** Folders the search never looks in, ignore file or not. */
export const MENTION_SKIP_DIRS = ['node_modules', '__pycache__', 'venv', 'AppData', 'Application Data', '$Recycle.Bin', 'System Volume Information'];

const SECRET_NAME = /\.(pem|key|p12|pfx|kdbx)$|^id_(rsa|ed25519|ecdsa|dsa)(?!.*\.pub$)|^(native-secrets|chatgpt-account|github-token|marketplace-auth|search-providers|page-connections|youcoded-key-handout|logins)\.json$|^(youcoded-remote.*\.json|key[34]\.db|signons\.sqlite|_netrc)$/i;

/** Never suggested: hidden files and folders, dependency folders, and anything that holds a password or key. */
export function isSuggestable(relPath: string): boolean {
  const parts = relPath.replace(/\\/g, '/').split('/');
  if (parts.some((p) => p.startsWith('.') || MENTION_SKIP_DIRS.includes(p))) return false;
  return !SECRET_NAME.test(parts[parts.length - 1]) && !protectedReadPath(`/x/${parts.join('/')}`);
}

export function matchesMention(relPath: string, query: string): boolean {
  return relPath.toLowerCase().includes(query.toLowerCase());
}

/** Best first: the name itself, names starting with it, names containing it, then folder matches; shallow before deep. */
export function rankFiles(paths: readonly string[], query: string, limit = MENTION_LIMIT): string[] {
  const q = query.toLowerCase();
  const scored: Array<{ p: string; score: number; depth: number }> = [];
  for (const p of paths) {
    const lower = p.toLowerCase();
    if (!lower.includes(q)) continue;
    const name = lower.slice(lower.lastIndexOf('/') + 1);
    const score = !q ? 0 : name === q ? 0 : name.startsWith(q) ? 1 : name.includes(q) ? 2 : 3;
    scored.push({ p, score, depth: p.split('/').length });
  }
  scored.sort((a, b) => a.score - b.score || a.depth - b.depth || a.p.length - b.p.length || a.p.localeCompare(b.p));
  return scored.slice(0, limit).map((s) => s.p);
}

/** The box after a file was picked: the "@word" goes. In a sentence the file's name stays where it was typed,
 *  so "compare @a with last week" still reads; alone, the box is left empty. */
export function replaceMention(text: string, start: number, end: number, name: string): { text: string; caret: number } {
  const before = text.slice(0, start);
  const after = text.slice(end);
  if (!(before + after).trim()) return { text: '', caret: 0 };
  return { text: before + name + (/^\s/.test(after) ? after : ` ${after}`), caret: start + name.length + 1 };
}
