// agy's tools by NAME in the tool cards' vocabulary: agy files most under `other` and MCP ones under `execute`, so `kind` alone
// misdraws them. "not recorded" = from a name or documented fields only.
import { isRecord, type AcpToolCallFields } from './acp-types';
import { QUESTION_TOOL, questionsFromCall } from './questions';

export interface ToolShape { toolName: string; toolInput: Record<string, unknown> }

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** agy's own arguments for a call (it sends `rawInput` and a copy in `args`). */
export function rawInputOf(call: AcpToolCallFields): Record<string, unknown> {
  return isRecord(call.rawInput) ? call.rawInput : isRecord(call.args) ? call.args : {};
}

/** Housekeeping that does not change WHAT is done. A deny-list, so a new argument is shown, never hidden. */
const HOUSEKEEPING: Record<string, readonly string[]> = {
  run_command: ['WaitMsBeforeAsync', 'NotificationTimeoutSeconds', 'IsDaemon'],
  write_file: ['ArtifactMetadata'],
};

/** Arguments the card has no place for, listed as `otherArguments`. */
function leftOver(call: AcpToolCallFields, used: readonly string[]): Record<string, unknown> {
  const quiet = new Set([...used, 'toolSummary', ...(call.name && Object.hasOwn(HOUSEKEEPING, call.name) ? HOUSEKEEPING[call.name] : [])]);
  const raw = rawInputOf(call);
  // Only `Overwrite: false` is quiet: "may replace" changes what is approved.
  if (call.name === 'write_file' && raw.Overwrite === false) quiet.add('Overwrite');
  return Object.fromEntries(Object.entries(raw).filter(([key]) => !quiet.has(key)));
}
const hasLeftOver = (call: AcpToolCallFields, used: readonly string[]): boolean => Object.keys(leftOver(call, used)).length > 0;

/** `toolInput` plus whatever it does not show. */
export function withOthers(call: AcpToolCallFields, used: readonly string[], toolInput: Record<string, unknown>, also: Record<string, unknown> = {}): Record<string, unknown> {
  const others = { ...also, ...leftOver(call, used) };
  return Object.keys(others).length ? { ...toolInput, otherArguments: others } : toolInput;
}

/** agy's step label, never a tool argument. */
function withoutSummary(raw: Record<string, unknown>): Record<string, unknown> {
  const { toolSummary: _summary, ...rest } = raw;
  return rest;
}

/** `mcp__server__tool`. Runs of `_` are collapsed: the card splits on `__` and would truncate a name (`delete__all`). */
function mcpName(server: string, tool: string): string { return `mcp__${server.replace(/_{2,}/g, '_')}__${tool.replace(/_{2,}/g, '_')}`; }

function stepStatus(status: unknown): string { return status === 'done' ? 'completed' : status === 'in_progress' ? 'in_progress' : 'pending'; }

/** For tools with no card: the name is the heading. */
const PLAIN_NAMES: Record<string, string> = { // not recorded: define_subagent; and of swarm and run_workflow only their names
  define_subagent: 'Set up a specialist',
  manage_subagents: 'Manage specialists',
  manage_task: 'Manage a background task',
  send_message: 'Message a specialist',
  schedule: 'Schedule a check-back',
  swarm: 'Run a group of specialists',
  run_workflow: 'Run a workflow',
  generate_image: 'Generate an image',
  list_resources: 'List resources',
  read_resource: 'Read a resource',
};

/** Null = go by ACP `kind`. */
export function namedToolShape(call: AcpToolCallFields): ToolShape | null {
  const raw = rawInputOf(call);
  const name = call.name ?? '';
  const server = text(raw.ServerName);
  switch (name) {
    case 'call_mcp_tool': {
      const tool = text(raw.ToolName);
      // An extra argument has no honest place in the server's own card.
      if (!server || !tool || hasLeftOver(call, ['ServerName', 'ToolName', 'Arguments'])) return { toolName: name, toolInput: withoutSummary(raw) };
      const given = raw.Arguments;
      return { toolName: mcpName(server, tool), toolInput: isRecord(given) ? given : given === undefined || given === null ? {} : { arguments: given } };
    }
    case 'list_resources': // recorded with ServerName only
    case 'read_resource': { // not recorded
      if (!server) break;
      const { ServerName: _server, ...rest } = withoutSummary(raw);
      return { toolName: mcpName(server, name), toolInput: rest };
    }
    // Only the questions, so it binds as the ordinary question card.
    case 'ask_question': return { toolName: QUESTION_TOOL, toolInput: { questions: questionsFromCall(raw) } };
    case 'update_steps': {
      if (!Array.isArray(raw.steps)) break;
      return { toolName: 'TodoWrite', toolInput: withOthers(call, ['steps'], { todos: raw.steps.filter(isRecord).map((s) => ({ content: text(s.title), status: stepStatus(s.status) })) }) };
    }
    case 'invoke_subagent': {
      // No Prompt: keep raw, or an argument goes unseen.
      const prompt = text(raw.Prompt);
      if (!prompt) return { toolName: 'Agent', toolInput: { description: text(raw.Role), prompt: Object.keys(raw).length ? JSON.stringify(raw, null, 2) : '', subagent_type: text(raw.TypeName) } };
      // `self` means "a copy of me": no kind to name.
      const used = ['Prompt', 'Role', 'TypeName'].filter((key) => typeof raw[key] === 'string');
      return { toolName: 'Agent', toolInput: withOthers(call, used, { description: text(raw.Role), prompt, subagent_type: raw.TypeName === 'self' ? '' : text(raw.TypeName) }) };
    }
    case 'send_message':
      if (!text(raw.Recipient) || !text(raw.Message) || hasLeftOver(call, ['Recipient', 'Message'])) break;
      return { toolName: 'SendMessage', toolInput: { to: text(raw.Recipient), message: text(raw.Message) } };
    case 'manage_task': {
      // Only recorded actions, which the app words; others show their arguments.
      if (hasLeftOver(call, raw.Action === 'list' ? ['Action'] : ['Action', 'TaskId'])) break;
      if (raw.Action === 'list') return { toolName: 'BashOutput', toolInput: {} };
      if (raw.Action === 'kill' && text(raw.TaskId)) return { toolName: 'TaskStop', toolInput: { task_id: text(raw.TaskId) } };
      if (raw.Action === 'status' && text(raw.TaskId)) return { toolName: 'TaskOutput', toolInput: { task_id: text(raw.TaskId) } };
      break;
    }
    case 'manage_subagents': // only `list` is recorded
      if (raw.Action !== 'list' || hasLeftOver(call, ['Action'])) break;
      return { toolName: 'Check on specialists', toolInput: {} };
    case 'schedule': {
      // The one recorded form; matches Claude Code's check-back card.
      const { DurationSeconds: seconds, TimerCondition: condition } = raw;
      if (typeof seconds !== 'number' || !(seconds > 0) || !text(raw.Prompt) || hasLeftOver(call, ['DurationSeconds', 'Prompt', 'TimerCondition'])) break;
      return { toolName: 'ScheduleWakeup', toolInput: { delaySeconds: seconds, reason: text(raw.Prompt), ...(condition !== undefined ? { TimerCondition: condition } : {}) } };
    }
  }
  // `mcp_<server>_<tool>`, arguments top-level. The server name's end is unknown, so split at the first `_`.
  const eager = /^mcp_([^_]+)_(.+)$/.exec(name);
  if (eager) return { toolName: mcpName(eager[1], eager[2]), toolInput: withoutSummary(raw) };
  return Object.hasOwn(PLAIN_NAMES, name) ? { toolName: PLAIN_NAMES[name], toolInput: titleIfBare(call, PLAIN_NAMES[name]) ?? withoutSummary(raw) } : null;
}

/** Title only when there are no arguments: an empty approval gives nothing to decide on. */
function titleIfBare(call: AcpToolCallFields, shownName: string): { title: string } | null {
  return !Object.keys(rawInputOf(call)).length && call.title && call.title !== shownName && call.title !== call.name ? { title: call.title } : null;
}

/** No card: agy's name and arguments. */
export function unknownToolShape(call: AcpToolCallFields): ToolShape {
  const toolName = call.name || call.title || 'Tool';
  return { toolName, toolInput: titleIfBare(call, toolName) ?? rawInputOf(call) };
}

/** Command output without agy's wrapper ("Command exited with code N.\n\nCommand output:\n…"), and the exit code. `\r+\n`: a terminal
 *  writes `\r\n`, even doubled. */
export function commandOutput(raw: string, rawOutput: unknown, command = ''): { text: string; exitCode?: number } {
  const unix = raw.replace(/\r+\n/g, '\n');
  const wrapper = /^(?:Duration: [^\n]*\n)?Command exited with code (-?\d+)\.(?:\n\n(?:Command output:\n)?|$)/.exec(unix);
  const reported = isRecord(rawOutput) && typeof rawOutput.exit_code === 'number' ? rawOutput.exit_code : undefined;
  const exitCode = reported ?? (wrapper ? Number(wrapper[1]) : undefined);
  const body = wrapper ? unix.slice(wrapper[0].length) : unix;
  const silent = body === '' || body.trim() === 'No output from the command.';
  // grep/rg exit 1 means nothing found.
  if (silent && exitCode === 1 && isPlainSearch(command)) return { text: 'No matches found', exitCode: 0 };
  // A failed card with no words explains nothing.
  return { text: silent && exitCode && exitCode > 0 ? `Exit code ${exitCode}` : body, ...(exitCode !== undefined ? { exitCode } : {}) };
}

/** One plain grep/rg: only then is exit 1 the search's own. */
function isPlainSearch(command: string): boolean {
  const outsideSingle = command.replace(/'[^']*'/g, 'q');
  if (/\$\(|`/.test(outsideSingle)) return false;
  const bare = outsideSingle.replace(/"(?:[^"\\]|\\.)*"/g, 'q').replace(/\d?>&\d|\d?>\s*\/dev\/null/g, '');
  return /^\s*(?:\S*\/)?(?:grep|egrep|fgrep|rg)\s/.test(bare) && !/[;|&\n<>()]/.test(bare.trim());
}

/** Somebody ended it: not a command failure. */
export function wasTerminated(output: string): boolean { return output.startsWith('Command was terminated by signal or canceled.'); }

/** The path a `generate_image` result names (agy's own sentence; not recorded). Must be absolute. */
export function savedImagePath(call: AcpToolCallFields, output: string): string | null {
  if (call.name !== 'generate_image') return null;
  const path = /Generated image is saved at ([^\n]+?)\.?\s*(?:\n|$)/.exec(output)?.[1];
  return path && /^(?:\/|[A-Za-z]:[\\/])/.test(path) && /\.(?:png|jpe?g|webp|gif)$/i.test(path) ? path : null;
}
