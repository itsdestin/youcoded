/**
 * The caption channel: how the app tells KWin where to put a buddy window.
 *
 * On native Wayland an app cannot position its own windows: setPosition is silently ignored and getPosition echoes
 * the request. A KWin script can move windows but nothing can message it, so the app renames its window to
 * "YC:mascot@480,900"; the helper (assets/kwin-helper/contents/code/main.js) sees captionChanged and moves it.
 * The helper skips a rename to the pixel the window is already on; this side renames every frame.
 *
 * No secret in the name (it shows in Alt-Tab and screen-share pickers): the helper proves identity by pid and
 * WM_CLASS.
 */

/** The three buddy windows: the character, his chat panel, his button bar. */
export type BuddyRole = 'mascot' | 'chat' | 'bar';

const CAPTION_PREFIX = 'YC:';

// Strict and bounded: parsed by a script with compositor privilege. Known role, integers only, at most six digits
// plus a sign.
const CAPTION_RE = /^YC:(mascot|chat|bar)@(-?\d{1,6}),(-?\d{1,6})$/;

/**
 * The name that makes the compositor put a buddy window at (x, y). Rounded: fractional display scaling gives float
 * pointer positions, which would fail to parse and leave the window stuck.
 */
export function buildCaption(role: BuddyRole, x: number, y: number): string {
  return `${CAPTION_PREFIX}${role}@${safeCoord(x)},${safeCoord(y)}`;
}

/**
 * Read a caption back; null unless it is exactly our grammar. The helper's parser must agree, so tests run the same
 * cases against both.
 */
export function parseCaption(caption: string): { role: BuddyRole; x: number; y: number } | null {
  // A caption is an arbitrary outside string: don't run a pattern over a megabyte.
  if (typeof caption !== 'string' || caption.length > 64) return null;
  const m = CAPTION_RE.exec(caption);
  if (!m) return null;
  return { role: m[1] as BuddyRole, x: Number(m[2]), y: Number(m[3]) };
}

/** The largest magnitude CAPTION_RE will accept: six digits plus a sign. */
const COORD_LIMIT = 999999;

/**
 * Round and clamp to the grammar's bound; non-finite becomes 0. A caption the readers refuse would freeze the buddy
 * with nothing logged. 0 is a last-ditch fallback only: place() already refuses non-finite coordinates.
 */
function safeCoord(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(-COORD_LIMIT, Math.min(COORD_LIMIT, Math.round(n)));
}
