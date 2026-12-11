import { readInputFocus } from './cc-input-focus';

const ANSI_ESCAPE = /\u001b\[[0-9;]*[a-zA-Z]/g;

// Canonical title the parser assigns to CC's folder-trust prompt. It is an
// ordinary prompt card (no special screen) since 2026-11-01.
export const TRUST_PROMPT_TITLE = 'Trust This Folder?';
/** Claude Code's "Held message from another session" dialog (see OPTION_TITLE_OVERRIDES). */
export const HELD_MESSAGE_TITLE = 'Message from another session';

// Every key here is matched as a bare substring against the ~10 lines of
// terminal text ABOVE the menu — which includes arbitrary conversation output,
// not just the prompt's own body. Keys must therefore be phrases distinctive
// enough that normal conversation can't plausibly contain them right above a
// menu. A single common word is never acceptable: the old 'trust' key
// relabeled the Fable 5 model-safeguard prompt (and would relabel ANY menu)
// whenever "trust" appeared in nearby text.
const TITLE_OVERRIDES: Record<string, string> = {
  // Folder-trust prompt — anchored on the "Quick safety check:" opener of the
  // CC ~2.1.2xx rewrite. The previous anchor ('files you trust', from the old
  // "Important: Only use Claude Code with files you trust…" note) no longer
  // appears in this dialog at all; the only remaining occurrence of that
  // sentence in the 2.1.220 bundle belongs to the external-CLAUDE.md-imports
  // dialog below, so keeping it here both missed the real prompt and hijacked
  // the wrong one (2026-07-26).
  'quick safety check': TRUST_PROMPT_TITLE,
  // Same dialog, second anchor — the body varies (optional "This folder
  // pre-approves N tool permissions" / "This folder adds …" lines), and this
  // sentence sits closer to the options, inside extractTitle's lookback window.
  'execute files here': TRUST_PROMPT_TITLE,
  // External CLAUDE.md imports — the dialog that inherited the old
  // "…files you trust…" security note. Anchored on its own body sentence
  // because the generic heuristic would otherwise title it "security risks"
  // (the last body line before the options).
  'imports files outside the current working directory': 'Allow External Imports?',
  // Model-safeguard fallback prompt (CC + Fable 5) — "This model's safeguards
  // flagged this message…" with "Switch to <model> and continue" /
  // "Edit prompt and retry with <model>" options. The phrase appears in every
  // wording variant of the prompt body.
  'safeguards flagged this message': 'Message Flagged',
  // Theme select — anchored on its heading ("Choose the text style that looks
  // best with your terminal"). The old 'dark mode' key was conversation-prone:
  // any chat about dark mode above a menu relabeled it 'Choose a Theme'.
  'text style that looks best': 'Choose a Theme',
  // Login select — anchored on its "Select login method:" heading (the old
  // bare 'login method' key matched conversation text too).
  'select login method': 'Select Login Method',
  'dangerously-skip-permissions': 'Skip Permissions Warning',
  'skip all permission': 'Skip Permissions Warning',
  // The bypass warning's own heading on CC 2.1.281 ("WARNING: Claude Code
  // running in Bypass Permissions mode"). Neither key above appears in that
  // dialog any more, which is part of why it never got a card (2026-09-24).
  'running in bypass permissions mode': 'Skip Permissions Warning',
  // Project MCP-server approval (a folder with .mcp.json, CC 2.1.281): "New MCP
  // server found in this project: <name>" / "MCP servers may execute code or
  // access system resources…". Without this the title fell to the generic
  // heuristic — the body's last line, "more in the MCP documentation."
  'mcp servers may execute code': 'New MCP Server Found',
  // Resume session prompt — shown when resuming a stale/large session
  'resuming from a summary': 'Resume Session',
  // Usage-limit prompt — shown when the user hits their plan's usage cap.
  // Key on "limit to reset" (unique to option 1) rather than the generic
  // "What do you want to do?" title to avoid false matches on future menus.
  'limit to reset': 'Usage Limit Reached',
  // Auto-mode opt-in prompt (CC v2.1.83+) — 4-option confirmation menu:
  // "Yes, and make it my default mode" / "Yes, enable auto mode" /
  // "No, go back" / "No, don't ask again". Anchor on a body-text phrase
  // ("Auto mode lets Claude…") rather than the "Enable auto mode?" title
  // because the body description is word-wrapped, and individual wrapped
  // lines can fall under extractTitle's < 80-char fallback and be returned
  // as the title verbatim.
  'auto mode lets claude': 'Enable auto mode?',
};

// Overrides keyed on an OPTION LABEL rather than on body text above the menu.
// Body text is fragile: extractTitle only looks 10 lines up, and CC's dialogs
// grow and shrink optional body lines (the folder-trust dialog adds
// "This folder pre-approves N tool permissions" / "This folder adds …" when the
// project ships settings), which can push the distinctive phrase out of range.
// Option labels are the prompt's own vocabulary and survive every body rewrite,
// so they must be exact whole-label matches — a substring would be as
// collision-prone as the old bare 'trust' key.
const OPTION_TITLE_OVERRIDES: Record<string, string> = {
  // Present in BOTH the old ("Do you trust the files in this folder?") and the
  // CC ~2.1.2xx ("Accessing workspace: … Quick safety check:") trust dialogs.
  'yes, i trust this folder': TRUST_PROMPT_TITLE,
  // WHY (Destin, 2026-12-04, screenshot of a session silently waiting): Claude Code 2.1.336 HOLDS a message another
  // session sent when the two run in different permission modes, and asks with an unnumbered, footerless dialog
  // ("Held message from another session" … "❯ Deny — drop it …" / "Deliver this message to Claude"). Its title line
  // read as "Deliver by default: /config → …", so it is named by its own option. Captured: tests/fixtures/popup-corpus/held-peer-message.json.
  'deliver this message to claude': HELD_MESSAGE_TITLE,
};

// Overrides keyed on the WHOLE option set, for dialogs whose single labels are
// too generic to key on alone ("Yes, I accept" could belong to anything). The
// bypass warning's heading wraps and its body runs longer than the title
// lookback on a narrow terminal, so its option pair is the dependable anchor.
// Keyed on the sorted, lower-cased labels joined with '|'.
const OPTION_SET_TITLE_OVERRIDES: Record<string, string> = {
  'no, exit|yes, i accept': 'Skip Permissions Warning',
};

export interface ParsedMenu {
  id: string;
  title: string;
  options: string[];
  selectedIndex: number;
  description?: string; // Contextual text above the menu (e.g., resume trade-off explanation)
  /** The number CC prints in front of each option ("1. Yes" → 1), index-aligned
   *  with `options`. This is what menuToButtons sends: typing the digit is the
   *  only cursor-independent way to pick an option (see menuToButtons). */
  optionNumbers?: (number | null)[];
  /** Every line of the prompt's OWN box above the options — from the nearest
   *  box rule, up to PROMPT_SCAN_LINES above (not the 15-line window the title
   *  and description use). What a kept card binds against: a long Bash command
   *  can wrap to many lines (kept-card-binding.ts). */
  promptLines?: string[];
  /** The first line of the prompt's own box ("Accessing workspace:", "New MCP
   *  server found in this project: demo"), wrapped rows joined — the dialog's
   *  real heading, which the generic startup card shows as its title. */
  heading?: string;
  /** True when Claude Code's dialog footer ("Enter to confirm · Esc to
   *  cancel") sits under the options: a live dialog, not text that merely
   *  looks like a list. */
  dialog?: boolean;
  /** True for an unnumbered menu read WITHOUT Claude Code's footer under it (see parseUnnumbered): everything else
   *  about it was certain, the footer was just not there. Only a session that is still starting may show it as a
   *  card, and only when Claude Code's message box is off the screen (prompt-card-rules.ts cardTitleFor). */
  loose?: boolean;
  /** Identity of the option set (labels in order, not the cursor). What a
   *  verified-navigation answer re-checks before every keystroke. */
  signature?: string;
}

/** How far above the options the prompt's box top is searched for. */
const PROMPT_SCAN_LINES = 120;

export interface PromptButton {
  label: string;
  input: string;
  /** A SECOND pty write, sent after `input` with a gap (see
   *  state/prompt-input.ts). Only ever set by an older build or by Android's
   *  native detector; this parser no longer produces it (see menuToButtons). */
  submitInput?: string;
  /** Answer by VERIFIED navigation instead of a fixed keystroke: the option at
   *  `index` of the menu whose `signature` this is. Set for menus whose options
   *  carry no printed number (CC 2.1.281's trust and bypass dialogs), where no
   *  single keystroke picks an option. state/ink-menu-driver.ts moves the cursor
   *  one arrow per write, confirms each move on screen, and sends Enter alone
   *  only once the cursor sits on exactly this label. */
  pick?: { signature: string; index: number };
}

/** Claude Code's dialog footer: "Enter to confirm · Esc to cancel" (trust,
 *  bypass, MCP approval), "Space to select · Esc to reject all" (multi-select).
 *  Measured on 2.1.281 (tests/fixtures/startup-dialogs/). */
const DIALOG_FOOTER = /(enter to confirm|esc to (cancel|exit|reject)|space to select)/i;

/** A checkbox row of a multi-select dialog ("[✔] demo"). Picking one means
 *  toggling with Space and then confirming a separate row — not modelled, so
 *  such a dialog is never turned into buttons (see parseUnnumbered). */
const CHECKBOX_ROW = /^\[[ ✔✓x×]\]\s/;

/** A horizontal rule / box border — the top edge of CC's prompt box, and the
 *  boundary between the prompt's own body and whatever the session printed
 *  before it. `│` is deliberately absent: it's a SIDE border that appears on
 *  body lines, not a boundary. */
// The fullscreen renderer (settings `tui: "fullscreen"`) tops a pop-up with a
// ▔ edge instead, which can carry a label inside it ("▔▔▔ ◐ medium · /effort ▔").
// Without it the title reader climbed into the conversation above and named a
// fullscreen /export menu "Enable auto mode?" from an old notice (2026-09-30).
const PROMPT_BOUNDARY = /^(?:[─═━┌┐└┘╭╮╯╰├┤┬┴┼╔╗╚╝]{8,}|▔{8,}.*)$/;

function stripAnsi(line: string): string {
  return line.replace(ANSI_ESCAPE, '');
}

/**
 * Strip leading numbering ("1. ", "2. ") from an option label if present.
 */
function stripNumbering(text: string): string {
  // Match both period ("1. ") and colon ("1: ") numbered formats
  return text.replace(/^\d+[.:]\s+/, '');
}

/**
 * Read the option's printed number ("2. Resume full session as-is" → 2).
 * Returns null if the line carries none — menuToButtons then falls back to
 * arrow navigation for that option.
 */
function numberOf(text: string): number | null {
  const m = text.match(/^(\d+)[.:]\s+/);
  return m ? Number(m[1]) : null;
}

/**
 * Measure the leading whitespace of a raw line (before any trimming).
 */
function indentOf(line: string): number {
  const m = line.match(/^(\s*)/);
  return m ? m[1].length : 0;
}

/**
 * Checks if a line looks like a menu option sibling:
 * - non-empty
 * - similar indentation to the reference (within +/-2 columns)
 * - not a box-drawing or decorative line
 * - starts with a number prefix ("1. ", "2. ", etc.)
 *
 * The numbered-line requirement prevents contextual text (descriptions,
 * warnings, paths) from being collected as menu options. This is important
 * because Ink menus in Claude Code use numbered options, and on Windows
 * ConPTY the selector character is ">" (not "❯"), so indentation alone
 * isn't enough to distinguish options from surrounding text.
 */
function isOptionLine(line: string, referenceIndent: number): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (/^[─┌┐└┘│╭╮╯╰┬┴├┤┼╔╗╚╝║═]+$/.test(trimmed)) return false;
  // Match both period ("1. ") and colon ("1: ") numbered formats — the resume
  // session prompt uses colon-numbered options while other Ink menus use periods
  if (!/^\d+[.:]\s+/.test(trimmed)) return false;
  const indent = indentOf(line);
  return Math.abs(indent - referenceIndent) <= 2;
}

/**
 * Parse an Ink select menu from rendered terminal screen text.
 *
 * Handles both numbered ("1. Yes") and unnumbered ("Yes") option formats.
 * Detection strategy:
 * 1. Finds the ❯ selector character (bottom-up scan)
 * 2. Extracts the selected option's text and indentation
 * 3. Walks up/down from the selector to find sibling option lines
 *    at matching indentation
 * 4. Strips optional numbering from all options
 */
export function parseInkSelect(screenText: string): ParsedMenu | null {
  const clean = stripAnsi(screenText);
  const lines = clean.split('\n');

  // WHY these two run first (2026-11-01, Android UX test): Claude Code's FIRST-RUN screens (theme picker, security notes) match none of the
  // shapes below — the theme list is unnumbered with a "✔" in front of the cursor label and no "Enter to confirm" footer, and the security
  // notes have no cursor at all — so a fresh install sat on "Initializing session…" while Claude Code waited on them. Each reader is strict
  // and returns null when unsure, so a screen it does not recognise still falls through to the old readers and the old fallback.
  const firstRun = parseThemePicker(lines) ?? parseSecurityNotes(lines);
  if (firstRun) return firstRun;

  // Find the line with the ❯ selector (search bottom-up for the most recent)
  let selectorIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^\s*[❯>]/.test(lines[i])) { selectorIdx = i; break; }
  }
  if (selectorIdx < 0) return null;

  const selectorLine = lines[selectorIdx];
  // The selected option text is everything after ❯ and whitespace
  const selectedText = stripNumbering(selectorLine.replace(/^\s*[❯>]\s*/, '').trim());
  if (!selectedText) return null;

  // CC 2.1.281 draws its trust, bypass and MCP-approval dialogs with NO
  // numbers ("❯ No, exit" / "  Yes, I trust this folder"). The numbered walk
  // below can never see those options, so they get their own, stricter reader
  // (2026-09-24 — the reason new sessions sat on "Initializing session…").
  if (numberOf(selectorLine.replace(/^\s*[❯>]\s*/, '').trim()) === null) {
    return parseUnnumbered(lines, selectorIdx);
  }

  // Determine the reference indentation for non-selected options.
  // Non-selected lines use spaces where ❯ appears on the selected line.
  // Example:  "  ❯ Yes"  ->  selected indent = 4 (after ❯ + space)
  //           "    No"   ->  sibling indent = 4 (matching spaces)
  // We use the indentation of the text AFTER the ❯ to find siblings.
  const afterSelector = selectorLine.replace(/^\s*[❯>]/, ' ');
  const referenceIndent = indentOf(afterSelector);
  // The TRUE column of the option text: the leading whitespace before ❯ kept.
  // `referenceIndent` drops it, which was within isOptionLine's ±2 tolerance
  // for classic-renderer menus (indented 2) but not for the fullscreen
  // renderer's (indented 3: "   ❯ 1. Copy" over "     2. Save"), so no
  // fullscreen menu ever parsed and none got a card (2026-09-30,
  // tests/fixtures/popup-corpus/fs-*). Siblings may match either column, so
  // every menu that parsed before still parses the same way.
  const trueIndent = indentOf(selectorLine.replace(/[❯>]/, ' '));
  const isSibling = (line: string) => isOptionLine(line, referenceIndent) || isOptionLine(line, trueIndent);

  const options: string[] = [];
  // Index-aligned with `options` — the digit CC printed for each one.
  const optionNumbers: (number | null)[] = [];
  let selectedIndex = 0;

  // A long option label that Claude Code wrapped continues on the next line(s),
  // indented DEEPER than the option numbers and carrying no number of its own:
  //    2. Yes, and switch to accept edits (auto-approve file edits and common file
  //       commands) for this session (shift+tab)
  //    3. No
  // Treating that line as the end of the menu cut the label short AND lost every
  // option after it — found 2026-09-23 when a kept permission card offered
  // "Yes" and half of option 2, with no "No" (CC 2.1.281, 80 columns).
  const isContinuation = (line: string) =>
    !!line.trim() && !/^\s*\d+[.:]\s+/.test(line) && !/^\s*[❯>]/.test(line)
    && indentOf(line) > referenceIndent + 2;

  // Walk backward to find options above the selector. Continuation lines met on
  // the way up belong to the option found ABOVE them.
  let carry: string[] = [];
  for (let i = selectorIdx - 1; i >= 0; i--) {
    const trimmed = lines[i].trim();
    if (!trimmed) break;
    if (isContinuation(lines[i])) { carry.unshift(trimmed); continue; }
    if (!isSibling(lines[i])) break;
    // Don't include lines that look like titles (end with ? or :)
    if (/[?:]$/.test(trimmed) && !/^\d+[.:]\s+/.test(trimmed)) break;
    options.unshift([stripNumbering(trimmed), ...carry].join(' '));
    optionNumbers.unshift(numberOf(trimmed));
    carry = [];
  }

  // Insert the selected option
  selectedIndex = options.length;
  options.push(selectedText);
  // The number came off the selector line, before ❯ was stripped — re-read it
  // from the raw line rather than from the already-stripped label.
  optionNumbers.push(numberOf(selectorLine.replace(/^\s*[❯>]\s*/, '').trim()));

  // Walk forward to find options below the selector (continuations join the
  // option just above them).
  for (let i = selectorIdx + 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) break;
    if (isContinuation(lines[i])) { options[options.length - 1] += ' ' + trimmed; continue; }
    if (!isSibling(lines[i])) break;
    options.push(stripNumbering(trimmed));
    optionNumbers.push(numberOf(trimmed));
  }

  if (options.length < 2) return null;
  if (options.some((o) => o.length > 200)) return null;

  const firstOptionLine = Math.max(0, selectorIdx - selectedIndex);

  // Where the prompt's OWN body starts. CC draws its prompt inside a box whose
  // top edge is a horizontal rule; above that rule is unrelated session output
  // (on a resumed session, the entire replayed transcript tail). Bounding both
  // extractors at the rule is what stops "❄ Churned for 3m 44s ● API Error…"
  // from being rendered as the prompt's description, and stops TITLE_OVERRIDES
  // from matching a phrase that belongs to the conversation (2026-07-26).
  const bodyStart = findBodyStart(lines, firstOptionLine);

  // Extract title from the prompt's own body lines
  const title = extractTitle(lines, firstOptionLine, options, bodyStart);

  const id = 'menu_' + options.map((o) => o.slice(0, 10)).join('_')
    .toLowerCase().replace(/[^a-z0-9_]/g, '');

  // Extract contextual description from the prompt's own body (e.g., resume
  // session trade-off text: session age, token count, usage warning)
  const description = extractDescription(lines, firstOptionLine, title, bodyStart);

  let promptTop = Math.max(0, firstOptionLine - 15);
  for (let i = firstOptionLine - 1; i >= Math.max(0, firstOptionLine - PROMPT_SCAN_LINES); i--) {
    if (PROMPT_BOUNDARY.test(stripAnsi(lines[i]).trim())) { promptTop = i + 1; break; }
  }
  const promptLines = lines.slice(promptTop, firstOptionLine).map((l) => stripAnsi(l).replace(/\s+$/, ''));

  const lastOptionLine = firstOptionLine + options.length - 1;
  return {
    id, title, options, selectedIndex, description, optionNumbers, promptLines,
    heading: readHeading(lines, promptTop, firstOptionLine, 0),
    dialog: hasFooterBelow(lines, lastOptionLine),
    signature: signatureOf(options),
  };
}

export const THEME_PICKER_TITLE = 'Choose a Theme';
const SECURITY_NOTES_TITLE = 'Security notes';

/**
 * Claude Code's theme picker ("Choose the text style that looks best with your terminal", CC 2.1.286+). Options are unnumbered; the row with the
 * cursor reads "❯ ✔ Dark mode" (✔ = the current theme, which may sit on another row), every other row is indented to the same LABEL column.
 * A code-diff preview and "Syntax theme: …" sit under the list. Both first run and /theme draw it.
 * Refuses (null) when: the heading is not directly above the list, fewer than 3 rows, no dark+light mode rows (a truncated or wrapped list), a
 * row below the list is a wrapped continuation, the cursor is on "New custom theme…" (a sub-flow we do not model), or Claude Code's message box
 * (a "─" rule followed by a "❯" row) sits under the list — then it is only a quoted menu in the conversation.
 */
function parseThemePicker(lines: string[]): ParsedMenu | null {
  const plain = lines.map((l) => stripAnsi(l).replace(/\s+$/, ''));
  let cursor = -1;
  for (let i = 0; i < plain.length; i++) {
    // The cursor row, with the optional "✔ " current-theme mark before the label.
    if (/^\s*[❯>]\s+(?:[✔✓]\s+)?\S/.test(plain[i]) && /(dark|light) mode|auto \(match terminal\)/i.test(plain[i])) { cursor = i; break; }
  }
  if (cursor < 0) return null;
  const labelColOf = (l: string): number => {
    const m = /^(\s*)(?:[❯>]\s+)?(?:[✔✓]\s+)?(?=\S)/.exec(l.replace(/^(\s*)[❯>]/, (_, sp) => sp + ' '));
    return m ? m[0].length : -1;
  };
  const labelCol = labelColOf(plain[cursor]);
  if (labelCol < 0) return null;
  // A row of the list: its label starts at labelCol (a "✔ " mark sits in the two columns before it).
  const rowLabel = (l: string): string | null => {
    if (!l.trim() || /^\s*[╌─]+$/.test(l.trim())) return null;
    const m = /^(\s*)([✔✓]\s+)?(\S.*)$/.exec(l.replace(/^(\s*)[❯>]/, (_, sp) => sp + ' '));
    if (!m) return null;
    return m[1].length + (m[2] ? m[2].length : 0) === labelCol ? m[3].trim() : null;
  };
  let first = cursor;
  while (first - 1 >= 0 && rowLabel(plain[first - 1]) !== null && !/^\s*[❯>]/.test(plain[first - 1])) first--;
  let last = cursor;
  while (last + 1 < plain.length && rowLabel(plain[last + 1]) !== null && !/^\s*[❯>]/.test(plain[last + 1])) last++;

  const labels: string[] = [];
  for (let i = first; i <= last; i++) labels.push(rowLabel(plain[i])!);
  if (labels.length < 3 || !labels.some((o) => /^dark mode/i.test(o)) || !labels.some((o) => /^light mode/i.test(o))) return null;
  // The heading, which may wrap on a phone-width terminal: the few rows above the list, joined.
  const above = plain.slice(Math.max(0, first - 5), first).join(' ').replace(/\s+/g, ' ').toLowerCase();
  if (!above.includes('text style that looks best')) return null;
  // A wrapped continuation of the last label (deeper indent, no rule) would mean a label was cut short.
  const next = plain[last + 1];
  if (next && next.trim() && !/^[╌─\s]+$/.test(next) && indentOf(next) > labelCol) return null;
  // A live message box under the list = a quoted menu, not this dialog.
  let sawRule = false;
  for (let i = last + 1; i < plain.length; i++) {
    const t = plain[i].trim();
    if (PROMPT_BOUNDARY.test(t) && !/^[╌]+$/.test(t)) sawRule = true;
    else if (sawRule && /^[❯>]/.test(t)) return null;
  }
  // "New custom theme…" opens a naming flow; it is not offered as a button, and a cursor parked on it is not readable.
  const options = labels.filter((o) => !/^new custom theme/i.test(o));
  const selectedIndex = cursor - first;
  if (/^new custom theme/i.test(labels[selectedIndex])) return null;
  if (options.length !== labels.length && !/^new custom theme/i.test(labels[labels.length - 1])) return null;
  return {
    id: 'menu_' + options.map((o) => o.slice(0, 10)).join('_').toLowerCase().replace(/[^a-z0-9_]/g, ''),
    title: THEME_PICKER_TITLE,
    options,
    selectedIndex,
    optionNumbers: options.map(() => null),
    promptLines: [],
    heading: 'Choose the text style that looks best with your terminal',
    dialog: true,
    signature: signatureOf(options),
  };
}

/**
 * Claude Code's first-run "Security notes:" screen ("1. Claude can make mistakes … 2. Due to prompt injection risks, only use it with code you
 * trust … Press Enter to continue…"). No cursor and no options: Enter is the only answer, so it reads as a one-option menu "Continue" (the
 * verified-answer driver then sends Enter alone). Needs BOTH the "Security notes" heading and the "Press Enter to continue" line as the last
 * thing on screen; anything else is null.
 */
function parseSecurityNotes(lines: string[]): ParsedMenu | null {
  const plain = lines.map((l) => stripAnsi(l).replace(/\s+$/, ''));
  let end = plain.length - 1;
  while (end >= 0 && !plain[end].trim()) end--;
  // The prompt may wrap on a narrow terminal ("Press Enter to" / "continue…"): look at the last two rows.
  const tail = plain.slice(Math.max(0, end - 1), end + 1).join(' ').replace(/\s+/g, ' ');
  if (!/press enter to continue/i.test(tail)) return null;
  let head = -1;
  for (let i = end; i >= Math.max(0, end - 30); i--) {
    if (/^\s*security notes:?\s*$/i.test(plain[i])) { head = i; break; }
  }
  if (head < 0) return null;
  // Body = everything between the heading and the Enter line. WHY rows, not blank-separated blocks (2026-11-01 phone test): newer Claude Code
  // draws the notes with NO blank row between them, so block splitting fused note 2 into note 1 and glued "Learn more:" onto "trust". Now a
  // numbered row always starts a note; the rows after it (until the next number) are its grey sub-line; a "Learn more / For more details" row
  // plus its URL is its own line. Claude Code's wording is kept, only re-flowed.
  const body: string[] = [];
  let note: { head: string; sub: string[] } | null = null;
  let link: string[] = [];
  const flushNote = () => {
    if (note) body.push(note.sub.length ? note.head + '\n' + note.sub.join(' ') : note.head);
    note = null;
  };
  const flushLink = () => {
    if (!link.length) return;
    // "For more details see:" / "Learn more:" then the address: one line, "Learn more: <url>".
    const url = link.find((t) => /https?:\/\//i.test(t))?.match(/https?:\/\/\S+/i)?.[0];
    const text = link.join(' ').replace(/\s+/g, ' ').trim();
    body.push(url ? 'Learn more: ' + url : text);
    link = [];
  };
  for (let i = head + 1; i <= end; i++) {
    const t = plain[i].trim();
    if (/press enter to/i.test(t) || /^continue…?$/i.test(t)) break;
    if (!t) continue;
    if (/^\d+\.\s/.test(t)) { flushLink(); flushNote(); note = { head: t, sub: [] }; continue; }
    if (link.length || /^(learn more|for more details)\b/i.test(t) || /^https?:\/\//i.test(t)) { flushNote(); link.push(t); continue; }
    // A row with a URL inside its text ("... Learn more: https://...") still ends the sub-line there.
    const inline = t.match(/^(.*?)\s*((?:learn more|for more details)\b.*)$/i);
    if (inline && note) { if (inline[1]) (note as { sub: string[] }).sub.push(inline[1]); flushNote(); link.push(inline[2]); continue; }
    if (note) (note as { sub: string[] }).sub.push(t); else body.push(t);
  }
  flushLink();
  flushNote();
  if (body.length === 0) return null;
  return {
    id: 'menu_securitynotes',
    title: SECURITY_NOTES_TITLE,
    options: ['Continue'],
    selectedIndex: 0,
    description: body.join('\n'),
    optionNumbers: [null],
    promptLines: [],
    heading: 'Security notes:',
    dialog: true,
    signature: signatureOf(['Continue']),
  };
}

/** Identity of an option set — labels in order. */
function signatureOf(options: string[]): string {
  return options.join('␞');
}

/**
 * Is Claude Code's dialog footer within a few non-empty lines under the options?
 * (Continuation rows of a wrapped label sit between, so allow a short gap.)
 */
function hasFooterBelow(lines: string[], lastOptionLine: number): boolean {
  let seen = 0;
  for (let i = lastOptionLine + 1; i < lines.length && seen < 4; i++) {
    const t = stripAnsi(lines[i]).trim();
    if (!t) continue;
    seen++;
    if (DIALOG_FOOTER.test(t) && t.length < 100) return true;
  }
  return false;
}

/**
 * Greedy word-wrap test: is `row` the wrapped remainder of `prevRow`? Ink moves
 * a word to the next row only when it does not fit, so if the row's first word
 * WOULD have fit after `prevRow` within `width`, the row cannot be a wrap.
 * The 2 columns below `width` are 'ambiguous' — the dialog's right padding is
 * not on screen — and callers treat ambiguous as "can't be sure".
 */
function wrapsInto(prevRow: string, row: string, width: number): 'yes' | 'no' | 'ambiguous' {
  if (!width) return 'ambiguous';
  const word = row.trim().split(/\s+/)[0] ?? '';
  const need = prevRow.replace(/\s+$/, '').length + 1 + word.length;
  if (need > width) return 'yes';
  if (need <= width - 2) return 'no';
  return 'ambiguous';
}

/**
 * The first line of the prompt's box, with rows Claude Code wrapped onto the
 * next line joined back ("New MCP server found in this" + "project: demo" on a
 * 40-column terminal). `width` 0 = unknown: no joining.
 */
function readHeading(lines: string[], top: number, firstOptionLine: number, width: number): string | undefined {
  let i = top;
  while (i < firstOptionLine && !stripAnsi(lines[i]).trim()) i++;
  if (i >= firstOptionLine) return undefined;
  let heading = stripAnsi(lines[i]).trim();
  let prevRow = stripAnsi(lines[i]);
  for (let j = i + 1; j < firstOptionLine && width; j++) {
    const row = stripAnsi(lines[j]);
    if (!row.trim() || /[.:?!]$/.test(heading)) break;
    if (wrapsInto(prevRow, row, width) === 'no') break;
    heading += ' ' + row.trim();
    prevRow = row;
  }
  return heading || undefined;
}

/**
 * Read a dialog whose options carry NO printed number (CC 2.1.281: folder
 * trust, bypass warning, single-server MCP approval — captured in
 * tests/fixtures/startup-dialogs/). Much stricter than the numbered walk,
 * because without digits almost any indented text could pass for an option:
 *
 *  • Claude Code's dialog FOOTER must sit under the options ("Enter to
 *    confirm · Esc to cancel") and its box RULE above them — proof it is a
 *    live dialog, not a quoted list in the conversation.
 *  • An option row starts at EXACTLY the cursor row's label column. ("Security
 *    guide" one column left of the options, and the footer, are not options.)
 *  • A label too long for the terminal wraps onto the next row at that same
 *    column, so every such row is tested with the greedy-wrap rule against the
 *    dialog's width (its rule's length). If any row is too close to call, the
 *    whole dialog is refused — a wrong split would put a button on screen that
 *    matches no real option.
 *  • Checkbox rows ("[✔] demo") are a multi-select dialog, which picks with
 *    Space plus a separate confirm row; never modelled as buttons.
 *
 * Anything short of certain returns null. The safety net
 * (readStartupDialog + usePromptDetector) then says "answer in terminal view".
 */
function parseUnnumbered(lines: string[], selectorIdx: number): ParsedMenu | null {
  const selectorLine = stripAnsi(lines[selectorIdx]);
  const m = /^(\s*)([❯>])(\s+)(\S.*)$/.exec(selectorLine);
  if (!m) return null;
  const labelCol = m[1].length + m[2].length + m[3].length;
  const colOf = (l: string) => indentOf(l);

  // Box rule above → the dialog's width, and the top of its body.
  let top = -1;
  let width = 0;
  for (let i = selectorIdx - 1; i >= Math.max(0, selectorIdx - PROMPT_SCAN_LINES); i--) {
    const t = stripAnsi(lines[i]).trim();
    if (PROMPT_BOUNDARY.test(t)) { top = i + 1; width = t.length; break; }
  }
  if (top < 0) return null;

  // Walk up to the first option row.
  let first = selectorIdx;
  for (let i = selectorIdx - 1; i >= top; i--) {
    const l = stripAnsi(lines[i]);
    if (!l.trim() || colOf(l) !== labelCol || /^\s*[❯>]/.test(l)) break;
    first = i;
  }

  const rows: { text: string; lastRow: string; cursor: boolean }[] = [];
  let last = selectorIdx;
  for (let i = first; i < lines.length; i++) {
    const raw = stripAnsi(lines[i]);
    if (!raw.trim()) { if (rows.length && i > selectorIdx) break; continue; }
    const isCursor = i === selectorIdx;
    if (!isCursor && (colOf(raw) !== labelCol || DIALOG_FOOTER.test(raw))) break;
    const text = isCursor ? m[4].trim() : raw.trim();
    const prev = rows[rows.length - 1];
    if (prev && !isCursor) {
      let wrap = wrapsInto(prev.lastRow, raw, width);
      // WHY (Claude Code 2.1.325 MCP dialog at 40 columns, 2026-11-17): the dialog's real right edge sits 1-2
      // columns inside its rule, so "Use this and all future MCP" + "servers" (39 of 40) is a wrap the width
      // maths alone cannot call, and refusing it left phones with no card for "New MCP Server Found". Inside
      // that band only, a row that starts in lower case under a row that does not end a sentence is the rest
      // of the same label: Claude Code's options all start with a capital. An upper-case row in the band is
      // still refused, and a wrongly joined label can never be typed (the driver checks labels before Enter).
      if (wrap === 'ambiguous' && /^[a-z]/.test(raw.trim()) && !/[.!?:)]$/.test(prev.lastRow.trim())) wrap = 'yes';
      if (wrap === 'ambiguous') return null;
      if (wrap === 'yes') { prev.text += ' ' + text; prev.lastRow = raw; last = i; continue; }
    }
    rows.push({ text, lastRow: raw, cursor: isCursor });
    last = i;
  }

  // The selected row's own label may have wrapped too — but a row that follows
  // the cursor row and would have fit is the next option, handled above; one
  // that wraps is merged above. Nothing more to do here.
  const options = rows.map((r) => r.text);
  const selectedIndex = rows.findIndex((r) => r.cursor);
  if (options.length < 2 || selectedIndex < 0) return null;
  if (options.some((o) => o.length > 200)) return null;
  if (options.some((o) => CHECKBOX_ROW.test(o))) return null;
  // WHY a footerless menu is still read (Destin, 2026-11-09 final review F-2: the terminal is "an absolute last
  // resort", and first-run screens must be sturdy against Claude Code changing them): the theme picker already had no
  // footer and needed its own reader; the next new screen would have hung on "Initializing session…" the same way.
  // Every other proof above still holds (box rule, exact column, certain wrapping, no checkboxes). Without the
  // footer two more are asked: the menu sits at the bottom of the screen (at most 6 non-empty rows under it), and no
  // option reads like a sentence of the conversation (ends in a full stop and is long).
  const dialog = hasFooterBelow(lines, last);
  if (!dialog) {
    let below = 0;
    for (let i = last + 1; i < lines.length; i++) if (stripAnsi(lines[i]).trim()) below++;
    if (below > 6) return null;
    if (options.some((o) => o.length > 90 && /\.$/.test(o))) return null;
    // Three more, found by an independent review (2026-11-10) that fed it ordinary terminal text:
    //  - Claude Code's message box is on screen: this is a multi-line DRAFT in that box, not a menu;
    //  - the options start straight under the box rule, with no heading: that is a quoted message from the
    //    conversation ("> please do these:" over indented lines), where a real dialog always says what it asks;
    //  - a reply marker (● or ⎿) under the options: the conversation is on screen.
    if (readInputFocus(lines.join('\n')).kind !== 'popup') return null;
    if (!readHeading(lines, top, first, width)) return null;
    for (let i = last + 1; i < lines.length; i++) if (/^\s*[●⎿]/.test(stripAnsi(lines[i]))) return null;
  }

  const firstOptionLine = first;
  const title = extractTitle(lines, firstOptionLine, options, top, true);
  const description = extractDescription(lines, firstOptionLine, title, top);
  const promptLines = lines.slice(top, firstOptionLine).map((l) => stripAnsi(l).replace(/\s+$/, ''));
  const id = 'menu_' + options.map((o) => o.slice(0, 10)).join('_')
    .toLowerCase().replace(/[^a-z0-9_]/g, '');
  return {
    id,
    title,
    options,
    selectedIndex,
    description,
    optionNumbers: options.map(() => null),
    promptLines,
    heading: readHeading(lines, top, firstOptionLine, width),
    dialog,
    ...(dialog ? {} : { loose: true }),
    signature: signatureOf(options),
  };
}

/**
 * Is Claude Code showing a dialog right now — its footer at the bottom of the
 * screen — whatever its options look like? For the startup safety net: when a
 * new session is waiting on a dialog this parser cannot turn into buttons (a
 * multi-select, a layout nobody has seen yet), the app must say so at once
 * rather than sit on "Initializing session…". Returns the dialog's heading, or
 * null when nothing on screen looks like a question.
 *
 * `unsure` (F-2, the last safety net): there is NO footer, but Claude Code's message box is not on screen and its
 * last rows hold a cursor row, a checkbox row or "press Enter". That is also true for a moment while Claude Code is
 * still drawing, so the caller shows it only once the screen has stopped changing (usePromptDetector).
 */
export function readStartupDialog(screenText: string): { heading: string; unsure?: boolean } | null {
  const lines = stripAnsi(screenText).split('\n');
  // A full-screen read (Android's, or a buffer with blank rows below the
  // dialog) ends in empty rows; the footer is near the last NON-empty one.
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  let footer = -1;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 12); i--) {
    const t = lines[i].trim();
    if (DIALOG_FOOTER.test(t) && t.length < 100) { footer = i; break; }
  }
  if (footer < 0) return readFooterlessQuestion(lines, screenText);
  let top = Math.max(0, footer - 40);
  let width = 0;
  for (let i = footer - 1; i >= Math.max(0, footer - 40); i--) {
    const t = lines[i].trim();
    if (PROMPT_BOUNDARY.test(t)) { top = i + 1; width = t.length; break; }
  }
  return { heading: readHeading(lines, top, footer, width) ?? '' };
}

const ASKS_FOR_A_KEY = /\b(press|hit)\s+(enter|return|any key|space)\b|\benter to continue\b/i;

function readFooterlessQuestion(lines: string[], screenText: string): { heading: string; unsure: true } | null {
  if (readInputFocus(screenText).kind !== 'popup') return null;
  // A reply marker near the bottom means the conversation is on screen (a quoted "> …" line is not a question).
  if (lines.slice(-15).some((l) => /^\s*[●⎿]/.test(l))) return null;
  let asks = -1;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 15); i--) {
    const t = lines[i].trim();
    if (/^[❯>]\s+\S/.test(t) || CHECKBOX_ROW.test(t) || (ASKS_FOR_A_KEY.test(t) && t.length < 100)) { asks = i; break; }
  }
  if (asks < 0) return null;
  let top = Math.max(0, asks - 40);
  let width = 0;
  for (let i = asks - 1; i >= Math.max(0, asks - 40); i--) {
    const t = lines[i].trim();
    if (PROMPT_BOUNDARY.test(t)) { top = i + 1; width = t.length; break; }
  }
  return { heading: readHeading(lines, top, asks, width) ?? '', unsure: true };
}

/**
 * First line of the prompt's own body: one past the nearest box border above
 * the options, or a 15-line window when the prompt isn't boxed (older CC
 * dialogs, and the hand-written screens in tests).
 */
function findBodyStart(lines: string[], firstOptionLine: number): number {
  const floor = Math.max(0, firstOptionLine - 15);
  for (let i = firstOptionLine - 1; i >= floor; i--) {
    if (PROMPT_BOUNDARY.test(stripAnsi(lines[i]).trim())) return i + 1;
  }
  return floor;
}

/**
 * Extract a title for the menu by examining lines above the first option.
 * TITLE_OVERRIDES are checked against the prompt's own body only (never the
 * full screen text) to prevent stale content from earlier prompts, or ordinary
 * conversation text, from matching — e.g., after answering a trust prompt the
 * word "trust" remains in the terminal buffer and would incorrectly title all
 * subsequent menus.
 */
function extractTitle(
  lines: string[],
  firstOptionLine: number,
  options: string[] = [],
  bodyStart = Math.max(0, firstOptionLine - 10),
  boxed = false,
): string {
  // Option-label overrides win: they don't depend on how far the prompt's body
  // text happens to sit above the menu (see OPTION_TITLE_OVERRIDES).
  for (const option of options) {
    const title = OPTION_TITLE_OVERRIDES[option.trim().toLowerCase()];
    if (title) return title;
  }
  const setTitle = OPTION_SET_TITLE_OVERRIDES[options.map((o) => o.trim().toLowerCase()).sort().join('|')];
  if (setTitle) return setTitle;

  // Never look above the prompt's own box, and never further than 10 lines —
  // unless the box's top rule was actually found (`boxed`): then everything
  // from it down IS the prompt's own text, and a long dialog on a narrow
  // terminal (the bypass warning at 50 columns) pushes its heading well past
  // 10 lines up.
  const searchStart = boxed ? bodyStart : Math.max(bodyStart, firstOptionLine - 10);
  const nearbyText = lines.slice(searchStart, firstOptionLine).join(' ').toLowerCase();

  for (const [keyword, title] of Object.entries(TITLE_OVERRIDES)) {
    if (nearbyText.includes(keyword)) return title;
  }
  for (let i = firstOptionLine - 1; i >= searchStart; i--) {
    const clean = stripAnsi(lines[i]).trim();
    if (!clean) continue;
    if (clean.endsWith('?') || clean.endsWith(':')) {
      return clean.replace(/[:?]$/, '').trim() + (clean.endsWith('?') ? '?' : '');
    }
    if (clean.length >= 3 && clean.length <= 80) return clean;
  }

  return 'Select an Option';
}

/**
 * Extract descriptive text from the prompt's own body — the lines between the
 * box's top edge (`bodyStart`) and the first option. Used to surface contextual
 * info like the resume prompt's session-age and usage-limit trade-off text.
 *
 * The `bodyStart` bound is load-bearing: this used to SKIP box borders and keep
 * walking, so on a resumed session it swallowed the replayed transcript tail and
 * rendered it as the prompt's description (2026-07-26 report — a card whose body
 * read "…❄ Churned for 3m 44s ● API Error: ENOTIMP…" before the real text).
 */
function extractDescription(
  lines: string[],
  firstOptionLine: number,
  title: string,
  bodyStart = Math.max(0, firstOptionLine - 15),
): string | undefined {
  // WHY line breaks (2026-11-01 phone test): every row used to be joined with a space, so the trust
  // card read as one run-on block ("…/Trust two Quick safety check: Is this…"). Claude Code's own
  // paragraphs are kept: a blank row starts a new paragraph — but on a narrow (phone) terminal Claude
  // Code draws NO blank rows (recorded: tests/fixtures/startup-dialogs/*-50x30), so a row also starts
  // a new line when the one before ended a sentence or a label (. ? ! ) :) and it starts with a
  // capital, and a folder path keeps its own line (its wrapped lowercase tail stays with it).
  // Anything else is a wrapped continuation, joined with a space as before. The card draws "\n".
  const descLines: string[] = [];
  let breakNext = false;
  let prev = '';
  let inPath = false;

  for (let i = bodyStart; i < firstOptionLine; i++) {
    const clean = stripAnsi(lines[i]).trim();
    if (!clean) { if (descLines.length) breakNext = true; continue; }
    // Skip side borders and short decorative runs inside the box
    if (/^[─┌┐└┘│╭╮╯╰┬┴├┤┼╔╗╚╝║═━]+$/.test(clean)) continue;
    // Skip the line that became the title (avoid duplication)
    if (clean.replace(/[:?]$/, '').trim() === title.replace(/[:?]$/, '').trim()) continue;
    // Skip footer instructions (e.g., "Enter to confirm - Esc to cancel")
    if (/enter to confirm/i.test(clean)) continue;
    const isPathStart = /^(\/|~\/|[A-Za-z]:\\)/.test(clean);
    const startsCapital = /^[A-Z]/.test(clean);
    let sep = ' ';
    if (breakNext) sep = '\n\n';
    else if (/:$/.test(prev) || isPathStart) sep = '\n';
    else if (inPath) sep = startsCapital ? '\n' : ' ';
    else if (/[.?!):]$/.test(prev) && startsCapital) sep = '\n';
    if (descLines.length) descLines.push(sep);
    descLines.push(clean);
    inPath = isPathStart || (inPath && sep === ' ');
    prev = clean;
    breakNext = false;
  }

  if (descLines.length === 0) return undefined;
  return descLines.join('');
}

/**
 * Turn a parsed menu into clickable buttons: each one types the option's NUMBER.
 *
 * Why not arrow keys — two facts measured against the real CC CLI (2.1.220) on
 * 2026-07-26, both of which break every arrow-based scheme:
 *
 *  1. **Arrows in a write that ends with `\r` are discarded.** CC acts on the
 *     Enter alone, confirming whatever option is currently highlighted. Measured
 *     on the /model menu: cursor at index 1, sending `UP×5 + DOWN×N + \r`
 *     committed index 1 for N = 0,1,2,3. This is the bug Destin reported — every
 *     button on the Resume Session card confirmed option 1 ("Resume from
 *     summary"), which runs /compact, so every option compacted the session. It
 *     is also why the earlier "as-is sends from-summary" report never got fixed.
 *  2. **These menus WRAP, they do not clamp.** `UP×5` on the 3-option resume
 *     prompt moves index 0 → 1, not → 0. So the "anchor to the top by
 *     overshooting UP" trick this function used was wrong on its own terms; the
 *     comment claiming "Ink clamps arrow-up at index 0" was simply false.
 *
 * A bare digit selects AND submits in one byte, with no dependency on where the
 * cursor happens to be — verified on the /model menu, the real Resume Session
 * prompt, and (up to CC 2.1.2xx) the folder-trust prompt. It never sends `\r`,
 * so there is nothing for CC to collapse. `pty-worker.js` routes it down the
 * passthrough path.
 *
 * A menu with NO printed numbers (CC 2.1.281's trust, bypass and MCP dialogs —
 * where a typed digit does nothing at all, fixture `untrusted-digit-ignored`)
 * gets `pick` buttons instead: no fixed keystroke, but the option's index in
 * this exact option set, answered by state/ink-menu-driver.ts one verified
 * arrow at a time. The old fallback here — "DOWN × steps from the cursor seen
 * when the card appeared, then Enter" — was blind: if the cursor had moved
 * since (a click in terminal view, a redraw) it confirmed the WRONG option,
 * and on these dialogs the wrong option can mean trusting a folder.
 */
export function menuToButtons(menu: ParsedMenu): PromptButton[] {
  const signature = menu.signature ?? signatureOf(menu.options);
  return menu.options.map((label, index) => {
    const number = menu.optionNumbers?.[index] ?? null;
    if (number !== null && number >= 1 && number <= 9) {
      return { label, input: String(number) };
    }
    return { label, input: '', pick: { signature, index } };
  });
}

/**
 * Buttons for a KEPT card (its hook socket died while Claude Code's menu may
 * still be live — ToolCard's ExpiredApprovalActions), or null when that is not
 * safe. Ported from PR #278 (2026-07-30 permission-ask-timeout spec §3).
 *
 * Only when EVERY row carries a printed number: a digit picks its row with no
 * dependence on the cursor, while the arrow fallback depends on a cursor
 * position nobody is keeping current for a dead card. Labels always come from
 * THIS parse of the live screen — never matched to the old card by position.
 * AskUserQuestion never rebinds: Claude Code's own UI for it is sequential and
 * multi-select with a free-text row this card does not model. ExitPlanMode
 * never reaches here — PlanApprovalCard keeps answering it by typing.
 */
export function rebindButtons(menu: ParsedMenu | null, toolName: string): PromptButton[] | null {
  if (!menu) return null;
  if (toolName === 'AskUserQuestion' || toolName === 'ExitPlanMode') return null;
  const buttons = menuToButtons(menu);
  if (buttons.some((b) => b.submitInput !== undefined || b.pick !== undefined)) return null;
  return buttons;
}
