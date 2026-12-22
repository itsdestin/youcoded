// Shared vocabulary for the link deliverable: the native harness tool (tools/send-user-link.ts), the Claude Code MCP
// tool (claude-code-mcp.ts, since the `claude` CLI has no link equivalent) and the renderer, which draws the same tile
// for both. In shared/ so the renderer never imports from main/.

/** The native harness tool's name. */
export const SEND_USER_LINK_TOOL = 'SendUserLink';

/** The MCP server id the app attaches to Claude Code sessions. Also the
 *  display name Claude Code shows for the server in `/mcp`. */
export const CLAUDE_CODE_MCP_SERVER_ID = 'youcoded';

/** The tool name Claude Code composes: `mcp__{server}__{tool}`. Matched EXACTLY, never `mcp__*__SendUserLink`: a
 *  third-party MCP server could name a tool that and draw official-looking one-click link tiles. */
export const CLAUDE_CODE_LINK_TOOL = `mcp__${CLAUDE_CODE_MCP_SERVER_ID}__${SEND_USER_LINK_TOOL}`;

/** Either spelling of the link deliverable. */
export function isSendUserLinkToolName(name: string): boolean {
  return name === SEND_USER_LINK_TOOL || name === CLAUDE_CODE_LINK_TOOL;
}

/** What both tools tell the model. The native tool appends sentences for its own parameters; keep the first three
 *  identical across session types. */
export const SEND_USER_LINK_BASE_DESCRIPTION = [
  'Send finished URLs to the user — a deployed page, a preview, a localhost dev server, an API — as a "Deliverables" card with links they can open in the browser.',
  'Use it for links the user will want to visit, not for every URL mentioned in passing; do not re-send a link that has not changed.',
  'Only http:// and https:// URLs are accepted (use an absolute URL — localhost and LAN IPs are fine, e.g. http://localhost:5173).',
].join(' ');
