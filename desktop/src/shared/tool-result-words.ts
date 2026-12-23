// The results a tool call carries when it did not run its course by the person's own choice. Shared so the
// engine's sentences and the chat's reading of them ("stopped", "you said no") cannot drift apart. Every tool
// call needs a result, or the saved history is rejected by providers.
import { AGY_SAID_NO } from './agy-subagent-words';

/** The engine, for a call cut off by Stop. */
export const CANCELED_TOOL_TEXT = 'Canceled: the user interrupted this action.';
/** The engine, when the person pressed No. */
export const DECLINED_TOOL_TEXT = 'The user declined this action. Ask what they would like instead, or try a different approach.';
/** A specialist the person stopped before it reported. */
export const SPECIALIST_STOPPED_TEXT = 'the specialist was stopped before it could report';

export type NotRun = 'stopped' | 'refused';

// Stop: every engine tool's own "Canceled: the user …", the card a stopped turn closes itself, Claude Code's
// words, and a stopped specialist's (which the Task tool wraps in "… failed:").
const STOPPED = new RegExp(`^(?:Canceled: the user (?:interrupted|stopped)\\b|Turn interrupted$|\\[Request interrupted by user|The [^\\n]+? specialist failed(?: to resume)?: ${SPECIALIST_STOPPED_TEXT})`);
// No: our engine's sentence, Claude Code's two (its own menu, and a card answered in YouCoded, which sends no
// message), Antigravity's and an automation's.
const REFUSED = [DECLINED_TOOL_TEXT.split('.')[0] + '.', "The user doesn't want to proceed with this tool use.", 'Permission denied by PermissionRequest hook', AGY_SAID_NO, 'The person said no.'];

/** Why a failed result is not a failure, or null when it really failed. */
export function notRunKind(error: string | undefined): NotRun | null {
  if (!error) return null;
  if (STOPPED.test(error)) return 'stopped';
  return REFUSED.some((words) => error.startsWith(words)) ? 'refused' : null;
}
