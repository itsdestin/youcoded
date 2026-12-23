// Clipboard keys for the terminal view. tests/terminal-key-handler.test.ts.
import { copyText } from './context-menu/clipboard';
import { announceFailed } from '../utils/announce';
import { isRemoteMode } from '../platform';
import { shortcutLetter } from '../utils/shortcut-letter';

// The slice of xterm's Terminal used here, so tests can fake it.
export interface ClipboardTerminal {
  hasSelection(): boolean;
  getSelection(): string;
  clearSelection(): void;
  paste(text: string): void;
  input(data: string): void;
}

/** Highlight gone once copied, so the next Ctrl+C stops the program instead of copying again. A failed copy
 *  keeps it. */
export function copyTerminalSelection(terminal: Pick<ClipboardTerminal, 'getSelection' | 'clearSelection'>): void {
  void copyText(terminal.getSelection()).then((ok) => { if (ok) terminal.clearSelection(); else announceFailed('copy'); });
}

/** The clipboard into the program: its text, or for a picture Claude Code's own paste-image key. */
export function pasteIntoTerminal(terminal: Pick<ClipboardTerminal, 'paste' | 'input'>): void {
  // benign: a refused clipboard leaves nothing to paste
  navigator.clipboard.readText().then(async (text) => {
    if (text) { terminal.paste(text); return; }
    // Only a picture: press Claude Code's own paste-image key, so it reads the clipboard itself. That is Alt+V on
    // Windows, Ctrl+V elsewhere. Not from a remote browser: it would read the computer's clipboard, not this one.
    if (isRemoteMode()) return;
    const items = await navigator.clipboard.read();
    if (items.some((i) => i.types.some((t) => t.startsWith('image/')))) terminal.input(navigator.platform?.startsWith('Win') ? '\x1bv' : '\x16');
  }).catch(() => {}); // benign: a refused clipboard leaves nothing to paste
}

/**
 * Ctrl+C copies a selection, else falls through so it can interrupt; Ctrl+Shift+C copies too, as in Linux
 * terminals. Ctrl+V pastes into the PTY. Other Shift+Ctrl variants are left alone.
 */
export function createTerminalKeyHandler(terminal: ClipboardTerminal): (e: KeyboardEvent) => boolean {
  return (e: KeyboardEvent): boolean => {
    if (e.type !== 'keydown') return true;
    const mod = e.ctrlKey || e.metaKey;
    if (!mod || e.altKey) return true;
    const key = shortcutLetter(e);
    if (key === 'c' && terminal.hasSelection()) {
      // preventDefault: Ctrl+Shift+C is also a browser's inspect shortcut.
      if (e.shiftKey) e.preventDefault();
      copyTerminalSelection(terminal);
      return false;
    }
    if (e.shiftKey) return true;
    if (key === 'v') {
      // A plain-http remote page has no clipboard reading: leave the key to the browser's own paste, which
      // reaches xterm. Blocking it first left Ctrl+V doing nothing.
      if (!navigator.clipboard?.readText) return false;
      // preventDefault is load-bearing: returning false doesn't stop the native
      // paste, so every Ctrl+V would paste twice. This path must stay (macOS has
      // no paste shortcut without an Edit menu).
      e.preventDefault();
      pasteIntoTerminal(terminal);
      return false;
    }
    return true;
  };
}
