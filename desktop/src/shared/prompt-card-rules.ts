// Which terminal menus become a card, and the timings of showing and dismissing one. Used by main (session-screens.ts)
// and the renderer's startup-dialog check. Pure.
import { HELD_MESSAGE_TITLE, type ParsedMenu } from './ink-select-parser';
import { readInputFocus } from './cc-input-focus';

/** Wait before showing a menu card, so the hook system's PermissionRequest (100–200ms behind the menu) can arrive. */
export const PROMPT_DEBOUNCE_MS = 350;

/** Only these setup prompts become cards. Permission prompts belong to the hook system's card (showing both
 *  duplicates), and numbered lists in output can parse as menus. */
const SETUP_PROMPT_TITLES = new Set([
  'Trust This Folder?',
  'Choose a Theme',
  // First-run "Security notes": without its "Continue" card a fresh install sits on "Initializing session…".
  'Security notes',
  'Select Login Method',
  'Skip Permissions Warning',
  'Resume Session', // Stale session resume — lets user choose summary vs full resume
  'Usage Limit Reached', // /rate-limit-options menu — Upgrade / Stop and wait
  'Enable auto mode?', // CC v2.1.83+ first-run opt-in: 4-option auto-mode confirmation
  'Message Flagged', // Fable 5 model-safeguard fallback — Switch model / Edit prompt and retry
  // CLAUDE.md importing files outside the cwd.
  'Allow External Imports?',
  // Project MCP-server approval (a folder with .mcp.json).
  'New MCP Server Found',
]);

/**
/** An unnamed mid-session dialog waits longer: permission, question and plan menus look the same and their hook
 *  event can trail by a few hundred ms. */
export const GENERIC_CARD_DEBOUNCE_MS = 1000;

/**
/**
 * The card for a menu, or null to skip it.
 * A known setup prompt keeps its title. While STARTING (no hooks run until startup dialogs are answered), any live
 * dialog (its footer under the options) gets one, titled with its own heading. MID-SESSION the same holds for a
 * dialog that has taken the keyboard (footer present and message box gone), so a quoted menu never gets a card.
 * Those `generic` cards wait GENERIC_CARD_DEBOUNCE_MS and yield to any permission card.
 */
export function cardTitleFor(menu: ParsedMenu, starting: boolean, screen: string): { title: string; generic: boolean } | null {
  if (SETUP_PROMPT_TITLES.has(menu.title)) return { title: menu.title, generic: false };
  // Claude Code holds a message another session sent (differing permission modes) behind an UNNUMBERED, footerless
  // dialog that the loose-menu rule would refuse; name it by its option label, only while it holds the keyboard.
  if (menu.title === HELD_MESSAGE_TITLE && readInputFocus(screen).kind === 'popup') return { title: menu.title, generic: false };
  // No footer required once the message box is gone: the "Switch model?" pop-up has none. A quoted menu leaves the
  // box in place. (Mid-session only; at startup only a footered dialog counts.)
  const boxGone = readInputFocus(screen).kind === 'popup';
  const popupHoldsKeyboard = !starting && boxGone;
  // While STARTING, a footerless unnumbered menu (menu.loose) with the box gone still gets a card, so a new or
  // reworded first-run screen gets buttons. A NUMBERED footerless one does not: a replayed conversation's numbered
  // list looks exactly like it.
  const startupMenu = starting && boxGone && menu.loose === true;
  if (menu.loose && !starting) return null;
  if (!menu.dialog && !popupHoldsKeyboard && !startupMenu) return null;
  // parseInkSelect already refuses a menu with the message box under it; this keeps that true if it loosens.
  if (!starting && !popupHoldsKeyboard) return null;
  const heading = (menu.heading ?? '').replace(/:\s*$/, '').trim();
  // A pop-up taller than the screen loses its heading off the top, leaving a body row (e.g. a diff line).
  const readable = (t: string) => /[A-Za-z]{3,}/.test(t) && !/^\d+\s*[+-]/.test(t);
  const title = [heading, menu.title].find((t) => t && readable(t)) ?? 'Claude Code is asking';
  return { title, generic: !starting };
}

/**
 * The words under a card's title: the dialog's own text, except the held-message dialog (socket path, pid, dashes),
 * which says who sent it ("peer claims name: X", may wrap) and the "│ " body rows.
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
  // Your title for the sender when it is open in YouCoded, else Claude Code's code.
  const who = name ? `Your session "${peerTitle?.(name) ?? name}"` : 'Another of your sessions';
  const parts = [
    `${who} sent Claude a message. Claude Code held it because the two sessions use different permission settings.`,
  ];
  if (body.length) parts.push(body.join('\n') + (shortened ? '\n…(shortened here; Deliver sends the whole message)' : ''));
  return parts.join('\n\n');
}

/** Suppress menu detection this long after the last live ask clears: the PTY may briefly redraw the old menu. */
export const POST_PERMISSION_COOLDOWN_MS = 800;

/** How long a menu must be absent before it counts as gone (a redraw flicker must not reset duplicate detection). */
export const DISMISS_DEBOUNCE_MS = 600;

/** How long an ANSWERED card's identical dialog must stay before it counts as a new question. Longer than a digit
 *  answer's menu takes to leave. */
export const REISSUE_MS = 1000;
