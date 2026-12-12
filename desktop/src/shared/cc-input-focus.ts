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

/** A question Claude Code is holding back while the person has text in the box (CC 2.1.339/2.1.340+). The box stays live —
 *  typing still lands in it — but a pop-up is waiting above it, drawn with one of these lines right over the box:
 *    "Send or clear your message to answer · ctrl+s to stash"   (permission, question, plan, edit; classic and fullscreen)
 *    "You can answer in a moment"                                (~0.7 s after the draft is sent, before the pop-up takes the keyboard)
 *    "Claude has a question for you. It shows once you send or clear what you're typing."  (fullscreen plan approval)
 *  WHY it counts as a pop-up (2026-12-10, daily drift check "sends may be refused or lost"): until 2.1.337 every pop-up
 *  replaced the box, so "box on screen" meant "free to send". Now a send would join the draft and wait behind an unanswered
 *  question, and the chat would show no notice that Claude Code is waiting. Treated as a pop-up, sends are held back with
 *  the usual "Claude Code is waiting on something" notice. No card is offered: the options have no cursor and the box sits
 *  under them, so the card reader (ink-select-parser) refuses them — a keystroke answer would land in the draft. */
const QUESTION_BEHIND_DRAFT = /send or clear your message to answer|you can answer in a moment/i;
/** The fullscreen plan-approval line, which has no pop-up under it. Matched at column 0 only: a reply's rows start with "● "
 *  or are indented, and the person's own messages start with "❯ ", so only Claude Code's own line can start there. */
const PLAN_BEHIND_DRAFT = /^Claude has a question for you\b/;
/** How many rows above the box's top edge the line may sit (a fullscreen status row can come between; a narrow terminal
 *  wraps the line onto two rows, so the rows are read joined). */
const QUESTION_BEHIND_DRAFT_ROWS = 4;
/** A reply or tool row of the conversation. None sits between a pop-up's own top edge and the box. */
const CONVERSATION_ROW = /^\s*[●⎿]/;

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
 * A question waiting behind the person's draft (QUESTION_BEHIND_DRAFT — why): its heading ('' when none is readable),
 * or null when there is none. Read from the few rows directly above the box's top edge, never the box itself (a draft
 * could contain the words), and only with proof that it is Claude Code's own line, not a reply quoting it:
 *  - the pop-up hint needs the pop-up itself — its own column-0 top edge above, with no reply or tool row between that
 *    edge and the box (a reply quoting the words has no such edge over it);
 *  - the fullscreen plan line must start at column 0, where no reply or message row starts.
 * WHY the proof (fresh review, 2026-12-10): the first version read the words alone, so a reply quoting
 * "Send or clear your message to answer" just above the box held every send until the reply scrolled away.
 */
function questionBehindDraft(rows: string[], bottom: number): string | null {
  let top = bottom - 1;
  while (top >= 0 && !isEdge(rows[top])) top--;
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
