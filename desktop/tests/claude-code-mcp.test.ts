// claude-code-mcp — the SendUserLink MCP server the app attaches to Claude Code
// sessions: the deployed server spoken to over real JSON-RPC, and the desktop copy's
// name constants.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { deployClaudeCodeLinkMcp, CLAUDE_CODE_MCP_DIR, LINK_SERVER_JS } from '../src/main/claude-code-mcp';
import { CLAUDE_CODE_LINK_TOOL, CLAUDE_CODE_MCP_SERVER_ID, SEND_USER_LINK_TOOL } from '../src/shared/send-user-link';
import { readSource } from './helpers/guard-scope';
import { CLAUDE_CODE_NOTIFY_TOOL, NOTIFY_ANSWER_DESCRIPTION, NOTIFY_LABEL_DESCRIPTION, NOTIFY_MESSAGE_DESCRIPTION, NOTIFY_USER_DESCRIPTION, NOTIFY_USER_TOOL } from '../src/shared/notify-user';
import { deployClaudeCodePagesMcp } from '../src/main/claude-code-pages-mcp';
import { deployClaudeCodeDocCommentsMcp } from '../src/main/claude-code-doc-comments-mcp';
import { deployBrowserRelay } from '../src/main/assistant-browser/claude-code-browser-mcp';

// Functional test of the SendUserLink MCP server the app attaches to CLAUDE
// CODE sessions: it deploys the real files and then speaks real JSON-RPC to a
// real node subprocess over stdio, exactly as Claude Code does. A unit test of
// the source string would have proved nothing about whether the server starts,
// frames its messages, or answers the handshake.
describe('the deployed server over stdio', () => {
  let baseDir: string;
  let deployment: ReturnType<typeof deployClaudeCodeLinkMcp>;
  let server: ChildProcessWithoutNullStreams;

  /** One in-flight request per id; the server answers on stdout, newline-framed. */
  const pending = new Map<number, (msg: any) => void>();
  let nextId = 1;
  let stderrText = '';

  function request(method: string, params?: unknown): Promise<any> {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no reply to ${method} within 5s; stderr: ${stderrText}`)), 5000);
      pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
      server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  function callTool(args: unknown): Promise<any> {
    return request('tools/call', { name: 'SendUserLink', arguments: args });
  }

  beforeAll(async () => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-link-mcp-'));
    deployment = deployClaudeCodeLinkMcp(baseDir, process.execPath);
    server = spawn(process.execPath, [deployment.serverPath], { stdio: ['pipe', 'pipe', 'pipe'] });
    server.stderr.setEncoding('utf8');
    server.stderr.on('data', (c: string) => { stderrText += c; });
    let buf = '';
    server.stdout.setEncoding('utf8');
    server.stdout.on('data', (chunk: string) => {
      buf += chunk;
      let i = buf.indexOf('\n');
      while (i >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) {
          const msg = JSON.parse(line);
          pending.get(msg.id)?.(msg);
          pending.delete(msg.id);
        }
        i = buf.indexOf('\n');
      }
    });
  });

  afterAll(() => {
    server?.kill();
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  describe('deployment', () => {
    it('writes the server and a config naming it, under the app dir only', () => {
      expect(fs.existsSync(deployment.serverPath)).toBe(true);
      expect(deployment.serverPath.startsWith(path.join(baseDir, CLAUDE_CODE_MCP_DIR))).toBe(true);
      const config = JSON.parse(fs.readFileSync(deployment.configPath, 'utf8'));
      expect(config.mcpServers[CLAUDE_CODE_MCP_SERVER_ID]).toEqual({
        type: 'stdio',
        command: process.execPath,
        args: [deployment.serverPath],
      });
    });

    it('returns a config FILE path plus the one pre-approved tool', () => {
      // A path, never inline JSON: these args are re-joined into a command line
      // by node-pty on Windows, where braces and quotes do not survive.
      expect(deployment.args).toEqual(['--mcp-config', deployment.configPath, '--allowedTools', CLAUDE_CODE_LINK_TOOL, CLAUDE_CODE_NOTIFY_TOOL]);
    });

    it('re-deploying is idempotent — an app update just refreshes the files', () => {
      const again = deployClaudeCodeLinkMcp(baseDir, process.execPath);
      expect(again.serverPath).toBe(deployment.serverPath);
      expect(fs.readFileSync(again.serverPath, 'utf8')).toBe(fs.readFileSync(deployment.serverPath, 'utf8'));
    });

    // Windows refuses to replace an open file; there the script is written in place as before.
    it.skipIf(process.platform === 'win32')('a refresh replaces the files: a server reading one at that moment still gets the whole old one', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-link-mcp-swap-'));
      try {
        const { serverPath, configPath } = deployClaudeCodeLinkMcp(dir, process.execPath);
        for (const file of [serverPath, configPath]) fs.writeFileSync(file, 'the old version');
        const readers = [serverPath, configPath].map((file) => fs.openSync(file, 'r'));
        deployClaudeCodeLinkMcp(dir, process.execPath);
        for (const fd of readers) { expect(fs.readFileSync(fd, 'utf8')).toBe('the old version'); fs.closeSync(fd); }
        expect(fs.readFileSync(serverPath, 'utf8')).toBe(LINK_SERVER_JS);
        expect(fs.readdirSync(path.dirname(serverPath)).sort()).toEqual(['mcp-config.json', 'send-user-link-mcp.cjs']);
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
  });

  describe('the server speaks MCP over stdio', () => {
    it('answers initialize with the protocol version the client asked for', async () => {
      const res = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
      expect(res.result.protocolVersion).toBe('2025-06-18');
      expect(res.result.capabilities.tools).toBeDefined();
      expect(res.result.serverInfo.name).toBe(CLAUDE_CODE_MCP_SERVER_ID);
    });

    it('NotifyUser says the same as the native tool, needs only a label, and is not hidden behind the tool search', async () => {
      const res = await request('tools/list');
      const notify = res.result.tools[1];
      expect(notify._meta).toEqual({ 'anthropic/alwaysLoad': true });
      expect(notify.description).toBe(NOTIFY_USER_DESCRIPTION);
      expect(Object.values(notify.inputSchema.properties).map((p: any) => p.description)).toEqual([NOTIFY_LABEL_DESCRIPTION, NOTIFY_MESSAGE_DESCRIPTION, NOTIFY_ANSWER_DESCRIPTION]);
      const call = (args: object) => request('tools/call', { name: NOTIFY_USER_TOOL, arguments: args });
      expect((await call({ label: 'Draft ready' })).result).toEqual({ content: [{ type: 'text', text: 'Notified the user.' }], isError: false });
      expect((await call({ label: 'A label far longer than the list has room for' })).result.content[0].text).toContain('cut to 24 characters');
      expect((await call({ label: ' ' })).result.isError).toBe(true);
    });

    it('lists SendUserLink, with a links array, and NotifyUser', async () => {
      const res = await request('tools/list');
      expect(res.result.tools.map((t: { name: string }) => t.name)).toEqual(['SendUserLink', NOTIFY_USER_TOOL]);
      const tool = res.result.tools[0];
      expect(tool.name).toBe('SendUserLink');
      expect(tool.inputSchema.required).toEqual(['links']);
      expect(tool.inputSchema.properties.links.items.properties.url).toBeDefined();
      // The same guidance the native tool gives, so the model behaves the same
      // in a Claude Code session as in a YouCoded one.
      expect(tool.description).toContain('http://localhost:5173');
    });

    it('sends links and reports the count', async () => {
      const res = await callTool({ links: [{ url: 'http://localhost:5173', label: 'Dev server' }], caption: 'local' });
      expect(res.result.isError).toBe(false);
      expect(res.result.content[0].text).toBe('Sent 1 link to the user.');
      const many = await callTool({ links: [{ url: 'https://example.com' }, { url: 'http://192.168.1.9:8080' }] });
      expect(many.result.content[0].text).toBe('Sent 2 links to the user.');
    });

    it('fails the WHOLE call and names every bad URL with its own reason', async () => {
      const res = await callTool({ links: [{ url: 'https://ok.example' }, { url: 'javascript:alert(1)' }, { url: 'localhost:5173' }] });
      expect(res.result.isError).toBe(true);
      const text: string = res.result.content[0].text;
      expect(text).toContain('nothing was sent');
      expect(text).toContain('javascript:alert(1): only http:// and https:// URLs can be sent');
      // A bare host:port parses as the scheme "localhost:", so it is rejected as
      // an unsupported scheme rather than as malformed — identical wording to the
      // native tool, whose own suite pins the same case.
      expect(text).toContain('localhost:5173: only http:// and https:// URLs can be sent');
      expect(text).not.toContain('https://ok.example:');
    });

    it('rejects an empty or missing links array instead of claiming success', async () => {
      const res = await callTool({ links: [] });
      expect(res.result.isError).toBe(true);
      expect(res.result.content[0].text).toContain('non-empty array');
    });

    it('answers an unknown tool and an unknown method with JSON-RPC errors', async () => {
      const badTool = await request('tools/call', { name: 'SomethingElse', arguments: {} });
      expect(badTool.error.code).toBe(-32602);
      const badMethod = await request('resources/list');
      expect(badMethod.error.code).toBe(-32601);
    });

    it('never answers a notification, and survives an unparseable line', async () => {
      // Both are things a real client does; either one answered (or crashing the
      // server) would break the session's whole MCP connection.
      server.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      server.stdin.write('this is not json\n');
      const res = await request('ping');
      expect(res.result).toEqual({});
      // WAIT for it. `request()` resolves on STDOUT; this asserts on STDERR, and
      // they are separate pipes with independent buffering — so the server's
      // parse-error write can still be in flight when the ping reply lands. The
      // failure is `expected '' to contain …` (empty, not partial), it only
      // shows under CI's parallel load, and it cost a red ubuntu leg on
      // youcoded#386. The assertion itself is right and stays: an unparseable
      // line must be survived AND reported.
      // 5s to match request()'s own reply timeout above: latency here is
      // microseconds, so a real regression should surface fast rather than
      // costing waitFor's 15s default (measured: with the server's report
      // removed, this fails — the wait tolerates arrival, it does not mask
      // absence).
      await vi.waitFor(() => expect(stderrText).toContain('unparseable line'), { timeout: 5000 });
    });
  });
});

// Guard: the SendUserLink server is embedded in claude-code-mcp.ts (written into userData at
// session start). Android clean rebuild (2026-10-14): the phone runs the desktop backend, so there is no second copy.
// A `package.json` saying `"type": "module"` in the home folder (people who write JavaScript have one) makes node read every `.js` file
// below it as a module, where these scripts cannot start.
describe('every tool server starts in a home folder that declares its JavaScript as modules', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-module-home-'));
  fs.writeFileSync(path.join(home, 'package.json'), '{"type":"module"}');
  afterAll(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  it.each([
    ['links', async () => deployClaudeCodeLinkMcp(home, process.execPath).servers],
    ['pages', async () => deployClaudeCodePagesMcp(home, process.execPath, [path.join(home, 'Pages')])!.servers],
    ['comments', async () => deployClaudeCodeDocCommentsMcp(home, process.execPath, home).servers],
    ['browser', async () => (await deployBrowserRelay(home, process.execPath, path.join(home, 'none.sock'), 'token')).servers],
  ])('%s', async (_name, deploy) => {
    const [server] = Object.values(await deploy());
    const child = spawn(server.command, server.args, { env: { ...process.env, ...server.env } });
    const said = await new Promise<string>((resolve) => {
      let err = '';
      child.stderr.on('data', (d) => { err += d; });
      child.stdout.once('data', (d) => resolve(String(d)));
      child.once('close', () => resolve(err));
      child.stdin.on('error', () => { /* it did not start; `close` says why */ });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n');
    });
    child.kill();
    expect(said).toContain('serverInfo');
  });
});

describe('SendUserLink MCP server source', () => {
  it('stays String.raw-safe', () => {
    // A backtick would end the template early and a ${ would interpolate —
    // either one corrupts the embedded copy silently at build time.
    expect(LINK_SERVER_JS.includes('`')).toBe(false);
    expect(LINK_SERVER_JS.includes('${')).toBe(false);
  });

  it('advertises the tool under the name the renderer matches', () => {
    // The server declares a bare tool name; Claude Code prefixes it. Both
    // halves of the composed name have to be right or the tile never draws.
    expect(LINK_SERVER_JS).toContain(`var TOOL_NAME = '${SEND_USER_LINK_TOOL}';`);
    expect(CLAUDE_CODE_LINK_TOOL).toBe(`mcp__${CLAUDE_CODE_MCP_SERVER_ID}__${SEND_USER_LINK_TOOL}`);
    expect(LINK_SERVER_JS).toContain(`serverInfo: { name: '${CLAUDE_CODE_MCP_SERVER_ID}', version:`);
  });
});
