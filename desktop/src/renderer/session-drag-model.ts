// How a session pill leaves its window, and how the drag carries the session's identity.
//  'live-window' (Windows/macOS/X11): spawn a peer window mid-drag, move it with the cursor,
//    and ask the OS whose strip is under it.
//  'html-drag' (Wayland, and always safe): a browser-native drag for the whole gesture. No
//    screen coordinate is read or set; reordering runs on `dragover`.
// WHY: Wayland never tells a client where windows or the cursor are (all read 0,
// setPosition is a silent no-op; `node scripts/platform-probe.mjs`), which left a torn-off
// window unable to return. Not `webContents.startDrag`: on Linux it crops the picture to
// ~138px, offers only copy/link and carries only files.
// Browser-drag limits: no dragstart from TOUCH (a finger reorders by pointer and moves
// windows via the pill's menu); release over the desktop and Escape are indistinguishable,
// and both open a new window (cancel by dragging back into the strip; SessionDropZone is the
// other route). Wayland running under XWayland is also 'html-drag', which is harmless.
export type SessionTearOffModel = 'live-window' | 'html-drag';

/** What preload reports about the host. Pure data — no decision lives there. */
export interface PlatformFacts {
  platform: string;
  wayland: boolean;
}

export function chooseTearOffModel(facts: PlatformFacts | null | undefined): SessionTearOffModel {
  // Remote browser, Android and workbench report nothing: single-window anyway.
  if (!facts) return 'live-window';
  if (facts.platform === 'linux' && facts.wayland) return 'html-drag';
  return 'live-window';
}

/**
* Private drag MIME type, so it also identifies our drags mid-drag via `dataTransfer.types`
* (the value is withheld until drop).
*/
export const SESSION_DRAG_MIME = 'application/x-youcoded-session';

/** Minimal view of DataTransfer — what the strip reads, and what tests fake. */
export interface DragData {
  types?: ArrayLike<string> | null;
  getData?: (type: string) => string;
  setData?: (type: string, value: string) => void;
}

export function dragCarriesSession(dt: DragData | null | undefined): boolean {
  if (!dt?.types) return false;
  return Array.from(dt.types).includes(SESSION_DRAG_MIME);
}

export function writeSessionDrag(dt: DragData, sessionId: string): void {
  dt.setData?.(SESSION_DRAG_MIME, sessionId);
}

/** null for anything that is not ours. */
export function readSessionDrag(dt: DragData | null | undefined): string | null {
  if (!dragCarriesSession(dt)) return null;
  const id = dt?.getData?.(SESSION_DRAG_MIME) ?? '';
  return id || null;
}

/**
* The drag THIS window started. Module state: the strip and the drop zone both need it
* mid-gesture, before the payload can be read. Other windows see null.
*/
export interface LocalSessionDrag {
  sessionId: string;
  /** Cannot be torn off: the source window's ONLY session (Chrome's rule), or a tab showing another computer's chat. */
  lone: boolean;
}

let localDrag: LocalSessionDrag | null = null;

export function beginLocalSessionDrag(drag: LocalSessionDrag): void {
  localDrag = drag;
}

export function endLocalSessionDrag(): void {
  localDrag = null;
}

export function localSessionDrag(): LocalSessionDrag | null {
  return localDrag;
}
