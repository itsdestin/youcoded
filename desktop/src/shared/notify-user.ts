// Shared vocabulary for "Notify user" (card #232): the assistant telling the person something specific, a finished piece, a
// checkpoint, or a question it cannot go on without. Same surfaces as send-user-link.ts: the native harness tool, a second tool on the
// per-session `youcoded` MCP server (Claude Code, Antigravity), and the renderer (the chat's outline and tab, the list's label).
//
// The APP still announces the end of every reply by itself ("Response ready", main/reply-attention.ts). A notification only makes that
// more specific, or comes earlier, so a model that forgets this tool costs the person nothing.
import { CLAUDE_CODE_MCP_SERVER_ID } from './send-user-link';

export const NOTIFY_USER_TOOL = 'NotifyUser';

/** The name Claude Code composes for the MCP copy. Matched EXACTLY, never as a `mcp__*__NotifyUser` wildcard: a marketplace server could
 *  name a tool `NotifyUser` and would otherwise light up official-looking notifications. */
export const CLAUDE_CODE_NOTIFY_TOOL = `mcp__${CLAUDE_CODE_MCP_SERVER_ID}__${NOTIFY_USER_TOOL}`;

export function isNotifyUserToolName(name: string): boolean {
  return name === NOTIFY_USER_TOOL || name === CLAUDE_CODE_NOTIFY_TOOL;
}

/** The session list's status pill holds about three words; anything longer is cut with an ellipsis rather than stretching the row. */
const NOTIFY_LABEL_MAX = 24;

/** Fixed words for the red kind (deck e1-Q-4: "Red, labelled Needs your answer"), so red always reads the same. */
export const NEEDS_ANSWER_LABEL = 'Needs your answer';

/** `needsAnswer` = the assistant said it cannot go on. Whether the light is really RED is the app's decision: only once everything stopped. */
export interface NotifyFields { label: string; message: string; needsAnswer: boolean }

/** A call without a label is refused by the tool, so it notifies nobody. */
export function hasNotifyLabel(input: Record<string, unknown> | undefined): boolean {
  return typeof input?.label === 'string' && input.label.trim() !== '';
}

/** The fields out of a tool call's input, tolerant of a malformed call (a model that omitted one still gets a readable card). */
export function notifyFieldsOf(input: Record<string, unknown> | undefined): NotifyFields {
  const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const needsAnswer = input?.needs_answer === true;
  return { label: needsAnswer ? NEEDS_ANSWER_LABEL : text(input?.label) || 'Ready for you', message: text(input?.message), needsAnswer };
}

/** The label as the status pill shows it. */
export function shortNotifyLabel(label: string): string {
  return label.length <= NOTIFY_LABEL_MAX ? label : `${label.slice(0, NOTIFY_LABEL_MAX - 1).trimEnd()}…`;
}

// ── What the assistant is told. The same words in every kind of session. ──

export const NOTIFY_USER_DESCRIPTION = [
  'Notify the user with a short label of your own. It shows on this conversation in their list, where they may be looking at another one, and at the top of your reply.',
  'Use it when something is worth coming back for: a result or draft is ready, a checkpoint they could steer from while you keep working, or a finished job you can name better than the app can.',
  'The app itself tells them when you finish, so skip this for quick answers, routine progress, and pauses where you only wait for your own helpers or background work.',
  'It sits beside your reply, so never repeat what the reply says.',
].join(' ');
export const NOTIFY_LABEL_DESCRIPTION = `Two or three words, such as Draft ready or Tests passing. At most ${NOTIFY_LABEL_MAX} characters.`;
export const NOTIFY_MESSAGE_DESCRIPTION = 'Optional. One short sentence: what to look at or decide.';
export const NOTIFY_ANSWER_DESCRIPTION = 'Rare. True only when you are stopping and nothing at all can move forward until the user answers. Leave it out for an optional question, an offer to do more, or when other work can continue.';

/** The sentence in the main instructions. WHY one is needed: measured 2026-10-26, a model that only had the tool's description did not call it.
 *  WHY no quotes, apostrophes or braces: Claude Code gets it on a command line, which Windows re-joins. */
export const NOTIFY_INSTRUCTION = 'The user may be in another conversation while you work. When you reach something worth coming back for, a finished result, a checkpoint they could steer from, or a question you cannot go on without, call the NotifyUser tool with a two or three word label. '
  + 'If they asked to hear about a step, call it right after that step, before you go on. Skip it for quick answers and while you only wait for background work.';

export function notifyReply(label: string): string {
  return label.trim().length > NOTIFY_LABEL_MAX
    ? `Notified the user. The label was cut to ${NOTIFY_LABEL_MAX} characters in their list; keep labels to two or three words.`
    : 'Notified the user.';
}
