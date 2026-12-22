// In-memory stand-ins for ~/.youcoded/mcp.json and the encrypted key store.
import { McpRegistry } from '../../src/main/harness/mcp/mcp-registry';
import { McpConnections, type McpConnectionsDeps } from '../../src/main/harness/mcp/mcp-connections';

export function connectionsHarness(deps: Partial<McpConnectionsDeps> = {}, initial?: unknown) {
  const files = new Map<string, unknown>(initial === undefined ? [] : [['mcp.json', initial]]);
  const home = {
    readJson: (rel: string) => structuredClone(files.get(rel) ?? null),
    async mutateJson(rel: string, mutate: (cur: unknown | null) => unknown) {
      // Through JSON, as the real file is: undefined keys do not survive.
      files.set(rel, JSON.parse(JSON.stringify(mutate(structuredClone(files.get(rel) ?? null)))));
    },
  };
  const stored = new Map<string, string>();
  let n = 0;
  const secrets = {
    async set(v: string, ref?: string) { const r = ref ?? `ref-${++n}`; stored.set(r, v); return r; },
    async get(r: string) { return stored.get(r) ?? null; },
    async delete(r: string) { stored.delete(r); },
    has: (r: string | undefined) => !!r && stored.has(r),
  };
  const registry = new McpRegistry(home, secrets);
  const connections = new McpConnections({ registry, secrets, openExternal: async () => {}, ...deps });
  const file = () => JSON.stringify(files.get('mcp.json') ?? null);
  return { files, file, stored, registry, connections };
}
