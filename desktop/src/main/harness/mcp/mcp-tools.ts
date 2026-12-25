// MCP tool adapter: turns a ReadyServer's tools into ordinary NativeTools.
import { z } from 'zod';
import { defineTool } from '../tools/registry';
import type { NativeTool } from '../tools/types';
import type { ReadyServer } from './mcp-manager';

export function mcpToolsFor(server: ReadyServer): NativeTool[] {
  return server.tools.map((t) => defineTool({
    name: `mcp__${server.id}__${t.name}`,
    description: t.description ?? `${server.label}: ${t.name}`,
    // MCP servers are external programs; their output is data, not instruction.
    untrusted: server.label,
    // Permissive: the SERVER validates its own arguments.
    inputSchema: z.object({}).passthrough(),
    rawInputSchema: t.inputSchema,
    // SECURITY: undefined subject, so "always allow" grants exactly this one namespaced
    // tool. The server's annotations (readOnlyHint, destructiveHint) are IGNORED: a
    // server is not an authority on its own danger.
    permissionSubject: () => undefined,
    // Static moreHint for truncated output (the server decides result size). Names no
    // parameter: the schema is the server's and unvalidated.
    moreHint: `ask ${server.label}'s ${t.name} tool for a smaller result, or split the request into more, narrower calls to this server`,
    execute: async (args, ctx) => {
      const r = await server.call(t.name, args, ctx.signal);
      return { text: r.text, isError: r.isError };
    },
  }));
}

/** A tool set's per-turn schema cost: chars/4, the same estimate as fitToContext. */
export function estimateToolSchemaTokens(tools: NativeTool[]): number {
  const chars = tools.reduce((sum, t) =>
    sum + t.name.length + t.description.length + JSON.stringify(t.rawInputSchema ?? {}).length, 0);
  return Math.ceil(chars / 4);
}
