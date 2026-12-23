// The page tools for a chat on one of the app's own models. The same small program Claude Code gets
// (claude-code-pages-mcp.ts), so page data is read and changed one way on every assistant.
import path from 'node:path';
import { PAGES_MCP_SERVER_ID, PAGES_ROOTS_ENV, PAGE_DATA_TOOLS, personalPagesRoot, writePagesMcpServer } from '../claude-code-pages-mcp';
import { createConnection } from '../harness/mcp/mcp-client';
import type { ReadyServer } from '../harness/mcp/mcp-manager';
import type { ToolServices } from '../harness/tools/types';

/** WHY the program is started for each call and closed after it: page calls are rare, and a process kept per chat
 *  folder would need reviving and closing. The tools are listed without starting anything. */
async function callPageTool(program: string, roots: string[], tool: string, args: unknown, signal: AbortSignal): ReturnType<ReadyServer['call']> {
  const conn = createConnection({
    id: PAGES_MCP_SERVER_ID, label: 'Pages', enabled: true, origin: { kind: 'user' }, missingSecrets: [],
    transport: { type: 'stdio', command: process.execPath, args: [program] },
    env: { [PAGES_ROOTS_ENV]: JSON.stringify(roots), ELECTRON_RUN_AS_NODE: '1' },
  });
  try {
    await conn.connect();
    if (conn.state !== 'ready') return { text: `The page tools did not start: ${conn.lastError ?? 'no reason was given'}`, isError: true };
    return await conn.callTool(tool, args, signal);
  } finally {
    await conn.close().catch(() => {}); // benign: the call's own answer or error is what matters
  }
}

export function pageToolsService(programDir: string): NonNullable<ToolServices['pages']> {
  // WHY written once: rewriting it for every call let two calls at once start a half-written file.
  let written: Promise<string> | null = null;
  const program = () => (written ??= writePagesMcpServer(programDir).catch((e: unknown) => { written = null; throw e; }));
  return {
    server(cwd) {
      // The same two folders a Claude Code chat is given (session-manager.ts attachAppTools).
      const roots = [...new Set([personalPagesRoot() ?? '', path.join(cwd, 'Pages')].filter((r) => path.isAbsolute(r)))];
      return {
        id: PAGES_MCP_SERVER_ID, label: 'Pages', tools: PAGE_DATA_TOOLS as unknown as ReadyServer['tools'],
        call: async (tool, args, signal) => callPageTool(await program(), roots, tool, args, signal),
      };
    },
  };
}
