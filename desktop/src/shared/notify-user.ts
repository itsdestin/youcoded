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
export const NOTIFY_LABEL_MAX = 24;

/** Fixed words for the red kind (deck e1-Q-4: "Red, labelled Needs your answer"), so red always reads the same. */
export const NEEDS_ANSWER_LABEL = 'Needs your answer';

/** `needsAnswer` = the assistant said it cannot go on. Whether the light is really RED is the app's decision: only once everything stopped. */
export interface NotifyFields { label: string; message: string; needsAnswer: boolean }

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
