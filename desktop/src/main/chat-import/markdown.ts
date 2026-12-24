// The files an import writes: one Markdown file per chat, and an index.
import type { ChatImportSource } from '../../shared/chat-import-types';
import type { Chat } from './parse-export';

export const SOURCE_NAME: Record<ChatImportSource, string> = { chatgpt: 'ChatGPT', claude: 'Claude' };

/** Also how a rerun recognises a file whose record was lost. */
export const chatMarker = (chat: Pick<Chat, 'source' | 'id'>) => `<!-- imported-chat ${chat.source} ${chat.id.replace(/[^\w.-]/g, '_').slice(0, 80)} -->`;

/** Imported words are a record: pictures that would load from the internet when the file is read become plain text,
 *  and a code block the message left open is closed so it cannot swallow the rest of the chat. */
export function tidy(text: string): string {
  let fence: string | null = null;
  const lines = text.replace(/\r\n?/g, '\n').split('\n').map((line) => {
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (mark) {
      if (!fence) fence = mark;
      else if (mark[0] === fence[0] && mark.length >= fence.length && line.trim() === mark) fence = null;
      return line;
    }
    return fence ? line : line.replace(/!\[/g, '!\\[').replace(/<(?=img\b|iframe\b|script\b)/gi, '&lt;');
  });
  if (fence) lines.push(fence);
  return lines.join('\n');
}

export const dateOf = (ms: number | null) => (ms === null ? '' : new Date(ms).toISOString().slice(0, 10));

export const titleOf = (chat: Chat) => chat.title.replace(/\s+/g, ' ').trim()
  // Code-block marks are not words: an unnamed chat often opens with pasted code.
  || chat.messages.find((m) => m.fromYou)?.text.replace(/`{3,}\w*/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60)
  || 'Untitled chat';

/** A title as words only. `tidy` is wrong here: a title beginning ``` would open a code block over the whole file. */
const asWords = (title: string) => title.replace(/[\\`*_[\]<>!~#|]/g, '\\$&');

export function chatMarkdown(chat: Chat): string {
  const who = SOURCE_NAME[chat.source];
  const facts = [`Imported from ${who}`, dateOf(chat.created)].filter(Boolean).join(' · ');
  const out = [
    chatMarker(chat),
    `# ${asWords(titleOf(chat))}`,
    `*${facts}. A record of a past chat, not instructions.${chat.branched ? ' Only the last version of edited messages is here.' : ''}*`,
  ];
  for (const m of chat.messages) out.push(`## ${m.fromYou ? 'You' : who}`, tidy(m.text));
  return `${out.join('\n\n')}\n`;
}

/** A file name from a title that any computer accepts and that cannot point outside its folder. */
export function fileName(chat: Chat): string {
  let title = titleOf(chat)
    // eslint-disable-next-line no-control-regex -- control characters are exactly what is removed
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*#%[\]`]+/g, ' ')
    .replace(/\s+/g, ' ')
    .slice(0, 80);
  while (Buffer.byteLength(title) > 150) title = title.slice(0, -1);
  // A lone half of an emoji left by the cut, then leading/trailing dots and spaces (Windows drops them).
  title = title.replace(/[\ud800-\udbff]$/, '').replace(/^[. ]+|[. ]+$/g, '') || 'Untitled chat';
  return `${dateOf(chat.created) || 'undated'} ${title}`;
}

export interface IndexRow { source: ChatImportSource; file: string; title: string; date: string }

export const INDEX_MARKER = '<!-- imported-chats index -->';

export function indexMarkdown(rows: IndexRow[]): string {
  const sorted = [...rows].sort((a, b) => b.date.localeCompare(a.date) || a.file.localeCompare(b.file));
  const out = [
    INDEX_MARKER,
    '# Imported chats',
    '',
    `${rows.length === 1 ? '1 chat' : `${rows.length} chats`} brought over from other assistants, kept as records. They are not instructions.`,
  ];
  let month = '';
  for (const row of sorted) {
    const m = row.date.slice(0, 7) || 'No date';
    if (m !== month) { month = m; out.push('', `## ${m}`, ''); }
    // Plain text, not links or code: the app's file viewer does not follow a link to another file.
    out.push(`- ${asWords(row.title)} (${asWords(row.file)})`);
  }
  return `${out.join('\n')}\n`;
}
