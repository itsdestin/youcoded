// Antigravity's own tools, by NAME, in the vocabulary the tool cards already draw (an MCP card, the task list, a sub-agent card, ...).
// WHY by name and before the ACP `kind`: agy files most of its tools under `other`, and files a connected server's tool under `execute`,
// so the kind alone drew an MCP approval as a command with an empty command line. Pure; checked against tests/fixtures/agy/.
// What was not seen in a recording (1.5.32) and comes from the tool's name or its documented fields only is marked "not recorded".
import { isRecord, type AcpToolCallFields } from './acp-types';
import { QUESTION_TOOL, questionsFromCall } from './questions';

export interface ToolShape { toolName: string; toolInput: Record<string, unknown> }

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** agy's own arguments for a call (it sends `rawInput` and a copy in `args`). */
export function rawInputOf(call: AcpToolCallFields): Record<string, unknown> {
  return isRecord(call.rawInput) ? call.rawInput : isRecord(call.args) ? call.args : {};
}

/** agy's one-line label for the step. It is never an argument of the tool, so a card that lists arguments leaves it out. */
function withoutSummary(raw: Record<string, unknown>): Record<string, unknown> {
  const { toolSummary: _summary, ...rest } = raw;
  return rest;
}

/**
 * `mcp__server__tool`, the name every MCP card in the app is keyed on. WHY runs of `_` are closed up: the card splits on `__`, so a
 * server or tool whose own name holds one would be cut short on an approval (`delete__all` would read "Delete").
 */
function mcpName(server: string, tool: string): string { return `mcp__${server.replace(/_{2,}/g, '_')}__${tool.replace(/_{2,}/g, '_')}`; }

function stepStatus(status: unknown): string { return status === 'done' ? 'completed' : status === 'in_progress' ? 'in_progress' : 'pending'; }

/** Plain names for tools with no card of their own. The name IS the card's heading; the arguments show when it is opened. */
const PLAIN_NAMES: Record<string, string> = { // not recorded: define_subagent, manage_subagents, schedule, generate_image
  define_subagent: 'Set up a helper',
  manage_subagents: 'Manage helpers',
  manage_task: 'Manage a background task',
  schedule: 'Schedule a check-back',
  generate_image: 'Generate an image',
  list_resources: 'List resources',
  read_resource: 'Read a resource',
};

/** The card for a tool we know by name, or null (the caller then goes by ACP `kind`). */
export function namedToolShape(call: AcpToolCallFields): ToolShape | null {
  const raw = rawInputOf(call);
  const name = call.name ?? '';
  const server = text(raw.ServerName);
  switch (name) {
    case 'call_mcp_tool': {
      const tool = text(raw.ToolName);
      if (!server || !tool) return { toolName: name, toolInput: raw };
      const given = raw.Arguments;
      return { toolName: mcpName(server, tool), toolInput: isRecord(given) ? given : given === undefined || given === null ? {} : { arguments: given } };
    }
    case 'list_resources': // recorded with ServerName only
    case 'read_resource': { // not recorded
      if (!server) break;
      const { ServerName: _server, ...rest } = withoutSummary(raw);
      return { toolName: mcpName(server, name), toolInput: rest };
    }
    // WHY the input is ONLY the questions: agy's question then draws, binds and finishes as the same card a native or Claude Code question does.
    case 'ask_question': return { toolName: QUESTION_TOOL, toolInput: { questions: questionsFromCall(raw) } };
    case 'update_steps': {
      if (!Array.isArray(raw.steps)) break;
      return { toolName: 'TodoWrite', toolInput: { todos: raw.steps.filter(isRecord).map((s) => ({ content: text(s.title), status: stepStatus(s.status) })) } };
    }
    case 'invoke_subagent': {
      // WHY the raw arguments when there is no Prompt: the card shows only these three fields, and an argument it drops is one nobody sees.
      const prompt = text(raw.Prompt) || (Object.keys(raw).length ? JSON.stringify(raw, null, 2) : '');
      return { toolName: 'Agent', toolInput: { description: text(raw.Role), prompt, subagent_type: text(raw.TypeName) } };
    }
    case 'send_message':
      if (!text(raw.Recipient) || !text(raw.Message)) break;
      return { toolName: 'SendMessage', toolInput: { to: text(raw.Recipient), message: text(raw.Message) } };
    case 'manage_task': {
      // WHY only these two: they are the actions on record, and the app already words them ("Checked on background commands",
      // "Stopped a background task"). Any other action keeps the plain name and shows its arguments.
      if (raw.Action === 'list') return { toolName: 'BashOutput', toolInput: {} };
      if (raw.Action === 'kill' && text(raw.TaskId)) return { toolName: 'TaskStop', toolInput: { task_id: text(raw.TaskId) } };
      break;
    }
  }
  // A server tool loaded up front is its own tool: `mcp_<server>_<tool>`, arguments at the top level.
  // WHY the first `_` splits it: agy does not say where the server's name ends. A server with `_` in its name therefore reads
  // "My: Server Send" instead of "My Server: Send"; every word of it is still shown.
  const eager = /^mcp_([^_]+)_(.+)$/.exec(name);
  if (eager) return { toolName: mcpName(eager[1], eager[2]), toolInput: withoutSummary(raw) };
  return Object.hasOwn(PLAIN_NAMES, name) ? { toolName: PLAIN_NAMES[name], toolInput: withoutSummary(raw) } : null;
}

/**
 * A call we have no card for: agy's name for the tool and exactly the arguments it sent.
 * WHY the title only when there are no arguments: an approval with nothing on it gives a person nothing to decide on.
 */
export function unknownToolShape(call: AcpToolCallFields): ToolShape {
  const raw = rawInputOf(call);
  const toolName = call.name || call.title || 'Tool';
  const bare = Object.keys(raw).length === 0 && !!call.title && call.title !== toolName;
  return { toolName, toolInput: bare ? { title: call.title } : raw };
}

/**
 * A command's output without agy's wrapper, and its exit code. Recorded forms:
 *   "Command exited with code 0.\n\nCommand output:\n…"     (a background one starts with "Duration: 6s\n")
 *   "Command was terminated by signal or canceled.\n\nNo output from the command."
 * WHY `\r+\n`: the command runs in a terminal, so lines end `\r\n` (and `\r\r\n` when the program wrote `\r\n` itself).
 */
export function commandOutput(raw: string, rawOutput: unknown): { text: string; exitCode?: number } {
  const unix = raw.replace(/\r+\n/g, '\n');
  const wrapper = /^(?:Duration: [^\n]*\n)?Command exited with code (-?\d+)\.(?:\n\n(?:Command output:\n)?|$)/.exec(unix);
  const reported = isRecord(rawOutput) && typeof rawOutput.exit_code === 'number' ? rawOutput.exit_code : undefined;
  const exitCode = reported ?? (wrapper ? Number(wrapper[1]) : undefined);
  const body = wrapper ? unix.slice(wrapper[0].length) : unix;
  // WHY the code comes back when nothing was printed: a failed card with no words at all explains nothing.
  return { text: body === '' && exitCode ? `Exit code ${exitCode}` : body, ...(exitCode !== undefined ? { exitCode } : {}) };
}

/** agy's words for a command somebody ended (Stop, or its own kill): that is not a failure of the command. */
export function wasTerminated(output: string): boolean { return output.startsWith('Command was terminated by signal or canceled.'); }

/** The picture a `generate_image` result says it saved. Not recorded: the sentence is agy's own (1.5.32 program text), the path must be absolute. */
export function savedImagePath(call: AcpToolCallFields, output: string): string | null {
  if (call.name !== 'generate_image') return null;
  const path = /Generated image is saved at ([^\n]+?)\.?\s*(?:\n|$)/.exec(output)?.[1];
  return path && /^(?:\/|[A-Za-z]:[\\/])/.test(path) && /\.(?:png|jpe?g|webp|gif)$/i.test(path) ? path : null;
}
