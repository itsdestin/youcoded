// A terminal buffer as the text the attention check and card reader look at. The renderer's terminal registry and
// main's headless copy (session-screens.ts) both pass their xterm buffer here, so they read identically. Pure.

/** The slice of an xterm buffer this reads (declared here so neither xterm package has to be imported). */
export interface ScreenBuffer {
  readonly length: number;
  getLine(y: number): { readonly isWrapped: boolean; translateToString(trimRight?: boolean): string } | undefined;
}

// The second form is the box's top edge carrying a chat's name; a long name leaves few dashes before it.
const TUI_RULE = /^(?:[─━▔]{10,}|[─━]{2,} \S.* [─━]+)\s*$/;

/**
 * The buffer as text, wrapped rows joined into one logical line.
 *
 * @param tailRows Read only the last N rows (from the nearest logical-line start). Hot callers need only the tail:
 *   reading all scrollback was the renderer's largest CPU cost while streaming.
 */
export function screenTextOf(buf: ScreenBuffer, tailRows?: number): string {
  let start = 0;
  if (tailRows !== undefined && buf.length > tailRows) {
    start = buf.length - tailRows;
    // Never start mid-wrapped-line.
    while (start > 0) {
      const line = buf.getLine(start);
      if (!line || !line.isWrapped) break;
      start--;
    }
  }
  const lines: string[] = [];
  let current = '';
  for (let i = start; i < buf.length; i++) {
    const line = buf.getLine(i);
    if (!line) continue;
    const text = line.translateToString(true);
    // Windows ConPTY marks rows beside a full-width TUI rule as wrapped; joining them turns the message box into
    // `────❯ draft`, and the keyboard gate sees a popup forever. Keep those boundaries.
    if (line.isWrapped && !TUI_RULE.test(current) && !TUI_RULE.test(text)) current += text;
    else {
      if (current) lines.push(current);
      current = text;
    }
  }
  if (current) lines.push(current);
  return lines.join('\n');
}

/** Rows past the visible screen so a wrapped line straddling the top edge still joins completely, with headroom for tall Ink menus. */
export const VISIBLE_TAIL_MARGIN_ROWS = 40;

/** The visible screen plus the wrap-join margin: the cheap read for hot callers. Ink menus render at the bottom, so scrollback is never needed. */
export function visibleScreenTextOf(buf: ScreenBuffer, rows: number): string {
  return screenTextOf(buf, rows + VISIBLE_TAIL_MARGIN_ROWS);
}
