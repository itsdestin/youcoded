import type { PermissionMode } from './types';

/**
 * Reads Claude Code's permission-mode footer out of one raw PTY chunk; null when it names no mode. Main runs it once per
 * session (main/session-live.ts). Real captures in tests/fixtures/plan-menu/ pin it.
 *
 * The regex is a cheap prefilter over a superset of the phrases, so it never hides a banner.
 * Do not prepend a carry-over tail without `newFrom`: with on-before-off priority a stale "plan mode on" would outrank a
 * fresh "plan mode off".
 */
// "manual mode" is the ask-first mode's footer from Claude Code 2.1.357; it matches none below, so it reads as normal.
const MAYBE_MODE_RE = /(?:bypass permissions|auto mode|accept edits|plan mode|manual mode) o(?:n|ff)/i;
const PHRASES_RE = /(bypass permissions|auto mode|accept edits|plan mode|manual mode) o(n|ff)/gi;

/**
 * Is this the footer, not words in a reply? CC draws a glyph before the phrase on one line, or "(shift+tab" after it.
 */
function isFooterMatch(data: string, index: number, length: number): boolean {
  const lineStart = Math.max(data.lastIndexOf('\n', index), data.lastIndexOf('\r', index)) + 1;
  if (/[⏵⏸]/.test(data.slice(Math.max(lineStart, index - 60), index))) return true;
  return /^(?:\s|\x1b\[[0-9;?]*[A-Za-z])*\(shift\+tab/i.test(data.slice(index + length, index + length + 40));
}

/**
 * `newFrom`: count only a phrase that ENDS past this index. A phone's reads split phrases, so the caller passes the previous
 * tail + this chunk with `newFrom` = the tail length; a phrase wholly in the old tail is not re-counted.
 */
const CURSOR_GAP_RE = /\x1b\[\d*[GC]/g;

export function detectPermissionMode(raw: string, rawNewFrom = 0): PermissionMode | null {
  // Claude Code may draw a cursor move instead of each space ("auto\x1b[11Gmode"), so read each move as a space.
  const head = raw.slice(0, rawNewFrom).replace(CURSOR_GAP_RE, ' ');
  const data = head + raw.slice(rawNewFrom).replace(CURSOR_GAP_RE, ' ');
  const newFrom = head.length;
  if (!MAYBE_MODE_RE.test(data)) return null;
  const found = new Set<string>();
  for (const m of data.matchAll(PHRASES_RE)) {
    if (m.index! + m[0].length <= newFrom) continue;
    if (isFooterMatch(data, m.index!, m[0].length)) found.add(m[0].toLowerCase());
  }
  if (found.size === 0) return null;
  // An "on" outranks an "off" wherever it sits; then bypass, auto, accept edits, plan.
  if (found.has('bypass permissions on')) return 'bypass';
  if (found.has('auto mode on')) return 'auto';
  if (found.has('accept edits on')) return 'auto-accept';
  if (found.has('plan mode on')) return 'plan';
  return 'normal';
}

// The app asks Claude Code to start in auto; where that is ruled out CC falls back to plain mode, which draws no footer,
// and says so in one of these notices. Ask ONLY of a session believed to be in auto: the same notice flashes by in plan
// mode, where it changes nothing.
const AUTO_REFUSED_RE = /auto mode (?:is unavailable|unavailable|isn['’]t available|is off while)/i;

/** Did this piece complete one of Claude Code's "auto is not available" notices? (`rawNewFrom` as in detectPermissionMode.) */
export function detectAutoRefused(raw: string, rawNewFrom = 0): boolean {
  const head = raw.slice(0, rawNewFrom).replace(CURSOR_GAP_RE, ' ');
  const data = head + raw.slice(rawNewFrom).replace(CURSOR_GAP_RE, ' ');
  const m = AUTO_REFUSED_RE.exec(data);
  return !!m && m.index + m[0].length > head.length;
}
