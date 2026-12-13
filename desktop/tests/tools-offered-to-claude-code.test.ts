// The tools the app hands to a Claude Code chat (links, pages, the browser, and the doc-comments
// server's shared protocol behaviour). Each server is the REAL deployed script, started from the
// config the app wrote and spoken to as Claude Code speaks (newline JSON-RPC over stdio). The
// browser itself is faked behind the real relay socket; the doc-comments tools have their own file.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { startFromConfig, stopAllMcp, type McpClient } from './helpers/mcp-stdio';
import { deployClaudeCodeLinkMcp, CLAUDE_CODE_MCP_DIR, LINK_SERVER_JS } from '../src/main/claude-code-mcp';
import { CLAUDE_CODE_LINK_TOOL, CLAUDE_CODE_MCP_SERVER_ID, SEND_USER_LINK_TOOL } from '../src/shared/send-user-link';
import { deployClaudeCodePagesMcp, PAGES_MCP_READ_TOOLS } from '../src/main/claude-code-pages-mcp';
import { deployClaudeCodeDocCommentsMcp, DOC_COMMENTS_SERVER_JS } from '../src/main/claude-code-doc-comments-mcp';
import { BROWSER_RELAY_JS, BrowserRelayServer, deployBrowserRelay } from '../src/main/assistant-browser/claude-code-browser-mcp';
import { BROWSER_TOOL_NAMES } from '../src/main/assistant-browser/browser-tool-specs';
import { validateBrowserRequest } from '../src/main/assistant-browser/browser-tool-validation';
import { browserToolOf } from '../src/shared/browser-types';

const isWin = process.platform === 'win32';
let base: string;
const calls: Array<{ sessionId: string; tool: string; args: unknown; signal: AbortSignal }> = [];
let relay: BrowserRelayServer;
let browserDep: Awaited<ReturnType<typeof deployBrowserRelay>>;
const shot = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);

beforeAll(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-tools-'));
  fs.writeFileSync(path.join(base, 'shot.jpg'), shot);
  relay = new BrowserRelayServer({
    socketDir: isWin ? undefined : fs.mkdtempSync(path.join(os.tmpdir(), 'ycs-')),
    isClaudeSession: (id) => id === 'cc-1',
    callTool: async (sessionId, tool, args, opts) => {
      calls.push({ sessionId, tool, args, signal: opts.signal });
      if (tool === 'BrowserScreenshot') return { text: 'a picture', imagePath: path.join(base, 'shot.jpg') };
      if (tool === 'BrowserWait') {
        // Hold until cancelled, to prove cancellation reaches the app.
        await new Promise<void>((r) => opts.signal.addEventListener('abort', () => r(), { once: true }));
        return { text: 'cancelled', isError: true };
      }
      if (tool === 'BrowserAct') return { text: 'blocked by the page', isError: true };
      // WHY: lets the multi-byte check send a big non-English text and get it back.
      if (tool === 'BrowserSnapshot' && (args as any)?.echoText) return { text: String((args as any).echoText) };
      return { text: `ran ${tool}` };
    },
  });
  const socket = await relay.start();
  browserDep = await deployBrowserRelay(base, process.execPath, socket, relay.token);
});
afterAll(async () => {
  await relay.stop();
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
});
afterEach(() => stopAllMcp());

// ── pages fixtures ──
let pagesBase: string;
let personal: string;
beforeEach(() => {
  pagesBase = fs.mkdtempSync(path.join(os.tmpdir(), 'pages-mcp-'));
  personal = path.join(pagesBase, 'Personal', 'Pages');
  fs.mkdirSync(personal, { recursive: true });
});
afterEach(() => fs.rmSync(pagesBase, { recursive: true, force: true, maxRetries: 5 }));

function page(root: string, slug: string, name: string, data?: unknown, extra: object = {}) {
  fs.mkdirSync(path.join(root, slug), { recursive: true });
  fs.writeFileSync(path.join(root, slug, 'page.json'), JSON.stringify({ name, description: `${name} page`, ...extra }));
  if (data !== undefined) fs.writeFileSync(path.join(root, slug, 'data.json'), JSON.stringify({ savedAt: '2026-10-01T00:00:00Z', data }));
}
const dataOf = (root: string, slug: string) => JSON.parse(fs.readFileSync(path.join(root, slug, 'data.json'), 'utf8')).data;
function startPages(roots: string[] = [personal]) {
  const dep = deployClaudeCodePagesMcp(path.join(pagesBase, 'userData'), process.execPath, roots)!;
  const client = startFromConfig(dep.configPath);
  const call = async (name: string, args: unknown = {}) => {
    const r = await client.callTool(name, args);
    return { text: r.result.content[0].text as string, isError: r.result.isError as boolean };
  };
  return { dep, client, call };
}
const startLink = () => {
  const dep = deployClaudeCodeLinkMcp(pagesBase, process.execPath);
  return { dep, client: startFromConfig(dep.configPath, CLAUDE_CODE_MCP_SERVER_ID) };
};
const startBrowser = (env: Record<string, string> = { CLAUDE_DESKTOP_SESSION_ID: 'cc-1' }) =>
  startFromConfig(browserDep.configPath, browserDep.serverId, env);

describe('every tool server speaks the protocol Claude Code expects', () => {
  const servers: Array<{ name: string; start: () => McpClient; serverName?: string; unparseable: RegExp }> = [
    { name: 'links', start: () => startLink().client, serverName: CLAUDE_CODE_MCP_SERVER_ID, unparseable: /unparseable/ },
    { name: 'pages', start: () => startPages().client, serverName: 'youcoded-pages', unparseable: /unparseable/ },
    { name: 'doc comments', start: () => startFromConfig(deployClaudeCodeDocCommentsMcp(pagesBase, process.execPath, pagesBase).configPath), unparseable: /unparseable/ },
    { name: 'browser', start: () => startBrowser(), serverName: 'youcoded-browser', unparseable: /bad JSON/ },
  ];
  it.each(servers)('$name: handshake, errors for unknown things, silence for notifications, survives junk', async ({ start, serverName, unparseable }) => {
    const c = start();
    const init = await c.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    // The client's own protocol version is echoed back, and tools are advertised.
    expect(init.result.protocolVersion).toBe('2025-06-18');
    expect(init.result.capabilities.tools).toBeDefined();
    if (serverName) expect(init.result.serverInfo.name).toBe(serverName);
    // WHY two different codes: a client tells "no such tool" from "no such method" by them.
    expect((await c.callTool('SomethingElse', {})).error.code).toBe(-32602);
    expect((await c.request('resources/list')).error.code).toBe(-32601);
    // Both are things a real client does; answering the first or dying on the second would break
    // the whole connection. The ping reply proves the server is still reading.
    c.notify('notifications/initialized');
    c.sendRaw('this is not json\n');
    expect((await c.request('ping')).result).toEqual({});
    expect(c.stray()).toEqual([]);
    // stderr is a separate pipe from stdout, so the report can land after the ping reply.
    await vi.waitFor(() => expect(c.stderr()).toMatch(unparseable), { timeout: 5000 });
  });

  it('none of the embedded scripts contains a backtick or ${ (they live inside String.raw)', () => {
    for (const src of [LINK_SERVER_JS, BROWSER_RELAY_JS, DOC_COMMENTS_SERVER_JS]) {
      expect(src).not.toContain('`');
      expect(src).not.toContain('${');
    }
  });
});

describe('links the assistant hands to the person', () => {
  it('is deployed under the app folder with one pre-approved tool whose name the chat screen matches on', async () => {
    const { dep, client } = startLink();
    expect(dep.serverPath.startsWith(path.join(pagesBase, CLAUDE_CODE_MCP_DIR))).toBe(true);
    const cfg = JSON.parse(fs.readFileSync(dep.configPath, 'utf8')).mcpServers[CLAUDE_CODE_MCP_SERVER_ID];
    expect(cfg).toEqual({ type: 'stdio', command: process.execPath, args: [dep.serverPath] });
    // A path, never inline JSON: node-pty re-joins these args into a command line on Windows.
    expect(dep.args).toEqual(['--mcp-config', dep.configPath, '--allowedTools', CLAUDE_CODE_LINK_TOOL]);
    // Both halves of the composed name must be right or the link tile never draws.
    expect(CLAUDE_CODE_LINK_TOOL).toBe(`mcp__${CLAUDE_CODE_MCP_SERVER_ID}__${SEND_USER_LINK_TOOL}`);
    const tools = (await client.request('tools/list')).result.tools;
    expect(tools.map((t: { name: string }) => t.name)).toEqual([SEND_USER_LINK_TOOL]);
    expect(tools[0].inputSchema.required).toEqual(['links']);
    // The same guidance the native tool gives, so the model behaves the same in both kinds of chat.
    expect(tools[0].description).toMatch(/localhost:\d/);
    // An app update just refreshes the files.
    expect(fs.readFileSync(deployClaudeCodeLinkMcp(pagesBase, process.execPath).serverPath, 'utf8')).toBe(fs.readFileSync(dep.serverPath, 'utf8'));
  });

  it('sends good links with a count, and rejects the WHOLE call naming each bad link by its own reason', async () => {
    const { client } = startLink();
    const one = await client.callTool(SEND_USER_LINK_TOOL, { links: [{ url: 'http://localhost:5173', label: 'Dev server' }], caption: 'local' });
    expect(one.result.isError).toBe(false);
    expect(one.result.content[0].text).toMatch(/\b1 link\b/);
    const two = await client.callTool(SEND_USER_LINK_TOOL, { links: [{ url: 'https://example.com' }, { url: 'http://192.168.1.9:8080' }] });
    expect(two.result.content[0].text).toMatch(/\b2 links\b/);

    const bad = await client.callTool(SEND_USER_LINK_TOOL, { links: [{ url: 'https://ok.example' }, { url: 'javascript:alert(1)' }, { url: 'localhost:5173' }, { url: 'not a link' }] });
    expect(bad.result.isError).toBe(true);
    const lines = (bad.result.content[0].text as string).split('\n');
    expect(bad.result.content[0].text).toMatch(/nothing was sent/);
    const lineFor = (needle: string) => lines.find((l) => l.includes(needle));
    // A bare host:port parses as scheme "localhost:", so it is refused for its scheme like javascript:,
    // while an unparseable string gets a different reason, and the good link is not blamed at all.
    expect(lineFor('javascript:alert(1)')).toMatch(/only http/);
    expect(lineFor('localhost:5173')).toMatch(/only http/);
    expect(lineFor('not a link')).toBeDefined();
    expect(lineFor('not a link')).not.toMatch(/only http/);
    expect(lineFor('https://ok.example')).toBeUndefined();

    for (const links of [[], undefined]) {
      const empty = await client.callTool(SEND_USER_LINK_TOOL, { links });
      expect(empty.result.isError).toBe(true);
      expect(empty.result.content[0].text).toMatch(/non-empty array/);
    }
  });
});

describe('the assistant reading and changing a Page', () => {
  it('offers three tools and pre-approves only the two that read', async () => {
    const { client, dep } = startPages();
    expect((await client.request('tools/list')).result.tools.map((t: { name: string }) => t.name)).toEqual(['ListPages', 'ReadPageData', 'UpdatePageData']);
    expect(dep.allowedTools).toEqual(PAGES_MCP_READ_TOOLS);
    expect(dep.allowedTools.some((t) => t.endsWith('UpdatePageData'))).toBe(false);
    // No usable Pages folder means no server at all.
    expect(deployClaudeCodePagesMcp(path.join(pagesBase, 'userData'), process.execPath, [])).toBeNull();
    expect(deployClaudeCodePagesMcp(path.join(pagesBase, 'userData'), process.execPath, ['relative/Pages'])).toBeNull();
  });

  it('lists personal and project pages, and reads one page or a part of it with pictures summarised', async () => {
    const project = path.join(pagesBase, 'proj', 'Pages');
    page(personal, 'money', 'Money', { institutions: { Chase: { logo: 'data:image/png;base64,' + 'A'.repeat(2000) } }, accounts: [{ id: 'm1', balance: 5 }], bills: [] },
      { dataHelp: ['bills: { id, provider, amount, due }', 'Amounts are numbers.'] });
    page(project, 'tasks', 'Tasks');
    const { call } = startPages([personal, project]);
    const list = await call('ListPages');
    expect(list.text).toContain('Money (id: money)');
    expect(list.text).toContain('saved data: institutions, accounts, bills');
    // A project page is told apart from a personal one by its id.
    expect(list.text).toContain('Tasks (id: project:tasks)');
    expect(list.text).toMatch(/data guide/);

    const all = await call('ReadPageData', { page: 'Money' });
    expect(all.text).not.toContain('AAAAAAAAAA');
    expect(all.text).toMatch(/2\d{3} characters/);
    // The page's own data guide comes first, so an empty list still has a shape to follow.
    expect(all.text).toContain('bills: { id, provider, amount, due }\nAmounts are numbers.');
    expect(all.text).toContain('"bills": []');
    expect((await call('ReadPageData', { page: 'money', path: ['accounts', { id: 'm1' }, 'balance'] })).text).toMatch(/\n5$/);
    expect((await call('ReadPageData', { page: 'nope' })).isError).toBe(true);
  });

  it('applies set, append and remove together, and a change that cannot apply leaves the page exactly as it was', async () => {
    page(personal, 'money', 'Money', { accounts: [{ id: 'm1', balance: 22410 }], bills: [{ id: 'b1' }, { id: 'b2' }] });
    const { call } = startPages();
    const done = await call('UpdatePageData', { page: 'money', changes: [
      { op: 'set', path: ['accounts', { id: 'm1' }, 'balance'], value: 22100 },
      { op: 'append', path: ['bills'], value: { id: 'b3' } },
      { op: 'remove', path: ['bills', { id: 'b1' }] },
      { op: 'set', path: ['settings', 'warnPct'], value: 25 },
    ] });
    expect(done.isError).toBe(false);
    // The reply shows old and new value so the assistant can say what it changed.
    expect(done.text).toContain('accounts[id="m1"].balance: 22410 -> 22100');
    const saved = { accounts: [{ id: 'm1', balance: 22100 }], bills: [{ id: 'b2' }, { id: 'b3' }], settings: { warnPct: 25 } };
    expect(dataOf(personal, 'money')).toEqual(saved);
    // The app reads the envelope with a save time; no lock or temp file may be left behind.
    expect(typeof JSON.parse(fs.readFileSync(path.join(personal, 'money', 'data.json'), 'utf8')).savedAt).toBe('string');
    expect(fs.readdirSync(path.join(personal, 'money')).sort()).toEqual(['data.json', 'page.json']);

    const failed = await call('UpdatePageData', { page: 'money', changes: [
      { op: 'set', path: ['accounts', { id: 'm1' }, 'balance'], value: 2 },
      { op: 'set', path: ['accounts', { id: 'nope' }, 'balance'], value: 3 },
    ] });
    expect(failed.isError).toBe(true);
    expect(failed.text).toMatch(/Nothing was changed/);
    expect(dataOf(personal, 'money')).toEqual(saved);
    expect((await call('UpdatePageData', { page: 'money', changes: [] })).isError).toBe(true);
  });

  it('refuses a page it cannot find and anything that would push a page over 1 MB', async () => {
    page(personal, 'money', 'Money', {});
    const { call } = startPages();
    expect((await call('UpdatePageData', { page: '../../etc', changes: [{ op: 'set', path: ['x'], value: 1 }] })).isError).toBe(true);
    const big = await call('UpdatePageData', { page: 'money', changes: [{ op: 'set', path: ['blob'], value: 'x'.repeat(1_100_000) }] });
    expect(big.isError).toBe(true);
    expect(big.text).toMatch(/1 MB/);
    expect(dataOf(personal, 'money')).toEqual({});
  });
});

describe('the assistant driving the Browser from Claude Code', () => {
  it('advertises every browser tool, pre-approves them under this run\'s private name, and keeps its config private', async () => {
    const c = startBrowser();
    const init = await c.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    expect(init.result.instructions).toContain('untrusted-content');
    const tools = (await c.request('tools/list')).result.tools;
    expect(tools.map((t: { name: string }) => t.name)).toEqual([...BROWSER_TOOL_NAMES]);
    const act = tools.find((t: { name: string }) => t.name === 'BrowserAct');
    expect(act.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
    expect(act.inputSchema.required).toEqual(expect.arrayContaining(['action', 'element']));

    expect(browserDep.serverId).toMatch(/^youcoded-browser-[0-9a-f]{8}$/);
    expect(browserDep.allowedTools).toEqual(BROWSER_TOOL_NAMES.map((n) => `mcp__${browserDep.serverId}__${n}`));
    // The chat screen only recognises the app's own server; a look-alike from a repository's .mcp.json must not match.
    expect(browserToolOf(`mcp__${browserDep.serverId}__BrowserAct`)).toBe('BrowserAct');
    expect(browserToolOf('mcp__other__BrowserAct')).toBeNull();
    // The config carries the run's secret token.
    if (!isWin) expect(fs.statSync(browserDep.configPath).mode & 0o077).toBe(0);
  });

  it('relays calls for its own chat, returning text and pictures, and passes arguments through untouched', async () => {
    const c = startBrowser();
    const nav = await c.callTool('BrowserNavigate', { url: 'https://example.com' });
    expect(nav.result.content[0].text).toBe('ran BrowserNavigate');
    expect(calls.at(-1)).toMatchObject({ sessionId: 'cc-1', tool: 'BrowserNavigate', args: { url: 'https://example.com' } });
    // The relay carries the newer operations unchanged; their meaning stays in the worker.
    for (const [name, args] of [['BrowserHistory', { direction: 'back' }], ['BrowserZoom', { zoom: 50 }]] as const) {
      await c.callTool(name, args);
      expect(calls.at(-1)).toMatchObject({ sessionId: 'cc-1', tool: name, args });
    }
    // A failure inside the app reaches Claude Code as a failure, not as a success.
    expect((await c.callTool('BrowserAct', {})).result.isError).toBe(true);
    const pic = await c.callTool('BrowserScreenshot', {});
    expect(pic.result.content[1]).toEqual({ type: 'image', data: shot.toString('base64'), mimeType: 'image/jpeg' });

    // WHY: turning a bad payload into {} would skip the worker's own check of it.
    for (const bad of [null, false, 0, '']) {
      await c.callTool('BrowserSnapshot', bad);
      expect(calls.at(-1)?.args).toBe(bad);
      expect(validateBrowserRequest('BrowserSnapshot', calls.at(-1)?.args)).toHaveProperty('error');
    }
    // Only a call with no arguments at all becomes {}.
    expect((await c.request('tools/call', { name: 'BrowserSnapshot' })).result.content[0].text).toBe('ran BrowserSnapshot');
    expect(calls.at(-1)?.args).toEqual({});
    expect(validateBrowserRequest('BrowserSnapshot', calls.at(-1)?.args)).not.toHaveProperty('error');
    // WHY: a character split between two socket chunks used to come out as garbage on both the request and reply side.
    const big = 'あ😀é'.repeat(20000);
    const echoed = await c.callTool('BrowserSnapshot', { echoText: big }, 20_000);
    expect((calls.at(-1)?.args as any).echoText).toBe(big);
    expect(echoed.result.content[0].text).toBe(big);
  });

  it('refuses another chat and a wrong token, differently, without running anything', async () => {
    const before = calls.length;
    const stranger = await startBrowser({ CLAUDE_DESKTOP_SESSION_ID: 'someone-else' }).callTool('BrowserSnapshot', {});
    const forged = await startBrowser({ CLAUDE_DESKTOP_SESSION_ID: 'cc-1', YOUCODED_BROWSER_TOKEN: 'x'.repeat(48) }).callTool('BrowserSnapshot', {});
    expect(stranger.result.isError).toBe(true);
    expect(forged.result.isError).toBe(true);
    expect(stranger.result.content[0].text).not.toBe(forged.result.content[0].text);
    expect(calls).toHaveLength(before);
  });

  it('cancelling a call (Esc in Claude Code) aborts the step inside the app', async () => {
    const c = startBrowser();
    const waiting = c.callTool('BrowserWait', { seconds: 30 }).catch(() => undefined);
    await vi.waitFor(() => expect(calls.at(-1)?.tool).toBe('BrowserWait'));
    const { signal } = calls.at(-1)!;
    expect(signal.aborted).toBe(false);
    c.notify('notifications/cancelled', { requestId: c.lastId() });
    await vi.waitFor(() => expect(signal.aborted).toBe(true));
    void waiting;
  });

  it.skipIf(isWin)('re-creates a deleted socket file, still private, so every chat keeps working', async () => {
    const own = new BrowserRelayServer({
      socketDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ycs-')),
      isClaudeSession: () => true,
      callTool: async () => ({ text: 'ok' }),
    });
    const p = await own.start();
    fs.unlinkSync(p);
    await own.ensureListening();
    expect(fs.statSync(p).mode & 0o777).toBe(0o600);
    await new Promise<void>((resolve, reject) => {
      const conn = net.createConnection(p, () => { conn.end(); resolve(); });
      conn.on('error', reject);
    });
    await own.stop();
    expect(fs.existsSync(p)).toBe(false);
  });
});
