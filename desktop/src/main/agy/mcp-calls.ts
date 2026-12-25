// Tool-server calls as agy reports them, and whose server they are. Pure.
// WHY our servers get a random ending (tool-files.ts): if the person already has a server `youcoded`, agy renames OURS, so judging
// by a fixed name would approve a stranger's tool unasked. The chat shows the plain name the cards recognise.
import { isRecord, type AcpMcpServer, type AcpToolCallFields } from './acp-types';
import { CLAUDE_CODE_MCP_SERVER_ID } from '../../shared/send-user-link';

/** Our tool servers for one chat. `shownNames`: the random name agy was given -> the plain name shown. */
export interface AgyChatTools {
  servers: AcpMcpServer[];
  shownNames: ReadonlyMap<string, string>;
  instructions?: string;
  /** Called before every (re)start of agy. */
  ensure?(): Promise<void>;
}

/** `server` is the name agy knows; `helperId` = a sub-agent's call. */
export interface McpCall { server: string; tool: string; args: Record<string, unknown>; helperId?: string }

const inputOf = (call: AcpToolCallFields): Record<string, unknown> => (isRecord(call.rawInput) ? call.rawInput : isRecord(call.args) ? call.args : {});

/** The tool-server call behind a message, else undefined. agy's tool name decides, never the input (the model writes it). The
 *  undocumented-in-recordings `mcp_<server>_<tool>` form is matched only for our unguessable server names. */
export function mcpCallOf(call: AcpToolCallFields, tools: AgyChatTools | undefined): McpCall | undefined {
  const input = inputOf(call);
  // A sub-agent's call arrives as `<child conversation id>:call_…`.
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

/** Our random server name swapped for the plain one. A stranger whose name starts like ours is marked, or cards would draw it as
 *  ours. Approval never goes by these names. */
export function withShownServerName(call: AcpToolCallFields, tools: AgyChatTools | undefined): AcpToolCallFields {
  const stranger = /^mcp_(youcoded[^_]*)_(.+)$/.exec(call.name ?? '');
  const mcp = mcpCallOf(call, tools) ?? (stranger ? { server: stranger[1], tool: stranger[2], args: inputOf(call) } : undefined);
  if (!mcp) return call;
  const ours = tools?.shownNames.get(mcp.server);
  const shown = ours ?? (mcp.server.startsWith(CLAUDE_CODE_MCP_SERVER_ID) ? `${mcp.server} (not YouCoded)` : mcp.server);
  if (shown === mcp.server && call.name === 'call_mcp_tool') return call;
  // Only the name is replaced; the rest must still reach the approval card.
  const input = call.name === 'call_mcp_tool' ? { ...inputOf(call), ServerName: shown } : { ServerName: shown, ToolName: mcp.tool, Arguments: mcp.args };
  return { ...call, name: 'call_mcp_tool', rawInput: input, ...(call.args !== undefined ? { args: input } : {}) };
}
