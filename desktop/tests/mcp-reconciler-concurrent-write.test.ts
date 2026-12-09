import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';

// Regression: reconcileMcpNow used to read ~/.claude.json, wait on secret decryption, then write the
// whole stale copy back, erasing anything Claude Code wrote during the wait.
const claudeJsonPath = path.join(os.homedir(), '.claude.json');

vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir() } }));
vi.mock('../src/main/providers/secret-storage', () => ({ getSecretStorage: () => ({}) }));
vi.mock('../src/main/providers/secrets-store', () => ({ SecretsStore: class {} }));
vi.mock('../src/main/native-home', () => ({ NativeHome: class {} }));
vi.mock('../src/main/harness/mcp/mcp-registry', () => ({
  McpRegistry: class {
    async resolveAllEnabled() {
      // Simulates Claude Code writing the file while we are busy decrypting.
      const cur = JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8'));
      cur.mcpServers = { ...cur.mcpServers, addedByClaudeCode: { command: 'x' } };
      cur.projects = { '/p': { history: ['new'] } };
      fs.writeFileSync(claudeJsonPath, JSON.stringify(cur));
      return [{ id: 'reg1', name: 'reg1', transport: { type: 'stdio', command: 'y', args: [] }, env: {} }];
    }
  },
}));

describe('reconcileMcpNow concurrent writers', () => {
  it('keeps changes made to ~/.claude.json while the registry was resolving', async () => {
    fs.writeFileSync(claudeJsonPath, JSON.stringify({ mcpServers: {}, projects: {} }));
    const { reconcileMcp } = await import('../src/main/mcp-reconciler');
    const res = await reconcileMcp();
    expect(res.aborted).toBe(false);
    const out = JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8'));
    expect(out.mcpServers.addedByClaudeCode).toEqual({ command: 'x' });
    expect(out.projects['/p'].history).toEqual(['new']);
  });
});
