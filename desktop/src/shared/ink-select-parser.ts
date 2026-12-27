import { readInputFocus } from './cc-input-focus';

const ANSI_ESCAPE = /\u001b\[[0-9;]*[a-zA-Z]/g;

// Title of CC's folder-trust prompt (an ordinary prompt card).
export const TRUST_PROMPT_TITLE = 'Trust This Folder?';
export const LOGIN_TITLE = 'Select Login Method';
/** Questions Claude Code asks before a chat starts. While one is up nothing is being written, so a move of the chat does not wait on it (session-record busy). */
export const START_QUESTION_TITLES: ReadonlySet<string> = new Set([TRUST_PROMPT_TITLE, 'Security notes', 'Allow External Imports?', 'New MCP Server Found',
  'Choose a Theme', 'Select Login Method', 'Skip Permissions Warning', 'Resume Session']);
/** Claude Code's "Held message from another session" dialog (see OPTION_TITLE_OVERRIDES). */
export const HELD_MESSAGE_TITLE = 'Message from another session';

// Each key is a bare substring match against the ~10 lines ABOVE the menu, which include conversation text. So keys must be
// phrases ordinary conversation cannot plausibly contain: never a single common word.
const TITLE_OVERRIDES: Record<string, string> = {
  // Folder trust, anchored on the "Quick safety check:" opener. Not 'files you trust': that sentence now belongs to the
  // external-imports dialog below.
  'quick safety check': TRUST_PROMPT_TITLE,
  // Same dialog, second anchor, closer to the options and inside extractTitle's lookback.
  'execute files here': TRUST_PROMPT_TITLE,
  // External CLAUDE.md imports; anchored on its body, else the generic heuristic titles it "security risks".
  'imports files outside the current working directory': 'Allow External Imports?',
  // Model-safeguard fallback prompt; the phrase is in every wording variant.
  'safeguards flagged this message': 'Message Flagged',
  // Theme select, anchored on its heading: 'dark mode' would match ordinary chat.
  'text style that looks best': 'Choose a Theme',
  // Login select, anchored on its heading.
  'select login method': LOGIN_TITLE,
  'dangerously-skip-permissions': 'Skip Permissions Warning',
  'skip all permission': 'Skip Permissions Warning',
  // The bypass warning's own heading.
  'running in bypass permissions mode': 'Skip Permissions Warning',
  // Project MCP-server approval (.mcp.json); otherwise titled "more in the MCP documentation."
  'mcp servers may execute code': 'New MCP Server Found',
  // Resume of a stale or large session
  'resuming from a summary': 'Resume Session',
  // Usage-limit prompt; "limit to reset" is unique to option 1.
  'limit to reset': 'Usage Limit Reached',
  // Auto-mode opt-in, anchored on body text: its wrapped lines can be short enough for extractTitle to return one as the title.
  'auto mode lets claude': 'Enable auto mode?',
};

// Overrides keyed on an OPTION LABEL: body text can fall out of extractTitle's 10-line lookback when a dialog grows lines.
// Exact whole-label matches only; a substring would collide as easily as a single common word.
const OPTION_TITLE_OVERRIDES: Record<string, string> = {
  // In both the old and newer trust dialogs.
  'yes, i trust this folder': TRUST_PROMPT_TITLE,
  // Claude Code holds a message from a session in another permission mode behind an unnumbered, footerless dialog, named by
  // its own option (fixture popup-corpus/held-peer-message.json).
  'deliver this message to claude': HELD_MESSAGE_TITLE,
};

// Keyed on the WHOLE option set (sorted, lower-cased, '|'-joined), for dialogs whose single labels are too generic. The
// bypass warning's heading can fall outside the title lookback on a narrow terminal.
const OPTION_SET_TITLE_OVERRIDES: Record<string, string> = {
  'no, exit|yes, i accept': 'Skip Permissions Warning',
};

export interface ParsedMenu {
  id: string;
  title: string;
  options: string[];
  selectedIndex: number;
  description?: string; // Contextual text above the menu (e.g., resume trade-off explanation)
  /** The number CC prints before each option, index-aligned with `options`. Typing the digit is the only cursor-independent
   *  way to pick (menuToButtons). */
  optionNumbers?: (number | null)[];
  /** Every line of the prompt's own box above the options (a long Bash command wraps to many); kept-card-binding.ts binds on it. */
  promptLines?: string[];
  /** The prompt box's first line, wrapped rows joined: the dialog's real heading. */
  heading?: string;
  /** Claude Code's dialog footer is under the options: a live dialog, not a look-alike list. */
  dialog?: boolean;
  /** Unnumbered menu read WITHOUT the footer. Only a starting session may show it as a card, and only when Claude Code's
   *  message box is off screen (prompt-card-rules.ts cardTitleFor). */
  loose?: boolean;
  /** Identity of the option set (not the cursor); re-checked before every keystroke of a navigated answer. */
  signature?: string;
}

/** How far above the options the prompt's box top is searched for. */
const PROMPT_SCAN_LINES = 120;

export interface PromptButton {
  label: string;
  input: string;
  /** A second pty write after `input` with a gap (state/prompt-input.ts). This parser never sets it; Android's detector does. */
  submitInput?: string;
  /** Answer by VERIFIED navigation, for menus with no printed numbers: ink-menu-driver.ts moves one arrow per write, confirms
   *  each on screen, and sends Enter only when the cursor sits on exactly this label. */
  pick?: { signature: string; index: number };
}

/** Claude Code's dialog footer (measured; tests/fixtures/startup-dialogs/). */
const DIALOG_FOOTER = /(enter to confirm|esc to (cancel|exit|reject)|space to select)/i;

/** A multi-select checkbox row; needs Space plus a confirm row, so such a dialog never becomes buttons. */
const CHECKBOX_ROW = /^\[[ ✔✓x×]\]\s/;

/** A rule or box edge: the top of CC's prompt box. `│` is absent on purpose (a side border). */
// The fullscreen renderer tops a pop-up with a ▔ edge that can carry a label; missing it lets the title reader climb into
// the conversation above.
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

  // First-run screens (theme picker, security notes) match none of the shapes below. Each reader returns null when unsure.
  const firstRun = parseThemePicker(lines) ?? parseSecurityNotes(lines);
  if (firstRun) return firstRun;

  let selectorIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^\s*[❯>]/.test(lines[i])) { selectorIdx = i; break; }
  }
  if (selectorIdx < 0) return null;

  const selectorLine = lines[selectorIdx];
  const selectedText = stripNumbering(selectorLine.replace(/^\s*[❯>]\s*/, '').trim());
  if (!selectedText) return null;

  // Some dialogs have no numbers, which the numbered walk cannot see: they get their own, stricter reader.
  if (numberOf(selectorLine.replace(/^\s*[❯>]\s*/, '').trim()) === null) {
    return parseUnnumbered(lines, selectorIdx);
  }

  // Siblings are found by the indentation of the text AFTER the ❯ (other rows have spaces where it sits).
  const afterSelector = selectorLine.replace(/^\s*[❯>]/, ' ');
  const referenceIndent = indentOf(afterSelector);
  // The TRUE column (whitespace before ❯ kept): the fullscreen renderer indents 3, outside isOptionLine's ±2 of
  // `referenceIndent`. Siblings may match either.
  const trueIndent = indentOf(selectorLine.replace(/[❯>]/, ' '));
  const isSibling = (line: string) => isOptionLine(line, referenceIndent) || isOptionLine(line, trueIndent);

  const options: string[] = [];
  // Index-aligned with `options` — the digit CC printed for each one.
  const optionNumbers: (number | null)[] = [];
  let selectedIndex = 0;

  // A wrapped long label continues on deeper-indented, unnumbered lines. Treating one as the end of the menu would cut the
  // label and lose every option after it.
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
  // Re-read the number from the raw line; the label is already stripped.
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

  // The prompt's body starts under its box's top rule; above it is unrelated session output, which must not become the
  // description or match TITLE_OVERRIDES.
  const bodyStart = findBodyStart(lines, firstOptionLine);

  // Extract title from the prompt's own body lines
  const title = extractTitle(lines, firstOptionLine, options, bodyStart);

  const id = 'menu_' + options.map((o) => o.slice(0, 10)).join('_')
    .toLowerCase().replace(/[^a-z0-9_]/g, '');

  // e.g. the resume prompt's session age and usage warning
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
 * Claude Code's theme picker (first run and /theme): unnumbered, "❯ ✔ Dark mode" where ✔ marks the current theme.
 * Returns null unless certain: heading directly above, 3+ rows with dark and light modes, no wrapped last row, cursor not
 * on "New custom theme…", and no message box under the list (that would be a quoted menu).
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
  // "New custom theme…" opens a naming flow, so it is not a button.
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
 * The first-run "Security notes:" screen. No options: Enter is the only answer, so it reads as a one-option "Continue".
 * Needs the heading and "Press Enter to continue" as the last thing on screen.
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
  // Rows, not blank-separated blocks: newer CC draws no blank row between notes. A numbered row starts a note; rows after it
  // are its sub-line; "Learn more" plus its URL is its own line.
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
      // The real right edge sits 1-2 columns inside the rule, so width maths cannot call some wraps. In that band only, a
      // lower-case row under one not ending a sentence is the same label (CC's options start with a capital).
      if (wrap === 'ambiguous' && /^[a-z]/.test(raw.trim()) && !/[.!?:)]$/.test(prev.lastRow.trim())) wrap = 'yes';
      if (wrap === 'ambiguous') return null;
      if (wrap === 'yes') { prev.text += ' ' + text; prev.lastRow = raw; last = i; continue; }
    }
    rows.push({ text, lastRow: raw, cursor: isCursor });
    last = i;
  }

  const options = rows.map((r) => r.text);
  const selectedIndex = rows.findIndex((r) => r.cursor);
  if (options.length < 2 || selectedIndex < 0) return null;
  if (options.some((o) => o.length > 200)) return null;
  if (options.some((o) => CHECKBOX_ROW.test(o))) return null;
  // A footerless menu is still read, so a new first-run screen does not leave the chat starting forever. Two extra proofs:
  // it sits at the bottom (at most 6 non-empty rows under it), and no option reads like a long sentence.
  const dialog = hasFooterBelow(lines, last);
  if (!dialog) {
    let below = 0;
    for (let i = last + 1; i < lines.length; i++) if (stripAnsi(lines[i]).trim()) below++;
    if (below > 6) return null;
    if (options.some((o) => o.length > 90 && /\.$/.test(o))) return null;
    // Ordinary terminal text can pass the above, so also refuse:
    //  - Claude Code's message box on screen (a multi-line draft, not a menu);
    //  - options straight under the rule with no heading (a quoted message);
    //  - a reply marker (● or ⎿) under the options (the conversation is on screen).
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
 * Is a dialog showing now, whatever its options look like? The startup safety net for dialogs this parser cannot turn into
 * buttons. Returns its heading or null.
 * `unsure`: no footer and no message box, but the last rows look like a question. Also briefly true while CC is drawing, so
 * the caller shows it only once the screen stops changing (usePromptDetector).
 */
export function readStartupDialog(screenText: string): { heading: string; unsure?: boolean } | null {
  const lines = stripAnsi(screenText).split('\n');
  // Drop trailing blank rows: the footer is near the last NON-empty one.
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

/** `row` is visibly the rest of the sentence above it: it starts like no new line does (lower case, or a "/command"). */
function isTail(above: string, row: string): boolean {
  return /^[a-z/]/.test(row) && runsOn(above);
}

/** Is the row above unfinished? A blank row or a box edge ends a sentence too. */
function runsOn(above: string): boolean {
  const t = stripAnsi(above).trim();
  return t !== '' && !PROMPT_BOUNDARY.test(t) && !/[.?!:)]$/.test(t);
}

/**
 * A title from the lines above the first option. TITLE_OVERRIDES are matched against the prompt's own body only, never the
 * whole screen: stale or conversation text would title every later menu.
 */
function extractTitle(
  lines: string[],
  firstOptionLine: number,
  options: string[] = [],
  bodyStart = Math.max(0, firstOptionLine - 10),
  boxed = false,
): string {
  // Option-label overrides win: they do not depend on how far up the body text sits.
  for (const option of options) {
    const title = OPTION_TITLE_OVERRIDES[option.trim().toLowerCase()];
    if (title) return title;
  }
  const setTitle = OPTION_SET_TITLE_OVERRIDES[options.map((o) => o.trim().toLowerCase()).sort().join('|')];
  if (setTitle) return setTitle;

  // Never look above the prompt's box, nor more than 10 lines up unless the box's top rule was found: a long dialog on a
  // narrow terminal pushes its heading further.
  const searchStart = boxed ? bodyStart : Math.max(bodyStart, firstOptionLine - 10);
  const nearbyText = lines.slice(searchStart, firstOptionLine).join(' ').toLowerCase();

  for (const [keyword, title] of Object.entries(TITLE_OVERRIDES)) {
    if (nearbyText.includes(keyword)) return title;
  }
  for (let i = firstOptionLine - 1; i >= searchStart; i--) {
    let clean = stripAnsi(lines[i]).trim();
    if (!clean) continue;
    if (clean.endsWith('?') || clean.endsWith(':')) {
      return clean.replace(/[:?]$/, '').trim() + (clean.endsWith('?') ? '?' : '');
    }
    // WHY not a wrapped tail: a paragraph's last row is short too ("/autocompact."), and naming the card by it takes the words out of the body
    if (i > searchStart && isTail(lines[i - 1], clean)) {
      do clean = stripAnsi(lines[--i]).trim(); while (i > searchStart && runsOn(lines[i - 1]));
    }
    if (clean.length >= 3 && clean.length <= 80) return clean;
  }

  return 'Select an Option';
}

/**
 * The body rows, trimmed, with Claude Code's quoted block (rows starting "│ ", how 2.1.353+ draws a long folder path)
 * joined back into one. A row as wide as the block was cut mid-word; otherwise it broke at a space, or before a slash.
 */
function joinQuotedRuns(lines: string[], from: number, to: number): string[] {
  const rows: string[] = [];
  // The block is drawn inside the dialog's rule, four columns narrower than it.
  const rule = Math.max(0, ...lines.slice(0, to).map((l) => stripAnsi(l).trim()).filter((l) => /^─+$/.test(l)).map((l) => l.length));
  const width = rule > 4 ? rule - 4 : Infinity;
  let prevQuoted: string | null = null;
  for (let i = from; i < to; i++) {
    const clean = stripAnsi(lines[i]).trim();
    const quoted = clean.startsWith('│ ') && !clean.endsWith('│') ? clean.slice(2) : null;
    if (quoted === null) rows.push(clean);
    else if (prevQuoted === null) rows.push(quoted);
    else rows[rows.length - 1] += (prevQuoted.length >= width || /^[\\/]/.test(quoted) ? '' : ' ') + quoted;
    prevQuoted = quoted;
  }
  return rows;
}

/**
 * Descriptive text between the box's top edge (`bodyStart`) and the first option. The bound is load-bearing: walking past
 * box borders puts the replayed transcript into the description.
 */
function extractDescription(
  lines: string[],
  firstOptionLine: number,
  title: string,
  bodyStart = Math.max(0, firstOptionLine - 15),
): string | undefined {
  // Keep CC's paragraphs. A blank row starts one; narrow terminals draw no blank rows, so a capitalised row after a sentence
  // or label end also does, and a folder path keeps its own line. Anything else is a wrap, joined with a space.
  const descLines: string[] = [];
  let breakNext = false;
  let prev = '';
  let inPath = false;

  const body = joinQuotedRuns(lines, bodyStart, firstOptionLine);
  for (const [i, clean] of body.entries()) {
    if (!clean) { if (descLines.length) breakNext = true; continue; }
    // Skip side borders and short decorative runs inside the box
    if (/^[─┌┐└┘│╭╮╯╰┬┴├┤┼╔╗╚╝║═━]+$/.test(clean)) continue;
    const wrapped = !breakNext && i > 0 && isTail(body[i - 1], clean);
    // Skip the line that became the title (avoid duplication), never the tail of a sentence that began above it.
    // Any capitals: CC writes "Trust this folder?" under the app's title "Trust This Folder?".
    if (!wrapped && clean.replace(/[:?]$/, '').trim().toLowerCase() === title.replace(/[:?]$/, '').trim().toLowerCase()) continue;
    // Skip footer instructions (e.g., "Enter to confirm - Esc to cancel")
    if (/enter to confirm/i.test(clean)) continue;
    // A slash command that wrapped onto its own row is a word of the sentence, not a folder
    const isPathStart = /^(\/|~\/|[A-Za-z]:\\)/.test(clean) && !(wrapped && /^\/[a-z][a-z-]*(?![\w\/-])/.test(clean));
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
 * A parsed menu as buttons; each types the option's NUMBER.
 *
 * Not arrow keys (measured on the real CLI): arrows in a write ending with `\r` are discarded, so the highlighted option
 * is confirmed; and menus WRAP rather than clamp, so "UP×5 to reach the top" lands elsewhere.
 * A bare digit selects AND submits in one byte, wherever the cursor is, with no `\r`.
 *
 * A menu with NO printed numbers ignores digits and gets `pick` buttons, answered by state/ink-menu-driver.ts one verified
 * arrow at a time. A blind "DOWN × n, Enter" could confirm the wrong option, which can mean trusting a folder.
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
 * Buttons for a KEPT card (hook socket died, CC's menu may still be live), or null when unsafe: only when EVERY row has a
 * number, since a dead card's cursor position is unknown. Labels come from THIS parse of the screen. AskUserQuestion never
 * rebinds (sequential, multi-select, free text); ExitPlanMode answers by typing (PlanApprovalCard).
 */
export function rebindButtons(menu: ParsedMenu | null, toolName: string): PromptButton[] | null {
  if (!menu) return null;
  if (toolName === 'AskUserQuestion' || toolName === 'ExitPlanMode') return null;
  const buttons = menuToButtons(menu);
  if (buttons.some((b) => b.submitInput !== undefined || b.pick !== undefined)) return null;
  return buttons;
}
