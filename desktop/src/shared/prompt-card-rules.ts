// prompt-card-rules.ts — which terminal menus become a card, and the timings of showing and dismissing one.
//
// WHY (2026-10-01 one-core R5-4b): these lived in the renderer's usePromptDetector, which read each screen's own copy of the terminal. The
// computer now reads every Claude Code terminal itself (main/session-screens.ts) and publishes the card once, so the rules moved here where
// main and the renderer's remaining startup-dialog check can both use them. Pure.
import { HELD_MESSAGE_TITLE, type ParsedMenu } from './ink-select-parser';
import { readInputFocus } from './cc-input-focus';

/**
 * How long to wait before showing a menu-detected card, giving the hook system time to deliver a PermissionRequest through the named-pipe relay.
 * Hook events typically arrive 100-200ms after the Ink menu renders.
 */
export const PROMPT_DEBOUNCE_MS = 350;

/**
 * Only these setup prompts become cards. Permission prompts (Yes/No/Always Allow) are handled exclusively by the hook system through the permission
 * card; showing them here too causes duplication. This also stops numbered lists in Claude's output that the Ink parser misreads as menus.
 */
const SETUP_PROMPT_TITLES = new Set([
  'Trust This Folder?',
  'Choose a Theme',
  // First-run "Security notes" screen (CC 2.1.300): a one-button "Continue" card; without it a fresh install sat on "Initializing session…" (2026-11-01).
  'Security notes',
  'Select Login Method',
  'Skip Permissions Warning',
  'Resume Session', // Stale session resume — lets user choose summary vs full resume
  'Usage Limit Reached', // /rate-limit-options menu — Upgrade / Stop and wait
  'Enable auto mode?', // CC v2.1.83+ first-run opt-in: 4-option auto-mode confirmation
  'Message Flagged', // Fable 5 model-safeguard fallback — Switch model / Edit prompt and retry
  // Startup dialog when CLAUDE.md imports files outside the cwd. Previously it was mislabeled 'Trust This Folder?' by the stale trust anchor
  // and hijacked the (since removed) full-screen trust takeover; now it gets its own card (2026-07-26).
  'Allow External Imports?',
  // Project MCP-server approval (a folder with .mcp.json), CC 2.1.281.
  'New MCP Server Found',
]);

/**
 * A mid-session dialog the app does not know by name waits longer: ordinary permission, question and plan menus look the same on screen, and their hook
 * event can trail the menu by a few hundred ms under load. Only a dialog no hook claimed for a full second gets a generic card. (Master's popups work,
 * 2026-09-29.)
 */
export const GENERIC_CARD_DEBOUNCE_MS = 1000;

/**
 * The card for a menu, or null to skip it.
 *
 * A known setup prompt keeps its canonical title. While the session is still STARTING (no hook event yet — Claude Code runs none until every startup
 * dialog is answered), any menu that is plainly a live Claude Code dialog (its "Enter to confirm · Esc to cancel" footer under the options) is shown
 * too, titled with the dialog's own heading: a dialog nobody has taught the app about must never again leave a new session on "Initializing
 * session…" (2026-09-24).
 *
 * MID-SESSION the same holds for a dialog that has taken the keyboard — its footer under the options AND Claude Code's message box gone from the
 * screen (shared/cc-input-focus.ts) — so a reply that merely QUOTES a menu never gets a card (2026-09-29: the auto-mode setup offer, a billing notice,
 * compaction menus and the "Switch model?" confirmation opened mid-session with no card, and a chat send was swallowed by them). Those `generic` cards
 * wait longer (GENERIC_CARD_DEBOUNCE_MS) and yield to any permission card, because ordinary permission, question and plan menus look the same on
 * screen and belong to the hook system's cards.
 */
export function cardTitleFor(menu: ParsedMenu, starting: boolean, screen: string): { title: string; generic: boolean } | null {
  if (SETUP_PROMPT_TITLES.has(menu.title)) return { title: menu.title, generic: false };
  // WHY (Destin, 2026-12-04): Claude Code holds a message another session sent when the two run in different permission
  // modes, and asks with an UNNUMBERED, footerless dialog — exactly the "loose" shape refused mid-session below, so the
  // chat showed nothing and the session sat waiting. It is named by its own option label (ink-select-parser), and still
  // only carded while it really holds the keyboard (message box gone), so a reply quoting it never gets buttons.
  if (menu.title === HELD_MESSAGE_TITLE && readInputFocus(screen).kind === 'popup') return { title: menu.title, generic: false };
  // WHY the footer is not required once the message box is gone (2026-10-02, one-core sync-fix1): the real "Switch model?" pop-up, captured from Claude Code
  // 2.1.287 (tests/fixtures/popup-corpus/switch-model-confirm.json), has NO "Enter to confirm · Esc to cancel" footer, so it never got a card. What marks it
  // a live dialog is the shape the pop-up reader already measures: Claude Code's message box is not on screen, and a numbered menu is. A reply that merely
  // QUOTES a menu leaves the box in place, so it still gets no card. (Mid-session only: while a session is still starting, only a footered dialog counts.)
  const boxGone = readInputFocus(screen).kind === 'popup';
  const popupHoldsKeyboard = !starting && boxGone;
  // WHY (Destin, 2026-11-09 final review F-2, "terminal as an absolute last resort"): while a session is STARTING, a menu with no footer still gets a
  // card when Claude Code's message box is off the screen, the same shape-not-name proof used mid-session. A first-run screen Claude Code adds or
  // rewords then gets buttons instead of "answer it in terminal view". Mid-session an unnumbered footerless menu (menu.loose) stays card-less, as before.
  // Only the unnumbered kind (menu.loose), which has passed the reader's extra proofs. A NUMBERED footerless menu at startup keeps the old answer (no
  // card; the loading cover then offers terminal view): a numbered list quoted in a replayed conversation looks exactly like one (review, 2026-11-10).
  const startupMenu = starting && boxGone && menu.loose === true;
  if (menu.loose && !starting) return null;
  if (!menu.dialog && !popupHoldsKeyboard && !startupMenu) return null;
  // Belt and braces: parseInkSelect already refuses a menu with the message box under it (its last ❯ is then the input row), so a quoted menu in a reply
  // never parses today; this keeps that true if the parser ever loosens.
  if (!starting && !popupHoldsKeyboard) return null;
  const heading = (menu.heading ?? '').replace(/:\s*$/, '').trim();
  // A pop-up taller than the screen loses its heading off the top; the "heading" read is then a body row (a diff line like "36 +ROW 35"), which is no
  // title. Name it plainly instead.
  const readable = (t: string) => /[A-Za-z]{3,}/.test(t) && !/^\d+\s*[+-]/.test(t);
  const title = [heading, menu.title].find((t) => t && readable(t)) ?? 'Claude Code is asking';
  return { title, generic: !starting };
}

/**
 * The words a card shows under its title: the dialog's own text, except for the held-message dialog, whose text is
 * a socket path, a process id and rows of dashes (2026-12-04). That one says who sent it and what it says, from the
 * dialog's own lines: the sender's name ("peer claims name: X", which can wrap onto the next line) and the "│ " body
 * rows Claude Code shows, ending with its "…[N lines, M chars total …]" note when it shortened the message.
 */
export function cardDescriptionFor(menu: ParsedMenu, title: string, peerTitle?: (code: string) => string | undefined): string | undefined {
  if (title !== HELD_MESSAGE_TITLE || !menu.promptLines) return menu.description;
  const flat = menu.promptLines.map((l) => l.trim()).join(' ').replace(/\s+/g, ' ');
  const name = /peer claims name:\s*([^)]+?)\s*\)/.exec(flat)?.[1];
  const body: string[] = [];
  let shortened = false;
  for (const line of menu.promptLines) {
    const m = /^\s*│ ?(.*)$/.exec(line);
    if (!m) continue;
    if (/^…\[\d+ lines?, [\d,]+ chars total/.test(m[1].trim())) { shortened = true; continue; }
    body.push(m[1].trimEnd());
  }
  // Your title for the sender when it is open in YouCoded (deck cc-workflows-messaging A-7); else Claude Code's code.
  const who = name ? `Your session "${peerTitle?.(name) ?? name}"` : 'Another of your sessions';
  const parts = [
    `${who} sent Claude a message. Claude Code held it because the two sessions use different permission settings.`,
  ];
  if (body.length) parts.push(body.join('\n') + (shortened ? '\n…(shortened here; Deliver sends the whole message)' : ''));
  return parts.join('\n\n');
}

/**
 * After a permission response clears the last live ask, suppress menu detection for this long. Prevents the PTY briefly redrawing the Ink menu while
 * Claude processes the response from being read as a "new" menu once the guard is cleared.
 */
export const POST_PERMISSION_COOLDOWN_MS = 800;

/** How long a menu must be absent before it counts as gone. Prevents a brief screen flicker (clear -> redraw) from resetting duplicate detection. */
export const DISMISS_DEBOUNCE_MS = 600;

/**
 * How long an ANSWERED card's identical dialog must stay on screen before it is treated as a new question and given a fresh card. Longer than a
 * digit answer's menu takes to leave, so a normal answer never re-shows.
 */
export const REISSUE_MS = 1000;
