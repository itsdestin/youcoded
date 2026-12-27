// Where does a keystroke typed into Claude Code go right now: its message box, or something else?
//
// WHY: the app types messages (and a lost-message Enter) into the PTY; a pop-up with the keyboard swallows them or
// lets the Enter answer it. Hooks report only ordinary permission asks, so this reads the SHAPE instead: every
// pop-up replaces the message box, and a reply merely quoting a menu leaves the box in place.
//
// In shared/ so main (main/session-screens.ts, publishing to every screen) and the Android runtime (reading its own
// terminal in the renderer) decide with the SAME code.
//
// Pinned by tests/popup-detector-bench.test.ts (real captures); test-conpty/check-popup-drift.mjs repeats it against
// each new Claude Code release (.github/workflows/cc-popup-drift.yml).

export type InputFocus =
  /** Claude Code's ordinary message box — a send lands there. */
  | { kind: 'message-box' }
  /** A pop-up, dialog or full-screen view holds the keyboard (the box is gone). */
  | { kind: 'popup'; heading: string }
  /** The box is drawn but another mode has the keyboard: history search (ctrl+r), or the agents view (←), whose
   *  box starts a NEW session. */
  | { kind: 'other-view'; view: 'history-search' | 'agents' }
  /** Nothing readable (no terminal yet, blank screen) — no verdict. */
  | { kind: 'unknown' };

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[a-zA-Z]/g;

/** A full-width rule at column 0: the edges of the message box and a classic pop-up's top. Rules in replies and
 *  pop-up bodies are indented. */
// 10, not more: a phone-width terminal draws a short box.
const EDGE = /^[─━]{10,}\s*$/;
/** The box edge when the draft is taller than the box: `─── ↑ 5 more ───`, `↓ 2 more`, or both (cc-dependencies.md,
 *  "the message-box shape"). WHY: in an 80×24 terminal ~230+ characters overflow, and missing this reads the live
 *  box as a pop-up, so the queue never presses Enter. */
const MORE_EDGE = /^[─━]+ [↑↓] \d+ more(?: · ↓ \d+ more)? [─━]{10,}\s*$/;
const isEdge = (row: string) => EDGE.test(row) || MORE_EDGE.test(row);
/** The box's TOP edge once the chat has a name: `──────── my-chat-name ─`. Only ever a top edge, and only counted with
 *  the input row under it (or as the edge above a box), so a titled rule elsewhere changes nothing. */
const NAMED_EDGE = /^[─━]{2,} \S(?:.*\S)? [─━]+\s*$/;
const isTopEdge = (row: string) => isEdge(row) || NAMED_EDGE.test(row);

/** The first row inside the box: prompt glyph, or bash mode's "!". A Windows launch without a Unicode terminal
 *  draws `>`. The enclosing rules still have to establish a box; a bare quote or menu arrow is not enough. */
const INPUT_ROW = /^(❯|>|!)(\s|$)/;

// Modes that keep a box on screen but take the keyboard. Wording-based (the box looks identical), so the drift
// check captures both.
const HISTORY_SEARCH = /^\s*search prompts:/m;
const AGENTS_VIEW = /enter to return · space to reply|describe a task for a new session/;

/** A question Claude Code (2.1.339+) holds behind the person's draft: the box stays live but a pop-up waits above,
 *  announced by one of these lines over the box. Counts as a pop-up, or a send would join the draft behind an
 *  unanswered question with no notice. No card: the options have no cursor, so a keystroke would hit the draft. */
const QUESTION_BEHIND_DRAFT = /send or clear your message to answer|you can answer in a moment/i;
/** The fullscreen plan-approval line, with no pop-up under it. Column 0 only: reply rows start "● " or are
 *  indented, and the person's own messages start "❯ ". */
const PLAN_BEHIND_DRAFT = /^Claude has a question for you\b/;
/** How many rows above the box's top edge the line may sit (a status row can intervene; narrow terminals wrap it). */
const QUESTION_BEHIND_DRAFT_ROWS = 4;
/** A reply or tool row of the conversation. None sits between a pop-up's own top edge and the box. */
const CONVERSATION_ROW = /^\s*[●⎿]/;

/** A pop-up's own footer hints, for its heading (display only). */
const FOOTER = /\b(esc|enter|tab|space)\b.{0,24}\bto\s+\w+/i;

function rowsOf(screen: string): string[] {
  return screen.replace(ANSI, '').split('\n').map((l) => l.trimEnd()).filter((l) => l.trim() !== '');
}

/**
 * Is the LAST column-0 rule the message box's bottom edge? I.e. the nearest column-0 rule above it has the input row
 * directly under it. Rows BELOW the box are unconstrained (suggestion lists hang 20+ rows). A classic pop-up draws
 * one column-0 rule; a fullscreen pop-up a ▔ edge and none.
 */
function boxAt(rows: string[]): number {
  let last = -1;
  for (let i = rows.length - 1; i >= 0; i--) if (isEdge(rows[i])) { last = i; break; }
  if (last < 0) return -1;
  // A tall multi-line draft sits between the rules : look well up.
  for (let i = last - 1; i >= Math.max(0, last - 200); i--) {
    // An "↑ N more" top edge has scrolled the input row away; it is still the box.
    if (isTopEdge(rows[i])) return i + 1 < last && (INPUT_ROW.test(rows[i + 1]) || rows[i].includes('↑')) ? last : -1;
  }
  return -1;
}

/** The pop-up's first line of text: the row under its top edge, if any. */
function headingOf(rows: string[]): string {
  let top = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (EDGE.test(rows[i]) || /^▔{20,}\s*$/.test(rows[i])) { top = i; break; }
  }
  const row = top >= 0 ? rows[top + 1] : undefined;
  const text = (row ?? '').trim();
  return text && !FOOTER.test(text) && text.length <= 100 ? text : '';
}

/**
 * What is typed in Claude Code's message box right now ('' = nothing; null = the box cannot be read). Destin, watching deck W-13: full parity. A command another device asks this device to type
 * (/fast, /effort, a mode step) must never be appended to a half-typed draft, so it checks this first. Claude Code's greyed hint in an empty box ("Try \"...\"") is not a draft.
 */
export function readBoxDraft(screen: string | null | undefined): string | null {
  if (!screen) return null;
  const rows = rowsOf(screen);
  const bottom = (() => { for (let i = rows.length - 1; i >= 0; i--) if (isEdge(rows[i])) return i; return -1; })();
  if (bottom < 0 || boxAt(rows) < 0) return null;
  let top = -1;
  for (let i = bottom - 1; i >= Math.max(0, bottom - 200); i--) if (isEdge(rows[i])) { top = i; break; }
  if (top < 0) return null;
  const body = rows.slice(top + 1, bottom).map((r, i) => (i === 0 ? r.replace(INPUT_ROW, '').trim() : r.trim())).join('\n').trim();
  return /^Try "/.test(body) ? '' : body;
}

/**
 * A question waiting behind the person's draft: its heading ('' if unreadable), or null. Read only from the rows
 * above the box (a draft could contain the words), with proof it is Claude Code's own line, or a quoting reply holds
 * every send: the pop-up hint needs its own column-0 top edge above with no reply/tool row between; the fullscreen
 * plan line must start at column 0.
 */
function questionBehindDraft(rows: string[], bottom: number): string | null {
  let top = bottom - 1;
  while (top >= 0 && !isTopEdge(rows[top])) top--;
  if (top <= 0) return null;
  const above = rows.slice(Math.max(0, top - QUESTION_BEHIND_DRAFT_ROWS), top);
  if (above.some((r) => PLAN_BEHIND_DRAFT.test(r))) return '';
  if (!QUESTION_BEHIND_DRAFT.test(above.map((r) => r.trim()).join(' '))) return null;
  for (let i = top - 1; i >= Math.max(0, top - 80); i--) {
    if (CONVERSATION_ROW.test(rows[i])) return null;
    if (EDGE.test(rows[i])) {
      const text = (rows[i + 1] ?? '').trim();
      return text && !FOOTER.test(text) && !QUESTION_BEHIND_DRAFT.test(text) && text.length <= 100 ? text : '';
    }
  }
  return null;
}

export function readInputFocus(screen: string | null | undefined): InputFocus {
  if (!screen) return { kind: 'unknown' };
  const rows = rowsOf(screen);
  if (!rows.length) return { kind: 'unknown' };
  const box = boxAt(rows);
  if (box < 0) return { kind: 'popup', heading: headingOf(rows) };
  const waiting = questionBehindDraft(rows, box);
  if (waiting !== null) return { kind: 'popup', heading: waiting };
  // Only the box and the status rows below say which mode owns it; history above could quote these phrases.
  const tail = rows.slice(Math.max(0, box - 2), box + 8).join('\n');
  if (HISTORY_SEARCH.test(tail)) return { kind: 'other-view', view: 'history-search' };
  if (AGENTS_VIEW.test(tail)) return { kind: 'other-view', view: 'agents' };
  return { kind: 'message-box' };
}

/**
 * The text in the message box, or null when it is not on screen or is in bash mode (typing there runs a shell
 * command). Here so there is one reader of the box's shape, for workflow-stop-driver.ts.
 */
export function messageBoxText(screen: string): string | null {
  const rows = rowsOf(screen);
  const bottom = boxAt(rows);
  if (bottom < 0) return null;
  let top = bottom - 1;
  while (top >= 0 && !isTopEdge(rows[top])) top--;
  const inside = rows.slice(top + 1, bottom);
  if (!inside.length || !/^(❯|>)(\s|$)/.test(inside[0])) return null;
  return inside.map((l, k) => (k === 0 ? l.replace(/^(❯|>)\s?/, '') : l)).join('\n').trim();
}

/** The two verdicts that hold the keyboard — what the computer publishes to every screen while one is true (session-live-types `input-block`). */
export type InputBlock = Exclude<InputFocus, { kind: 'message-box' } | { kind: 'unknown' }>;

/** True when a keystroke typed now would NOT reach the message box. */
export function inputIsBlocked(focus: InputFocus): boolean {
  return focus.kind === 'popup' || focus.kind === 'other-view';
}
