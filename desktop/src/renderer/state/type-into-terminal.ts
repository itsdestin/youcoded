// One way for the app's own keys to reach a chat's terminal. A chat another device runs has no terminal here: the key is sent by name to the device running it, which decides whether it may be pressed now.
import { isWatchedChat } from './watch-state';
import { showRoutineToast } from './floating-notices';
import { terminalKeyOf } from '../../shared/terminal-keys';

const KEY_NOT_SENT = 'That key was not sent.';

export function typeIntoTerminal(sessionId: string, data: string): void {
  if (!isWatchedChat(sessionId)) { window.claude.session.sendInput(sessionId, data); return; }
  const key = terminalKeyOf(data);
  const say = (message?: string) => showRoutineToast(message || KEY_NOT_SENT);
  if (!key) { if (data === '\x16') say(); return; }
  void window.claude.mesh?.watchCall?.(sessionId, 'session:terminal-key', { key }).then((r) => {
    const out = r.ok ? (r.result as { status?: string; message?: string } | null) : null;
    if (out?.status !== 'done') say(out?.message);
  }, () => say());
}

/** What a key press on the keyboard types in a terminal, or null when it is the app's or the browser's to handle. */
export function terminalDataOfKey(e: { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }, hasSelection: boolean): string | null {
  if (e.metaKey || e.altKey) return null;
  if (e.ctrlKey) {
    if (e.shiftKey || !/^[a-z]$/i.test(e.key)) return null;
    const letter = e.key.toLowerCase();
    if (letter === 'c' && hasSelection) return null; // copy
    if (letter === 'v') return null; // paste stays the browser's; the key itself is never sent
    return String.fromCharCode(letter.charCodeAt(0) - 96);
  }
  if (e.key === 'Tab') return e.shiftKey ? '\x1b[Z' : '\t';
  const named: Record<string, string> = { Escape: '\x1b', Enter: '\r', ArrowUp: '\x1b[A', ArrowDown: '\x1b[B', ArrowRight: '\x1b[C', ArrowLeft: '\x1b[D', Home: '\x1b[H', End: '\x1b[F', PageUp: '\x1b[5~', PageDown: '\x1b[6~' };
  return named[e.key] ?? ([...e.key].length === 1 ? e.key : null);
}
