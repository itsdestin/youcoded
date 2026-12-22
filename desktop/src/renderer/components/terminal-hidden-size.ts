// The size a hidden terminal will have once shown, by the same arithmetic as @xterm/addon-fit, so the program is
// not resized on first show.

export interface HiddenSizeInput {
  hostWidth: number; hostHeight: number;
  top: number; bottom: number; left: number; right: number;
  padTop: number; padBottom: number; padLeft: number; padRight: number;
  scrollbarWidth: number;
  cellWidth: number; cellHeight: number;
}

const MINIMUM_COLS = 2;
const MINIMUM_ROWS = 1;

export function hiddenTerminalSize(i: HiddenSizeInput): { cols: number; rows: number } | null {
  if (!(i.cellWidth > 0) || !(i.cellHeight > 0)) return null;
  // FitAddon floors these.
  const width = Math.max(0, Math.floor(i.hostWidth - i.left - i.right));
  const height = Math.floor(i.hostHeight - i.top - i.bottom);
  if (width <= 0 || height <= 0) return null;
  const availableWidth = width - (Math.trunc(i.padLeft) + Math.trunc(i.padRight)) - i.scrollbarWidth;
  const availableHeight = height - (Math.trunc(i.padTop) + Math.trunc(i.padBottom));
  return {
    cols: Math.max(MINIMUM_COLS, Math.floor(availableWidth / i.cellWidth)),
    rows: Math.max(MINIMUM_ROWS, Math.floor(availableHeight / i.cellHeight)),
  };
}

/** Last seen bottom inset: a phone's terminal input bar cannot be measured from chat view. */
const BOTTOM_KEY = 'youcoded:terminal-bottom-inset';
export function savedTerminalBottomInset(): number | null {
  try { const v = Number(localStorage.getItem(BOTTOM_KEY)); return Number.isFinite(v) && v > 0 ? v : null; } catch { return null; }
}
export function saveTerminalBottomInset(px: number): void {
  try { if (px > 0) localStorage.setItem(BOTTOM_KEY, String(Math.round(px))); } catch { /* ignore */ }
}

/**
 * Remembered program size for this window size, asked for at session creation: starting at 80x24 and resizing
 * leaves a duplicated line of Claude Code's banner.
 */
const PROGRAM_KEY = 'youcoded:terminal-program-size';
export function saveProgramSize(cols: number, rows: number): void {
  try {
    if (cols > 0 && rows > 0) localStorage.setItem(PROGRAM_KEY, JSON.stringify({ cols, rows, w: window.innerWidth, h: window.innerHeight }));
  } catch { /* ignore */ }
}
function programSizeGuess(): { cols: number; rows: number } | null {
  try {
    const v = JSON.parse(localStorage.getItem(PROGRAM_KEY) || 'null');
    if (!v || v.w !== window.innerWidth || v.h !== window.innerHeight) return null;
    if (!Number.isInteger(v.cols) || !Number.isInteger(v.rows) || v.cols < 1 || v.rows < 1 || v.cols > 1000 || v.rows > 1000) return null;
    return { cols: v.cols, rows: v.rows };
  } catch { return null; }
}
/** Adds the remembered size to a new session's request (remote-shim). A caller's own size wins. */
export function withStartSize<T extends { cols?: number; rows?: number }>(opts: T): T {
  const size = opts && opts.cols === undefined && opts.rows === undefined ? programSizeGuess() : null;
  return size ? { ...opts, ...size } : opts;
}
