// The results a tool call carries when it did not run its course by the person's own choice. Shared so the
// engine's sentences and the chat's reading of them ("stopped", "you said no") cannot drift apart. Every tool
// call needs a result, or the saved history is rejected by providers.
import { AGY_SAID_NO } from './agy-subagent-words';
import { DECLINED_RESULT } from './declined-result';

/** The engine, for a call cut off by Stop. */
export const CANCELED_TOOL_TEXT = 'Canceled: the user interrupted this action.';
/** A specialist the person stopped before it reported. */
export const SPECIALIST_STOPPED_TEXT = 'the specialist was stopped before it could report';

/** Full auto's automatic check, for a call it blocked. The advice after the reason is for the assistant only. */
const CHECK_STOPPED = 'Not run. The automatic check stopped this:';
const CHECK_ADVICE = 'Do not work around it. Find a safer way, or tell the user what you need; if they ask for it in their own words it can run.';
export const checkStoppedResult = (reason: string): string => `${CHECK_STOPPED} ${reason} ${CHECK_ADVICE}`;

/** The check's reason, read back from a saved result; null when the check did not stop it. */
export function checkStopReason(result: string | undefined): string | null {
  if (!result?.startsWith(CHECK_STOPPED)) return null;
  const rest = result.slice(CHECK_STOPPED.length);
  const advice = rest.lastIndexOf(CHECK_ADVICE);
  return (advice < 0 ? rest : rest.slice(0, advice)).trim();
}

export type NotRun = 'stopped' | 'refused' | 'checked';

// Stop: every engine tool's own "Canceled: the user …", the card a stopped turn closes itself, Claude Code's
// words, and a stopped specialist's (which the Task tool wraps in "… failed:").
const STOPPED = new RegExp(`^(?:Canceled: the user (?:interrupted|stopped)\\b|Turn interrupted$|\\[Request interrupted by user|The [^\\n]+? specialist failed(?: to resume)?: ${SPECIALIST_STOPPED_TEXT})`);
// No: our engine's sentence, Claude Code's two (its own menu, and a card answered in YouCoded, which sends no
// message), Antigravity's and an automation's.
const REFUSED = [DECLINED_RESULT.split('.')[0] + '.', 'The user declined comments on this file', "The user doesn't want to proceed with this tool use.", 'Permission denied by PermissionRequest hook', AGY_SAID_NO, 'The person said no.'];

/** Why a failed result is not a failure, or null when it really failed. */
export function notRunKind(error: string | undefined): NotRun | null {
  if (!error) return null;
  if (STOPPED.test(error)) return 'stopped';
  if (checkStopReason(error) !== null) return 'checked';
  return REFUSED.some((words) => error.startsWith(words)) ? 'refused' : null;
}

/** A call to a tool that is not in the chat. The list after it is for the model; the person sees only the first sentence. */
const TOOL_LIST_LEAD = ' Available: ';
export function noSuchToolText(name: string, switchedOff: boolean, available: Iterable<string>): string {
  const said = switchedOff ? `The ${name} tool is switched off for this assistant.` : `Unknown tool ${name}.`;
  return `${said}${TOOL_LIST_LEAD}${[...available].join(', ')}.`;
}

export function withoutToolList(error: string): string {
  const at = /^(Unknown tool |The \S+ tool is switched off)/.test(error) ? error.indexOf(TOOL_LIST_LEAD) : -1;
  return at < 0 ? error : error.slice(0, at);
}
