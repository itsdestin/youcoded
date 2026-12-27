// The open comments of a file written out in full, for a chat another device runs.
// WHY in words: comments never travel between devices, so the chip that names them by id would point the running device's assistant at nothing.
import type { DocComment } from '../../state/doc-comments-store';

const QUOTE_CHARS = 300;
const fwd = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '');

/** `path` as the chat's own folder names it (the running device keeps the project at another place). `copy`: that folder on this device. */
export function pathInChatFolder(path: string, projectRoot: string | undefined, copy: string | undefined): string {
  const p = fwd(path);
  const full = p.startsWith('/') || /^[a-zA-Z]:\//.test(p) || !projectRoot ? p : `${fwd(projectRoot)}/${p}`;
  return copy && full.startsWith(`${fwd(copy)}/`) ? full.slice(fwd(copy).length + 1) : p;
}

function place(c: DocComment): string {
  if (c.cell) return `cell ${c.cell}${c.sheet ? ` on ${c.sheet}` : ''}`;
  if (c.startLine === undefined) return '';
  return c.endLine !== undefined && c.endLine !== c.startLine ? `lines ${c.startLine}-${c.endLine}` : `line ${c.startLine}`;
}

export function commentsAsText(path: string, open: readonly DocComment[]): string {
  const items = open.map((c, i) => {
    const quote = c.quote.replace(/\s+/g, ' ').trim();
    const at = [place(c), quote ? `at "${quote.length > QUOTE_CHARS ? `${quote.slice(0, QUOTE_CHARS)}…` : quote}"` : ''].filter(Boolean).join(', ');
    const replies = c.replies.map((r) => `\n   Reply: ${r.text}`).join('');
    return `${i + 1}. ${at ? `${at}: ` : ''}${c.text}${replies}`;
  });
  return `Please work through these comments on ${path}:\n${items.join('\n')}`;
}
