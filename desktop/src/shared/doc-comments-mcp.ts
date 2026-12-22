// Names shared by the native doc-comment tools and the Claude Code MCP server (a dependency-free string that cannot import
// this file); main.ts needs the composed tool names to auto-approve them.
//
// The server id is random per deployment, not a constant: auto-approve decides from the hook's `tool_name` string alone,
// so a `.mcp.json` in an untrusted repo could declare a server with a fixed public id and be approved as ours.
export const DOC_COMMENTS_MCP_SERVER_PREFIX = 'youcoded-doc-comments';

/** Bare tool names, the same on both surfaces. */
const DOC_COMMENTS_BARE_TOOL_NAMES = [
  'ReadFileComments',
  'ReplyToComment',
  'ResolveComment',
  'ReopenComment',
  'AddComment',
  'MoveComment',
] as const;
type DocCommentsBareToolName = (typeof DOC_COMMENTS_BARE_TOOL_NAMES)[number];

/** `mcp__{server}__{tool}`. `serverId` is this deployment's random id, always passed in, never a shared constant. */
export function docCommentsMcpToolName(serverId: string, bare: DocCommentsBareToolName): string {
  return `mcp__${serverId}__${bare}`;
}

/** The bare comment-tool name behind either surface's spelling, or null. The outside-the-project ask card only needs to know
 *  it is a comment tool, not which server id. */
export function bareDocCommentsToolName(toolName: string): DocCommentsBareToolName | null {
  const m = /^mcp__youcoded-doc-comments-[^_]+__(\w+)$/.exec(toolName);
  const bare = m ? m[1] : toolName;
  return (DOC_COMMENTS_BARE_TOOL_NAMES as readonly string[]).includes(bare) ? bare as DocCommentsBareToolName : null;
}

/** Tools whose target CAN be a Word/Excel file's bytes, never allow-listed since they also serve plain text. Built from the
 *  CALLING session's `serverId`; main.ts then decides by the call's `path`. */
export function docCommentsMcpMutatorTools(serverId: string): readonly string[] {
  return (['ReplyToComment', 'ResolveComment', 'ReopenComment', 'AddComment', 'MoveComment'] as const)
    .map((bare) => docCommentsMcpToolName(serverId, bare));
}

/** The one trusted project root for this session, chosen by the app at session creation, never from model input. A `path`
 *  argument is still untrusted and containment-checked against it on every call. */
export const YOUCODED_PROJECT_ROOT_ENV = 'YOUCODED_PROJECT_ROOT';

/** Test-only override of the pending-mutation queue's poll timeout (production 8000ms). */
export const DOC_COMMENTS_MCP_POLL_TIMEOUT_ENV = 'YOUCODED_DOC_COMMENTS_MCP_POLL_TIMEOUT_MS';

/** This deployment's secret: every PendingMutationRequest must carry it, so the queue refuses files planted by anything else
 *  with write access to the project. Compared with `crypto.timingSafeEqual` on both ends. */
export const YOUCODED_MCP_TOKEN_ENV = 'YOUCODED_MCP_TOKEN';
