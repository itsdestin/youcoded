// A saved connection key must never be written into Claude Code's settings file. The file names a small script
// that asks the running app for the key. Real node processes run the script here, as Claude Code would.
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile } from 'child_process';

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'yc keys '));
// Its own home: other test files write ~/.claude.json too.
const claudeJsonPath = path.join(userData, '.claude.json');
process.env.HOME = userData;
const ENV_KEY = 'sk-env-plaintext-1234';
const HEADER_KEY = 'Bearer header-plaintext-5678';

const servers = [
  // The program prints the key it was given, then its own arguments.
  { id: 'prog', enabled: true, transport: { type: 'stdio', command: 'node', args: ['-e', 'console.log(process.env.API_KEY, process.argv[1])', 'two words & more'] },
    envRefs: { API_KEY: 'r1' }, env: { API_KEY: ENV_KEY }, missingSecrets: [] },
  { id: 'web', enabled: true, transport: { type: 'http', url: 'https://example.invalid/mcp' },
    headerRefs: { Authorization: 'r2' }, headers: { Authorization: HEADER_KEY }, missingSecrets: [] },
];

vi.mock('electron', () => ({ app: { getPath: () => userData } }));
vi.mock('../src/main/providers/secret-storage', () => ({ getSecretStorage: () => ({}) }));
vi.mock('../src/main/providers/secrets-store', () => ({ SecretsStore: class {} }));
vi.mock('../src/main/native-home', () => ({ NativeHome: class {} }));
vi.mock('../src/main/harness/mcp/mcp-registry', () => ({
  McpRegistry: class {
    async resolveAllEnabled() { return servers; }
    async resolve(id: string) { return servers.find((s) => s.id === id) ?? null; }
  },
}));

/** Async: the app side of the socket lives in this very process. */
function run(command: string, args: string[], env: Record<string, string> = {}): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    execFile(command, args, { env: { ...process.env, ...env }, timeout: 20_000 }, (error, out, err) =>
      resolve({ code: error ? Number(error.code ?? 1) : 0, out: String(out), err: String(err) }));
  });
}

describe.skipIf(process.platform === 'win32')('connection keys for Claude Code', () => {
  let written: any;
  let text = '';
  beforeAll(async () => {
    fs.writeFileSync(claudeJsonPath, JSON.stringify({ mcpServers: {} }));
    const { reconcileMcp } = await import('../src/main/mcp-reconciler');
    expect((await reconcileMcp()).aborted).toBe(false);
    text = fs.readFileSync(claudeJsonPath, 'utf8');
    written = JSON.parse(text).mcpServers;
  });
  afterAll(() => { fs.rmSync(userData, { recursive: true, force: true }); });

  it('writes no key into the settings file', () => {
    expect(Object.keys(written).sort()).toEqual(['prog', 'web']);
    expect(text).not.toContain(ENV_KEY);
    expect(text).not.toContain('header-plaintext');
  });

  it('a program connection still gets its key and its own arguments', async () => {
    const done = await run(written.prog.command, written.prog.args);
    expect(done.err).toBe('');
    expect(done.out.trim()).toBe(`${ENV_KEY} two words & more`);
  });

  it('a web connection gets its headers from the helper command', async () => {
    const done = await run('/bin/sh', ['-c', written.web.headersHelper], { CLAUDE_CODE_MCP_SERVER_NAME: 'web' });
    expect(JSON.parse(done.out)).toEqual({ Authorization: HEADER_KEY });
  });

  it('refuses a caller without the app’s token', async () => {
    const script = written.prog.args[0] as string;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-keys-bad-'));
    fs.copyFileSync(script, path.join(dir, 'helper.cjs'));
    const real = JSON.parse(fs.readFileSync(path.join(path.dirname(script), 'youcoded-key-handout.json'), 'utf8'));
    fs.writeFileSync(path.join(dir, 'youcoded-key-handout.json'), JSON.stringify({ ...real, token: 'x'.repeat(real.token.length) }));
    const done = await run(process.execPath, [path.join(dir, 'helper.cjs'), 'headers'], { CLAUDE_CODE_MCP_SERVER_NAME: 'web' });
    expect(done.code).not.toBe(0);
    expect(done.out).toBe('');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('keeps the token and socket address private to this user', () => {
    const file = path.join(path.dirname(written.prog.args[0]), 'youcoded-key-handout.json');
    expect(fs.statSync(file).mode & 0o077).toBe(0);
  });
});
