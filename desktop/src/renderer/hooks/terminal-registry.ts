import { Terminal } from '@xterm/xterm';
import { screenTextOf, VISIBLE_TAIL_MARGIN_ROWS } from '../../shared/terminal-screen-text';

const terminals = new Map<string, Terminal>();

// Pub/sub for write-completion notifications
type BufferReadyCallback = (sessionId: string) => void;
const bufferReadyListeners = new Set<BufferReadyCallback>();

export function onBufferReady(cb: BufferReadyCallback): () => void {
  bufferReadyListeners.add(cb);
  // Fire for existing terminals: child effects run first, so a terminal can flush its buffered
  // output before the detector subscribes.
  if (terminals.size > 0) {
    queueMicrotask(() => {
      for (const sessionId of terminals.keys()) {
        cb(sessionId);
      }
    });
  }
  return () => bufferReadyListeners.delete(cb);
}

// Batched per frame: writes complete many times a frame, each costing a buffer scan.
const dirtySessions = new Set<string>();
let rafPending = false;

function flushBufferReady() {
  rafPending = false;
  const sessions = Array.from(dirtySessions);
  dirtySessions.clear();
  for (const sid of sessions) {
    bufferReadyListeners.forEach((cb) => cb(sid));
  }
}

export function notifyBufferReady(sessionId: string) {
  dirtySessions.add(sessionId);
  if (!rafPending) {
    rafPending = true;
    requestAnimationFrame(flushBufferReady);
  }
}

// Rig counter (perf-lab scenario-terminal): clearing the SHARED glyph atlas re-rasterizes
// every terminal.
let atlasClears = 0;

/** Call at BOTH heal sites in TerminalView. */
export function noteAtlasClear(): void {
  atlasClears++;
}

export function getAtlasClears(): number {
  return atlasClears;
}

export function registerTerminal(sessionId: string, terminal: Terminal) {
  terminals.set(sessionId, terminal);
}

export function unregisterTerminal(sessionId: string) {
  terminals.delete(sessionId);
}

/**
* The buffer as text, wrapped lines joined (shared/terminal-screen-text.ts, also used by
* main's headless copy). `tailRows` limits it to the last rows.
*/
/** Rig instrument (perf-lab `cut`): sticky modes, to prove they survive a cut backlog. */
export function getTerminalModes(sessionId: string): { bracketedPaste: boolean; appCursorKeys: boolean; cursorHidden: boolean | null } | null {
  const t = terminals.get(sessionId);
  if (!t) return null;
  // No public API in xterm 6; tolerate its absence.
  const hidden = (t as unknown as { _core?: { coreService?: { isCursorHidden?: boolean } } })._core?.coreService?.isCursorHidden;
  return { bracketedPaste: t.modes.bracketedPasteMode, appCursorKeys: t.modes.applicationCursorKeysMode, cursorHidden: typeof hidden === 'boolean' ? hidden : null };
}

export function getScreenText(sessionId: string, tailRows?: number): string | null {
  const terminal = terminals.get(sessionId);
  if (!terminal) return null;

  // The terminal may be disposed.
  let buf;
  try {
    buf = terminal.buffer.active;
  } catch {
    return null;
  }
  return screenTextOf(buf, tailRows);
}

/**
* The visible screen plus a wrap margin: cheap, and scrolled-away menus cannot shadow a live one.
*/
export function getVisibleScreenText(sessionId: string): string | null {
  const terminal = terminals.get(sessionId);
  if (!terminal) return null;
  return getScreenText(sessionId, terminal.rows + VISIBLE_TAIL_MARGIN_ROWS);
}

/** The last lines with words in them: what a program that quit had to say. Frames and rules are left out. */
export function lastLines(screen: string | null, count = 12): string | undefined {
  const lines = (screen ?? '').split('\n').map((l) => l.trimEnd()).filter((l) => !/^[\s\u2500-\u257f]*$/.test(l));
  return lines.slice(-count).join('\n') || undefined;
}
