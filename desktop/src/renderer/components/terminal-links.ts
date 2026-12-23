// Links printed in the terminal, clickable (TerminalView.tsx). Written here rather than adding xterm's
// web-links add-on. xterm's own handling of a marked link asked a warning question and then opened nothing
// (the app denies window.open with no address).
import type { IBufferCellPosition, IBufferRange, Terminal } from '@xterm/xterm';

/** Web and mail addresses only: a program's output must not open files or other apps. */
export function openTerminalLink(uri: string): void {
  if (/^(https?|mailto):/i.test(uri)) void window.claude.shell.openExternal(uri);
}

const ADDRESS = /(?:https?:\/\/|mailto:)[^\s"'<>`{}|\\^]+/gi;

/** Punctuation that ends the sentence around an address, not the address. */
function trimmed(url: string): string {
  let out = url.replace(/[.,;:!?]+$/, '');
  const unopened = (close: string, open: string) => out.endsWith(close) && out.split(close).length > out.split(open).length;
  while (unopened(')', '(') || unopened(']', '[')) out = out.slice(0, -1).replace(/[.,;:!?]+$/, '');
  return out;
}

type Buffer = Pick<Terminal['buffer']['active'], 'getLine'>;

/** The addresses on buffer line `y` (1-based, as xterm asks), following a line that wrapped. */
export function linksOnLine(buffer: Buffer, y: number): Array<{ text: string; range: IBufferRange }> {
  let first = y - 1;
  while (first > 0 && buffer.getLine(first)?.isWrapped) first--;
  // One entry per character of `text`: where it is drawn (a wide character takes two columns).
  const at: IBufferCellPosition[] = [];
  let text = '';
  for (let row = first; ; row++) {
    const line = buffer.getLine(row);
    if (!line || (row > first && !line.isWrapped)) break;
    for (let x = 0; x < line.length; x++) {
      const cell = line.getCell(x);
      if (!cell || cell.getWidth() === 0) continue;
      const chars = cell.getChars() || ' ';
      for (let i = 0; i < chars.length; i++) at.push({ x: x + 1, y: row + 1 });
      text += chars;
    }
  }
  return [...text.matchAll(ADDRESS)]
    .map((m) => ({ url: trimmed(m[0]), from: m.index }))
    .map((m) => ({ text: m.url, range: { start: at[m.from], end: at[m.from + m.url.length - 1] } }))
    .filter((l) => l.range.start.y <= y && l.range.end.y >= y);
}

/** Make both kinds of link open: ones a program marks (the `linkHandler` option) and plain addresses. */
export function attachTerminalLinks(terminal: Terminal): void {
  terminal.options.linkHandler = {
    activate: (_e, uri) => openTerminalLink(uri),
    // A marked link's words can name a different place: hovering shows where it really goes.
    hover: (_e, uri) => { if (terminal.element) terminal.element.title = uri; },
    leave: () => { terminal.element?.removeAttribute('title'); },
    allowNonHttpProtocols: true,
  };
  terminal.registerLinkProvider?.({
    provideLinks: (y, done) => done(linksOnLine(terminal.buffer.active, y).map((l) => ({ ...l, activate: (_e, uri) => openTerminalLink(uri) }))),
  });
}
