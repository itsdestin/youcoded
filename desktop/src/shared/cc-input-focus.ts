// cc-input-focus.ts — where does a keystroke typed into Claude Code go right
// now: into its ordinary message box, or into something else?
//
// WHY: the app types chat messages (and a lost-message Enter) into the PTY. If
// a Claude Code pop-up has the keyboard, the message is swallowed — or its
// Enter answers the pop-up. The hook system reports ordinary permission asks,
// but Claude Code has ~90 dialogs and keeps adding more (the auto-mode setup
// offer, a classifier-billing notice that opened mid-reply, …) that no hook
// reports. Recognising them by title needs a code change for every new one;
// this reads the SHAPE instead: every pop-up replaces the message box, and a
// reply that merely quotes a menu leaves the box in place.
//
// WHERE IT RUNS (one-core sync with master, 2026-10-01): in shared/ so the computer's main process (main/session-screens.ts, which reads every
// Claude Code terminal and publishes this verdict to every screen: window and phone alike) and the Android app's own runtime (which has no such
// host and reads its own terminal in the renderer) decide with the SAME code.
//
// Measured, not guessed: tests/popup-detector-bench.test.ts replays 104 real
// captures (classic and fullscreen renderer, YouCoded's status line, the
// stand-in API and real Sonnet turns) and requires this to call every moment
// correctly. test-conpty/check-popup-drift.mjs repeats that against each new
// Claude Code release (.github/workflows/cc-popup-drift.yml).

export type InputFocus =
  /** Claude Code's ordinary message box — a send lands there. */
  | { kind: 'message-box' }
  /** A pop-up, dialog or full-screen view holds the keyboard (the box is gone). */
  | { kind: 'popup'; heading: string }
  /** The box is drawn but the keyboard belongs to another mode: history
   *  search (ctrl+r), or the agents view (←), whose box starts a NEW session. */
  | { kind: 'other-view'; view: 'history-search' | 'agents' }
  /** Nothing readable (no terminal yet, blank screen) — no verdict. */
  | { kind: 'unknown' };

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[a-zA-Z]/g;

/** A full-width rule drawn at column 0 — the edges of Claude Code's message
 *  box, and the top edge of a classic-renderer pop-up. Rules inside replies,
 *  code blocks and pop-up bodies are indented, so they never match. */
// 10, not more: a phone-width terminal draws a short box (review F11).
const EDGE = /^[─━]{10,}\s*$/;
/** The same box edge when the draft is too tall for the box: Claude Code writes how many lines are scrolled away into
 *  it, `─── ↑ 5 more ───…`, `─── ↓ 2 more ───…` or both joined by ` · ` (cc-dependencies.md, "the message-box shape").
 *  WHY (2026-11-17, a long first message stuck "Paused"): a new chat's hidden terminal is 80×24, where ~230+ characters
 *  overflow the box; the labelled edges failed EDGE, so the live box read as a pop-up and the queue never pressed Enter. */
const MORE_EDGE = /^[─━]+ [↑↓] \d+ more(?: · ↓ \d+ more)? [─━]{10,}\s*$/;
const isEdge = (row: string) => EDGE.test(row) || MORE_EDGE.test(row);

/** The first row inside the message box: Unicode/ASCII prompt, or bash mode's "!".
 * WHY: a Windows desktop launch without a Unicode-terminal environment draws
 * `>` (observed CC 2.1.302), not `❯`. The enclosing two rules still establish
 * a message box; a bare quote or indented menu arrow is never enough. */
const INPUT_ROW = /^(❯|>|!)(\s|$)/;

// Modes that keep a box on screen but take the keyboard away from the
// message. Wording, unavoidably — the box looks identical — so the drift check
// captures both every day and fails if this stops matching.
const HISTORY_SEARCH = /^\s*search prompts:/m;
const AGENTS_VIEW = /enter to return · space to reply|describe a task for a new session/;

/** A pop-up's own footer hints, for its heading (display only). */
const FOOTER = /\b(esc|enter|tab|space)\b.{0,24}\bto\s+\w+/i;

function rowsOf(screen: string): string[] {
  return screen.replace(ANSI, '').split('\n').map((l) => l.trimEnd()).filter((l) => l.trim() !== '');
}

/**
 * Is the LAST column-0 rule on screen the bottom edge of the message box?
 * That is: the nearest column-0 rule above it has the input row directly under
 * it. Nothing is assumed about the rows BELOW the box — the slash-command and
 * @-file suggestion lists hang 20+ rows there, and status lines sit there.
 * A classic pop-up draws ONE column-0 rule with its indented body under it; a
 * fullscreen pop-up draws a ▔ edge and no rule at all.
 */
function boxAt(rows: string[]): number {
  let last = -1;
  for (let i = rows.length - 1; i >= 0; i--) if (isEdge(rows[i])) { last = i; break; }
  if (last < 0) return -1;
  // A tall multi-line draft sits between the rules — look well up (F11).
  for (let i = last - 1; i >= Math.max(0, last - 200); i--) {
    // An "↑ N more" top edge has scrolled the input row away; it is still the box (MORE_EDGE — why).
    if (isEdge(rows[i])) return i + 1 < last && (INPUT_ROW.test(rows[i + 1]) || rows[i].includes('↑')) ? last : -1;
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

export function readInputFocus(screen: string | null | undefined): InputFocus {
  if (!screen) return { kind: 'unknown' };
  const rows = rowsOf(screen);
  if (!rows.length) return { kind: 'unknown' };
  const box = boxAt(rows);
  if (box < 0) return { kind: 'popup', heading: headingOf(rows) };
  // Only the rows under the box (status line) and the box itself say which
  // mode owns it; history above could quote these phrases.
  const tail = rows.slice(Math.max(0, box - 2), box + 8).join('\n');
  if (HISTORY_SEARCH.test(tail)) return { kind: 'other-view', view: 'history-search' };
  if (AGENTS_VIEW.test(tail)) return { kind: 'other-view', view: 'agents' };
  return { kind: 'message-box' };
}

/**
 * The text in Claude Code's ordinary message box, or null when the box is not on screen (or is in bash mode: what is typed
 * there would run as a shell command). WHY here: one reader of the box's shape, with every edge and prompt form above
 * (phone-width rules, "↑ N more" edges, the Windows `>` prompt), for the code that types into it (workflow-stop-driver.ts).
 */
export function messageBoxText(screen: string): string | null {
  const rows = rowsOf(screen);
  const bottom = boxAt(rows);
  if (bottom < 0) return null;
  let top = bottom - 1;
  while (top >= 0 && !isEdge(rows[top])) top--;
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
