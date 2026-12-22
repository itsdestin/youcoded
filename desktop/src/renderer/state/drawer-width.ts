/**
 * The user-chosen right-pane widths. Layout reads one var, `--right-pane-width`; App picks
 * which of these it follows:
 *   `--drawer-width`     artifact drawer
 *   `--game-pane-width`  games pane
 * Two, so widening the chess board never widens the document drawer. A live drag writes the
 * <html> var directly; pointer-up commits through ThemeProvider.
 */

export const DRAWER_WIDTH_KEY = 'youcoded-drawer-width';
export const DRAWER_WIDTH_VAR = '--drawer-width';
export const DEFAULT_DRAWER_WIDTH = 480;
export const MIN_DRAWER_WIDTH = 320;     // thinner is unreadable
const MAX_DRAWER_FRACTION = 0.6;  // leave the chat pane usable

/** Clamp to [320, 60% of window]; non-finite input (corrupt localStorage) gives the default. */
export function clampDrawerWidth(width: number, windowWidth: number): number {
  if (!Number.isFinite(width)) return DEFAULT_DRAWER_WIDTH;
  const max = Math.max(MIN_DRAWER_WIDTH, Math.floor(windowWidth * MAX_DRAWER_FRACTION));
  return Math.round(Math.min(max, Math.max(MIN_DRAWER_WIDTH, width)));
}

/** Write one width var on <html>, for committed values and drag previews. */
export function applyPaneWidthVar(varName: string, px: number): void {
  const value = `${px}px`;
  const style = document.documentElement.style;
  // Skip an identical write: any var write on <html> restyles the whole page.
  if (style.getPropertyValue(varName) === value) return;
  style.setProperty(varName, value);
}

/** The artifact-drawer flavour of applyPaneWidthVar. */
export function applyDrawerWidthVar(px: number): void {
  applyPaneWidthVar(DRAWER_WIDTH_VAR, px);
}

// ─── Games pane ─────────────────────────────────────────────────────────────

export const GAME_WIDTH_KEY = 'youcoded-game-pane-width';
export const GAME_WIDTH_VAR = '--game-pane-width';
/** When no game has declared a width and the user has never resized. */
export const DEFAULT_GAME_WIDTH = 420;

/** Write the live games-pane width var on <html>. */
export function applyGameWidthVar(px: number): void {
  applyPaneWidthVar(GAME_WIDTH_VAR, px);
}

/** Whether the user ever dragged the games pane. The key's presence is the answer: a stored
 *  420 is a deliberate choice, not "untouched". */
export function hasStoredGameWidth(): boolean {
  try { return localStorage.getItem(GAME_WIDTH_KEY) !== null; } catch { return false; }
}

/** The user's width once resized, else the game's default. */
export function gameWidthForOpen(gameDefaultPx: number, storedPx: number): number {
  return hasStoredGameWidth() ? storedPx : gameDefaultPx;
}
