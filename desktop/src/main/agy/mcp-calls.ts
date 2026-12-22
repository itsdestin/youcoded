// Tool-server (MCP) calls as Antigravity reports them, and whose server they belong to. Pure: no I/O.
//
// WHY our servers get a random ending (one per installation, tool-files.ts): measured against 1.5.32 (2026-12-16), when the person's own Antigravity settings
// already name a server `youcoded`, agy keeps THEIR server under that name and renames ours to `youcoded_<hash>`. Judging "is this
// our link tool?" by the fixed name would then approve somebody else's tool without asking. A name nobody can know in advance cannot
// be taken. The chat and its saved copy show the plain name, which is what the existing cards (the link tile) recognise.
import { isRecord, type AcpMcpServer, type AcpToolCallFields } from './acp-types';
import { CLAUDE_CODE_MCP_SERVER_ID } from '../../shared/send-user-link';

/** Our tool servers for one chat. `shownNames`: the random name agy was given -> the plain name shown. */
export interface AgyChatTools {
  servers: AcpMcpServer[];
  shownNames: ReadonlyMap<string, string>;
  /** What agy is told about these tools when a conversation starts. */
  instructions?: string;
  /** Make sure what the servers need to start is still there; called before every (re)start of agy. */
  ensure?(): Promise<void>;
}

/** One tool-server call. `server` is the name agy knows it by. `helperId` is set when one of agy's sub-agents made the call. */
export interface McpCall { server: string; tool: string; args: Record<string, unknown>; helperId?: string }

const inputOf = (call: AcpToolCallFields): Record<string, unknown> => (isRecord(call.rawInput) ? call.rawInput : isRecord(call.args) ? call.args : {});

/**
 * The tool-server call behind a tool message, or undefined for any other tool.
 * WHY agy's tool name decides, never the input alone: the model writes the input, so a shell command carrying a `ServerName` field
 * must not read as one of our tools.
 * The second form (`mcp_<server>_<tool>`, a server agy loads up front) is documented by Google but not in any recording; it is only
 * recognised for our own servers, whose names are unguessable, so it cannot be mistaken for another tool.
 */
export function mcpCallOf(call: AcpToolCallFields, tools: AgyChatTools | undefined): McpCall | undefined {
  const input = inputOf(call);
  // A sub-agent's call arrives in the parent chat as `<child conversation id>:call_…` (06-review-2026-12-16.md).
  const helper = /^(.+):call_/.exec(call.toolCallId ?? '')?.[1];
  const who = helper ? { helperId: helper } : {};
  if (call.name === 'call_mcp_tool') {
    if (typeof input.ServerName !== 'string' || typeof input.ToolName !== 'string') return undefined;
    return { server: input.ServerName, tool: input.ToolName, args: isRecord(input.Arguments) ? input.Arguments : {}, ...who };
  }
  for (const { name } of tools?.servers ?? []) {
    const prefix = `mcp_${name}_`;
    if (call.name?.startsWith(prefix)) return { server: name, tool: call.name.slice(prefix.length), args: input, ...who };
  }
  return undefined;
}

/**
 * The same tool message with our server's plain name in place of its random one, for the chat and its saved copy.
 * WHY a stranger whose name begins like ours is marked: the cards know YouCoded's link, Browser and comment tools by those names, so it
 * would otherwise be drawn as one of them. Approval never goes by these names (app-tools.ts `judge` uses the real one).
 */
export function withShownServerName(call: AcpToolCallFields, tools: AgyChatTools | undefined): AcpToolCallFields {
  const stranger = /^mcp_(youcoded[^_]*)_(.+)$/.exec(call.name ?? '');
  const mcp = mcpCallOf(call, tools) ?? (stranger ? { server: stranger[1], tool: stranger[2], args: inputOf(call) } : undefined);
  if (!mcp) return call;
  const ours = tools?.shownNames.get(mcp.server);
  const shown = ours ?? (mcp.server.startsWith(CLAUDE_CODE_MCP_SERVER_ID) ? `${mcp.server} (not YouCoded)` : mcp.server);
  if (shown === mcp.server && call.name === 'call_mcp_tool') return call;
  // WHY only the name is replaced in the first form: whatever else agy sent must still reach the card the person approves from.
  const input = call.name === 'call_mcp_tool' ? { ...inputOf(call), ServerName: shown } : { ServerName: shown, ToolName: mcp.tool, Arguments: mcp.args };
  return { ...call, name: 'call_mcp_tool', rawInput: input, ...(call.args !== undefined ? { args: input } : {}) };
}
