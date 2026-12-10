import type { PermissionMode } from './types';

/**
 * Reads Claude Code's in-terminal permission-mode footer ("bypass permissions
 * on", "auto mode on (shift+tab to cycle)", "plan mode off", …) out of one raw
 * PTY chunk. Returns null when the chunk names no mode.
 *
 * WHY here, in shared/ (one-core R5-4a): this used to live in the renderer and run on EVERY
 * screen's copy of every session's terminal bytes, so a phone that connected after the footer
 * had scrolled off showed the launch mode. The computer's main process now runs it once per
 * session (main/session-live.ts) and publishes the result through the session's record, so main
 * needs to import it and the renderer no longer does. Real Claude Code 2.1.281 captures
 * (tests/fixtures/plan-menu/) pin it in tests/session-live-facts.test.ts.
 *
 * WHY a prefilter (perf, 2026-09-23): this ran per chunk — lower-casing the whole chunk
 * (a fresh string copy) and then scanning it with up to eight .includes().
 * Almost no chunk mentions a mode, so one case-insensitive regex pass now
 * rules the chunk out first; only a chunk that could match pays for the
 * lower-casing and the ordered checks below, which are unchanged.
 * The regex matches every string any of the eight phrases matches (each
 * phrase is "<name> on" or "<name> off"), so it can never hide a banner.
 *
 * Chunk boundaries: like the code it replaced, each chunk is judged on its
 * own — a phrase split across two chunks is not seen. Joining a carry-over
 * tail onto the next chunk was considered and rejected: with the on-before-off
 * priority below, a stale "plan mode on" in the carry would outrank a fresh
 * "plan mode off", reporting the wrong mode.
 */
const MAYBE_MODE_RE = /(?:bypass permissions|auto mode|accept edits|plan mode) o(?:n|ff)/i;
const PHRASES_RE = /(bypass permissions|auto mode|accept edits|plan mode) o(n|ff)/gi;

/**
 * Is this match the footer, not words in a reply? (review fix, one-core R5-4a: the mode now feeds the session record, so a false match
 * is no longer one screen's chip.) Claude Code draws the footer as a glyph then the phrase on ONE line — "⏸ plan mode on",
 * "⏵⏵ accept edits on (shift+tab to cycle)" (real 2.1.281 captures) — so a phrase counts only when a footer glyph sits before it on the same
 * line, or "(shift+tab" follows it. A sentence that merely says "plan mode on" has neither.
 */
function isFooterMatch(data: string, index: number, length: number): boolean {
  const lineStart = Math.max(data.lastIndexOf('\n', index), data.lastIndexOf('\r', index)) + 1;
  if (/[⏵⏸]/.test(data.slice(Math.max(lineStart, index - 60), index))) return true;
  return /^(?:\s|\x1b\[[0-9;?]*[A-Za-z])*\(shift\+tab/i.test(data.slice(index + length, index + length + 40));
}

/**
 * `newFrom`: count only a phrase that ENDS past this index. WHY (2026-11-01 phone test): the phone's terminal reads arrive in
 * smaller pieces, so "⏵⏵ auto mode on" was split across two and never seen — the badge said NORMAL while Claude Code said auto.
 * The caller (session-live.ts) now passes the previous piece's tail + this piece and `newFrom` = the tail's length, so a phrase
 * completed by this piece is read with its glyph, while a phrase wholly inside the old tail is NOT re-counted — that keeps the
 * stale-carry problem described above away (an old "plan mode on" cannot outrank a fresh "plan mode off").
 */
/** Cursor moves to a column (`ESC[nG`) or forward (`ESC[nC`), which a terminal program may print instead of the spaces between words. */
const CURSOR_GAP_RE = /\x1b\[\d*[GC]/g;

export function detectPermissionMode(raw: string, rawNewFrom = 0): PermissionMode | null {
  // WHY (2026-11-01 phone test, raw bytes read off the phone): Claude Code there draws the footer as
  // "⏵⏵\x1b[6Gauto\x1b[11Gmode\x1b[16Gon" — a cursor move instead of each space — so the phrase never matched and the
  // badge said NORMAL while Claude Code said auto. Read each such move as one space (both halves separately, so `newFrom` still
  // points at the same place).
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
  // Same priority as before: an "on" outranks an "off" wherever it sits; bypass, then auto, then accept edits, then plan.
  if (found.has('bypass permissions on')) return 'bypass';
  if (found.has('auto mode on')) return 'auto';
  if (found.has('accept edits on')) return 'auto-accept';
  if (found.has('plan mode on')) return 'plan';
  return 'normal';
}

// WHY (2026-11-09 final review F-7): the app now asks Claude Code to start in auto. Where the plan, the model or fast
// mode rules auto out, Claude Code falls back to its plain mode and says so in one of these notices (read from
// Claude Code 2.1.300's own text and seen in real 2.1.281 captures). Its plain mode draws no footer at all, so without
// this the badge would go on saying AUTO.
// WHY a separate question, asked ONLY about a session believed to be in auto (main/session-live.ts): the real
// captures show the same notice flashing by while a session sits in plan mode, where it changes nothing. Treating
// it as "the mode is now normal" everywhere turned a correct PLAN badge into NORMAL.
const AUTO_REFUSED_RE = /auto mode (?:is unavailable|unavailable|isn['’]t available|is off while)/i;

/** Did this piece complete one of Claude Code's "auto is not available" notices? (`rawNewFrom` as in detectPermissionMode.) */
export function detectAutoRefused(raw: string, rawNewFrom = 0): boolean {
  const head = raw.slice(0, rawNewFrom).replace(CURSOR_GAP_RE, ' ');
  const data = head + raw.slice(rawNewFrom).replace(CURSOR_GAP_RE, ' ');
  const m = AUTO_REFUSED_RE.exec(data);
  return !!m && m.index + m[0].length > head.length;
}
