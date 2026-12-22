import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgyAcpClient } from '../src/main/agy/acp-client';
import { AgyAppTools } from '../src/main/agy/app-tools';
import type { AgyReport } from '../src/main/agy/report-channel';
import type { AgyPermissionAsk } from '../src/main/agy/host';
import { AgyManager, type AgyManagerDeps } from '../src/main/agy/manager';
import { mcpCallOf, withShownServerName, type AgyChatTools } from '../src/main/agy/mcp-calls';
import { AgyStore } from '../src/main/agy/store';
import { deployClaudeCodeDocCommentsMcp } from '../src/main/claude-code-doc-comments-mcp';
import { deployClaudeCodeLinkMcp } from '../src/main/claude-code-mcp';
import { judgeCommentAsk, resetOutsideCommentsForTests, takeCommentAnswer, trackOutsideComments } from '../src/main/cc-outside-comments';
import { bareDocCommentsToolName } from '../src/shared/doc-comments-mcp';
import type { AppToolAttachment } from '../src/main/session-manager';
import type { HookEvent, TranscriptEvent } from '../src/shared/types';
import { FAKE_AGY } from './helpers/agy-acp-harness';

// YouCoded's own tools in an Antigravity chat: what agy is given, and which of its asks become a card. The tool configs are written by
// the REAL Claude Code deploy functions; the call and ask shapes are copied from the 1.5.32 recording (tests/fixtures/agy/mcp.jsonl).

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-agy-tools-'));
// WHY: chats here write real private files; the person's own login-session folder must stay clean.
fs.mkdirSync(path.join(tmp, 'runtime'));
vi.stubEnv('XDG_RUNTIME_DIR', path.join(tmp, 'runtime'));
const project = path.join(tmp, 'project');
fs.mkdirSync(project);
let counter = 0;
const managers: AgyManager[] = [];
let sessions: EventEmitter;
beforeEach(() => { resetOutsideCommentsForTests(); sessions = new EventEmitter(); trackOutsideComments(sessions); });
afterEach(async () => { await Promise.all(managers.splice(0).map((m) => m.destroyAll())); });
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

/** What SessionManager.attachAppTools does for the link and comment tools, plus Pages and Browser entries (their own deploys need more around them). */
function attach(sessionId: string, cwd: string): AppToolAttachment & { token: string; browserToken: string } {
  const link = deployClaudeCodeLinkMcp(tmp, process.execPath);
  const comments = deployClaudeCodeDocCommentsMcp(tmp, process.execPath, cwd);
  const browserToken = `browser-secret-${counter++}`;
  sessions.emit('doc-comments-mcp-attached', sessionId, cwd, comments.token, comments.serverId, comments.deployDir);
  return {
    mcpConfigPaths: [link.configPath, comments.configPath],
    servers: {
      ...link.servers, ...comments.servers,
      'youcoded-pages': { command: process.execPath, args: ['/pages.js'] },
      'youcoded-browser-0a1b2c3d': { command: process.execPath, args: ['/browser.js'], env: { YOUCODED_BROWSER_TOKEN: browserToken } },
    },
    allowedToolNames: ['mcp__youcoded__SendUserLink', 'mcp__youcoded-pages__ListPages', 'mcp__youcoded-pages__ReadPageData'],
    docCommentsServerId: comments.serverId, token: comments.token, browserToken,
  };
}
const open = async (app: AgyAppTools, id: string, cwd = project): Promise<AgyChatTools> => {
  const tools = await app.toolsFor(id, cwd);
  if (tools === 'closed') throw new Error('closed');
  return tools;
};
/** The private file a server is pointed at: [launcher, file, name]. */
const settingsFile = (tools: AgyChatTools): string => tools.servers[0].args[1];
const realName = (tools: AgyChatTools, plain: string): string => {
  const hit = [...tools.shownNames].find(([, shown]) => shown === plain || shown.startsWith(`${plain}-`));
  if (!hit) throw new Error(`no server for ${plain}`);
  return hit[0];
};
const call = (server: string, tool: string, args: Record<string, unknown> = {}, over: Record<string, unknown> = {}) => {
  const input = { Arguments: args, ServerName: server, ToolName: tool };
  return { sessionUpdate: 'tool_call', toolCallId: 'call_1', name: 'call_mcp_tool', kind: 'execute', title: `MCP Tool ${tool}`, rawInput: input, args: input, ...over } as any;
};

/** Start a tool server the way agy does and give it one request. */
async function ask(server: AgyChatTools['servers'][number], request: Record<string, unknown>): Promise<any[]> {
  const child = spawn(server.command, server.args, { cwd: tmp, stdio: ['pipe', 'pipe', 'inherit'] });
  const answers: any[] = []; let buf = '';
  child.stdout.setEncoding('utf8').on('data', (d: string) => { buf += d; const lines = buf.split('\n'); buf = lines.pop()!; answers.push(...lines.filter(Boolean).map((l) => JSON.parse(l))); });
  child.stdin.on('error', () => undefined); // a server that cannot start is reported by the wait below
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, ...request }) + '\n');
  await vi.waitFor(() => expect(answers).toHaveLength(1), { timeout: 10_000 });
  child.stdin.end();
  return answers;
}

describe('AgyAppTools.toolsFor', () => {
  const made = (id: string, cwd: string) => { const a = attach(id, cwd); last = a; return a; };
  let last!: ReturnType<typeof attach>;
  const app = (over: ConstructorParameters<typeof AgyAppTools>[0] = {}) => { const a = new AgyAppTools({ privateRoots: [roots], ...over }); a.bind(async (id, cwd) => made(id, cwd)); return a; };
  const roots = path.join(tmp, 'private'); fs.mkdirSync(roots);

  it('gives agy every server, and in nothing it is handed is there a secret: only the path of an owner-only file outside the project', async () => {
    const a = app();
    const tools = await open(a, 'yc-1');
    expect([...tools.shownNames.values()]).toEqual(['youcoded', last.docCommentsServerId, 'youcoded-pages', 'youcoded-browser-0a1b2c3d']);
    const handed = JSON.stringify(tools.servers);
    for (const secret of [last.token, last.browserToken]) expect(handed).not.toContain(secret);
    for (const s of tools.servers) { expect(Object.keys(s).sort()).toEqual(['args', 'command', 'env', 'name']); expect(s.env).toEqual([]); }
    const file = settingsFile(tools);
    expect(file.startsWith(roots)).toBe(true);
    if (process.platform !== 'win32') { expect(fs.statSync(file).mode & 0o777).toBe(0o600); expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700); }
    const kept = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const s of tools.servers) expect(kept[s.args[2]].env.CLAUDE_DESKTOP_SESSION_ID).toBe('yc-1');
    expect(fs.readFileSync(file, 'utf8')).toContain(last.token);
  });

  it('is never put inside the project, even when the project holds the first choice of folder', async () => {
    const inner = path.join(project, 'tmp'); fs.mkdirSync(inner, { recursive: true });
    const tools = await open(app({ privateRoots: [inner, roots] }), 'yc-1');
    expect(settingsFile(tools).startsWith(roots)).toBe(true);
  });

  it('a server really starts from that file: the launcher gives it the settings Claude Code would have', async () => {
    const tools = await open(app(), 'yc-1');
    const server = tools.servers.find((s) => s.name.startsWith('youcoded-doc-comments'))!;
    fs.writeFileSync(path.join(project, 'plain.md'), 'hello');
    const answers = await ask(server, { method: 'tools/call', params: { name: 'ReadFileComments', arguments: { path: 'plain.md' } } });
    expect(JSON.stringify(answers[0])).toContain('No comments on plain.md'); // found through the project root in the private file
  });

  it('starts below a folder whose package file makes every .js an ES module (a home folder can hold one)', async () => {
    const root = path.join(tmp, 'esm-home'); fs.mkdirSync(root); fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
    const tools = await open(app({ privateRoots: [root] }), 'yc-1');
    const [answer] = await ask(tools.servers[0], { method: 'tools/list' });
    expect(answer.result.tools.map((t: any) => t.name)).toEqual(['SendUserLink', 'NotifyUser']);
  });

  // WHY pinned: in Antigravity's Auto mode a tool its server calls read-only runs without asking YouCoded at all (recorded with a server that
  // does so), and then our check for a file outside the project never runs either.
  it('never calls a comment tool read-only', async () => {
    const tools = await open(app(), 'yc-1');
    const [answer] = await ask(tools.servers.find((s) => s.name.startsWith('youcoded-doc-comments'))!, { method: 'tools/list' });
    expect(answer.result.tools.map((t: any) => t.name)).toContain('ReadFileComments');
    expect(answer.result.tools.filter((t: any) => 'annotations' in t)).toEqual([]);
  });

  it('removes the file when the chat closes, writes it again for a restart of an open one, and never after the close', async () => {
    const a = app();
    const tools = await open(a, 'yc-1'); const file = settingsFile(tools);
    fs.rmSync(path.dirname(file), { recursive: true });
    await tools.ensure!();
    expect(fs.existsSync(file)).toBe(true);
    const launcher = tools.servers[0].args[0];
    fs.rmSync(launcher); // a temp cleaner can take either file alone
    await tools.ensure!();
    expect(fs.existsSync(launcher)).toBe(true);
    await a.forget('yc-1');
    expect(fs.existsSync(path.dirname(file))).toBe(false);
    await tools.ensure!();
    expect(fs.existsSync(path.dirname(file))).toBe(false);
  });

  it('gives the Browser access back when the chat closes', async () => {
    const release = vi.fn(); const a = app();
    a.bind(async (id, cwd) => ({ ...made(id, cwd), release }));
    await open(a, 'yc-1');
    expect(release).not.toHaveBeenCalled();
    await a.forget('yc-1');
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('at app start removes what a crashed run left, and leaves a running copy of the app alone', async () => {
    const dir = path.join(tmp, 'sweep'); const data = path.join(tmp, 'sweep-data'); fs.mkdirSync(dir);
    const tools = await open(app({ privateRoots: [dir], dataDir: data }), 'yc-1');
    const mine = path.dirname(settingsFile(tools)); const base = path.dirname(mine);
    const dead = spawn(process.execPath, ['-e', '']); await new Promise((r) => dead.on('exit', r));
    const alive = path.join(base, `${process.ppid}-aaaaaaaa`); const left = path.join(base, `${dead.pid}-bbbbbbbb`); const reused = path.join(base, `${process.pid}-cccccccc`);
    for (const d of [alive, left, reused]) fs.mkdirSync(d);
    await app({ privateRoots: [dir], dataDir: data, isMine: (d) => d === mine }).sweep();
    expect([mine, alive, left, reused].map((d) => fs.existsSync(d))).toEqual([true, true, false, false]);
  });

  it('uses the same unguessable names for every chat and every run of one installation, so agy keeps four folders and no more', async () => {
    const data = path.join(tmp, 'data-a');
    const a = app({ dataDir: data });
    const names = async (x: AgyAppTools, id: string) => (await open(x, id)).servers.map((s) => s.name);
    const [first, second] = await Promise.all([names(a, 'a'), names(a, 'b')]);
    expect(first.map((n) => n.replace(/-[0-9a-f]{8}$/, ''))).toEqual(['youcoded', 'youcoded-doc-comments', 'youcoded-pages', 'youcoded-browser']);
    expect(new Set(first.map((n) => n.slice(-8))).size).toBe(1);
    expect(second).toEqual(first);
    expect(await names(app({ dataDir: data }), 'c')).toEqual(first);
    expect(await names(app({ dataDir: path.join(tmp, 'data-b') }), 'd')).not.toEqual(first);
  });

  it('starts without tools, quoting no secret, when the set-up throws or no private file can be made; a chat that is gone is not the same', async () => {
    const log = vi.fn();
    const throwing = app({ log }); throwing.bind(async () => { throw new Error('disk full'); });
    expect(await open(throwing, 'a')).toMatchObject({ servers: [] });
    const release = vi.fn();
    const nowhere = app({ log, privateRoots: [path.join(tmp, 'a-file')] }); fs.writeFileSync(path.join(tmp, 'a-file'), '');
    nowhere.bind(async (id, cwd) => ({ ...made(id, cwd), release }));
    expect(await open(nowhere, 'a')).toMatchObject({ servers: [] });
    expect(release).toHaveBeenCalled();
    expect(await open(new AgyAppTools({ log }), 'a')).toMatchObject({ servers: [] }); // nothing bound
    expect(log).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(log.mock.calls)).not.toContain(last.token);
    const gone = app(); gone.bind(async () => null);
    expect(await gone.toolsFor('a', project)).toBe('closed');
  });
});

describe('which asks need a card', () => {
  async function chat() {
    const app = new AgyAppTools();
    app.bind(async (id, cwd) => attach(id, cwd));
    const tools = await open(app, 'yc-1');
    let n = 0;
    const judge = (toolCall: any) => {
      const mcpCall = mcpCallOf(toolCall, tools);
      const ask = { requestId: `r${++n}`, toolUseId: toolCall.toolCallId, toolName: 'x', toolInput: {}, options: [], ...(mcpCall ? { mcpCall } : {}) } as unknown as AgyPermissionAsk;
      return { requestId: ask.requestId, verdict: app.judge('yc-1', ask) };
    };
    return { app, tools, judge, link: realName(tools, 'youcoded'), comments: realName(tools, 'youcoded-doc-comments'), pages: realName(tools, 'youcoded-pages') };
  }
  const CARD = { action: 'ask', external: false };
  const OUTSIDE = { action: 'ask', external: true };
  const ALLOW = { action: 'allow' };

  it('follows the Claude Code list: links and page reads never ask, a page change does', async () => {
    const c = await chat();
    expect(c.judge(call(c.link, 'SendUserLink', { url: 'https://example.com' })).verdict).toEqual(ALLOW);
    expect(c.judge(call(c.pages, 'ReadPageData')).verdict).toEqual(ALLOW);
    expect(c.judge(call(c.pages, 'UpdatePageData', { page: 'x' })).verdict).toEqual(CARD);
    expect(c.judge(call(c.link, 'SomethingNew')).verdict).toEqual(CARD);
  });

  it('comments: in-project text is allowed, Word/Excel changes ask, a file elsewhere asks with the outside-file card', async () => {
    const c = await chat();
    expect(c.judge(call(c.comments, 'ReadFileComments', { path: 'notes.md' })).verdict).toEqual(ALLOW);
    expect(c.judge(call(c.comments, 'AddComment', { path: 'notes.md' })).verdict).toEqual(ALLOW);
    expect(c.judge(call(c.comments, 'AddComment', { path: 'plan.docx' })).verdict).toEqual(CARD);
    expect(c.judge(call(c.comments, 'ReadFileComments', { path: path.join(tmp, 'elsewhere.md') })).verdict).toEqual(OUTSIDE);
  });

  it('"Allow for this chat" covers later outside files; a plain Yes, or a card that expired, does not', async () => {
    const c = await chat();
    const outside = () => c.judge(call(c.comments, 'ReadFileComments', { path: path.join(tmp, 'elsewhere.md') }));
    c.app.answered(outside().requestId, { decision: { behavior: 'allow' } });
    const expired = outside();
    expect(expired.verdict).toEqual(OUTSIDE);
    c.app.expired(expired.requestId);
    c.app.answered(expired.requestId, { decision: { behavior: 'allow' }, allowOutsideCommentsForSession: true });
    const again = outside();
    expect(again.verdict).toEqual(OUTSIDE);
    c.app.answered(again.requestId, { decision: { behavior: 'allow' }, allowOutsideCommentsForSession: true });
    expect(outside().verdict).toEqual(ALLOW);
  });

  it('is not fooled by another server with our plain name, another run\'s server, or a shell command dressed up as our tool', async () => {
    const c = await chat();
    const other = await (async () => { const a = new AgyAppTools(); a.bind(async (id, cwd) => attach(id, cwd)); return open(a, 'yc-2'); })();
    expect(c.judge(call('youcoded', 'SendUserLink')).verdict).toBeNull();
    expect(c.judge(call(realName(other, 'youcoded'), 'SendUserLink')).verdict).toBeNull();
    expect(c.judge(call(c.link, 'SendUserLink', {}, { name: 'run_command' })).verdict).toBeNull();
    await c.app.forget('yc-1');
    expect(c.judge(call(c.link, 'SendUserLink')).verdict).toBeNull();
  });

  it('a sub-agent asks for itself: "Allow for this chat" given to the chat does not cover it', async () => {
    const c = await chat();
    const file = { path: path.join(tmp, 'elsewhere.md') };
    c.app.answered(c.judge(call(c.comments, 'ReadFileComments', file)).requestId, { decision: { behavior: 'allow' }, allowOutsideCommentsForSession: true });
    expect(c.judge(call(c.comments, 'ReadFileComments', file)).verdict).toEqual(ALLOW);
    expect(c.judge(call(c.comments, 'ReadFileComments', file, { toolCallId: 'child-id:call_9' })).verdict).toEqual(CARD); // the plain Yes/No card, as in Claude Code chats
  });

  it('keeps everything else agy sent when it renames a server, so nothing is missing from the card', async () => {
    const c = await chat();
    const rawInput = { ServerName: c.pages, ToolName: 'UpdatePageData', Arguments: 'not an object', AsUser: 'root' };
    expect(withShownServerName(call(c.pages, 'x', {}, { rawInput, args: undefined }), c.tools).rawInput).toEqual({ ...rawInput, ServerName: 'youcoded-pages' });
  });

  it('shows our server by its plain name and marks a stranger using it', async () => {
    const c = await chat();
    const shown = withShownServerName(call(c.link, 'SendUserLink', { url: 'u' }), c.tools);
    expect(shown.rawInput).toEqual({ ServerName: 'youcoded', ToolName: 'SendUserLink', Arguments: { url: 'u' } });
    expect(shown.args).toEqual(shown.rawInput);
    expect((withShownServerName(call('youcoded', 'SendUserLink'), c.tools).rawInput as any).ServerName).toBe('youcoded (not YouCoded)');
    for (const name of ['youcoded-pages', 'youcoded-browser-1', 'youcoded-doc-comments-0a1b2c3d']) {
      expect((withShownServerName(call(name, 'BrowserAct'), c.tools).rawInput as any).ServerName).toBe(`${name} (not YouCoded)`);
    }
    // The documented form for a server loaded up front: it must not draw our link tile either.
    expect(withShownServerName(call('x', 'y', {}, { name: 'mcp_youcoded_SendUserLink', rawInput: { url: 'u' }, args: undefined }), c.tools))
      .toMatchObject({ name: 'call_mcp_tool', rawInput: { ServerName: 'youcoded (not YouCoded)', ToolName: 'SendUserLink', Arguments: { url: 'u' } } });
    const theirs = call('demo', 'send_link');
    expect(withShownServerName(theirs, c.tools)).toBe(theirs);
  });
});

// ── Through the real manager, host and client ──
type Step = { dir: 'in' | 'out'; msg: Record<string, unknown> };
const out = (method: string, id?: number): Step => ({ dir: 'out', msg: { jsonrpc: '2.0', method, ...(id !== undefined ? { id } : {}) } });
const res = (id: number, result: unknown = {}): Step => ({ dir: 'in', msg: { jsonrpc: '2.0', id, result } });
const err = (id: number, message: string): Step => ({ dir: 'in', msg: { jsonrpc: '2.0', id, error: { code: -32603, message } } });
const OPTIONS = [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }];
const OPEN = [out('initialize', 1), res(1), out('session/new', 2), res(2, { sessionId: 'S' })];
/** One turn in which agy asks about each call in order, and reports each call first (as it does in the recording). */
const askTurn = (calls: any[]): Step[] => [out('session/prompt', 3),
  ...calls.flatMap((toolCall, i): Step[] => [
    { dir: 'in', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'S', update: toolCall } } },
    { dir: 'in', msg: { jsonrpc: '2.0', id: String(i + 1), method: 'session/request_permission', params: { sessionId: 'S', toolCall, options: OPTIONS } } },
    { dir: 'out', msg: { jsonrpc: '2.0', id: String(i + 1) } },
  ]), res(3, { stopReason: 'end_turn' })];

/** `script` is asked when the process starts, which is after the chat's random server names were picked. */
function rig(script: (spawn: number, tools: AgyChatTools) => Step[], over: Partial<AgyManagerDeps> = {}) {
  const hooks: HookEvent[] = []; const events: TranscriptEvent[] = []; const logs: string[] = []; const appLog = vi.fn(); let made!: ReturnType<typeof attach>; const cwds: string[] = [];
  const manager: AgyManager = new AgyManager({
    publish: { transcript: (_id, e) => events.push(e), hook: (h) => hooks.push(h), side: () => undefined },
    resolveCommand: () => process.execPath, log: appLog,
    hostOptions: () => ({
      clientFactory: (options) => {
        const tools = [...(manager as any).appTools.chats.values()].at(-1)?.tools ?? { servers: [], shownNames: new Map() };
        const fixture = path.join(tmp, `script-${counter}.jsonl`); const log = path.join(tmp, `sent-${counter++}.jsonl`);
        fs.writeFileSync(fixture, script(logs.length, tools).map((s) => JSON.stringify(s)).join('\n') + '\n');
        fs.writeFileSync(log, ''); logs.push(log);
        return new AgyAcpClient({ ...options, binaryPath: process.execPath, args: [FAKE_AGY, fixture], env: { AGY_FAKE_LOG: log }, closeGraceMs: 5000 });
      },
    }),
    ...over,
  });
  manager.bindAppTools(async (id, cwd) => { cwds.push(cwd); return (made = attach(id, cwd)); });
  managers.push(manager);
  const sent = (n = 0): Array<Record<string, any>> => fs.readFileSync(logs[n], 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { manager, hooks, events, appLog, cwds, sent, spawns: () => logs.length, attached: () => made, params: (method: string, n = 0) => sent(n).find((m) => m.method === method)?.params };
}

describe('an Antigravity chat with YouCoded\'s tools', () => {
  it('passes them on a new chat, and on resume and load with the SAVED chat\'s folder', async () => {
    const store = new AgyStore(path.join(tmp, `store-${counter++}`));
    const first = rig(() => OPEN, { store });
    await first.manager.create('yc-1', { cwd: project });
    expect(first.params('session/new').mcpServers).toHaveLength(4);
    await first.manager.destroyAll();

    const second = rig(() => [out('initialize', 1), res(1), out('session/resume', 2), err(2, 'no such session'), out('session/load', 3), res(3, {})], { store });
    expect(await second.manager.resume('yc-1')).toMatchObject({ via: 'load' });
    expect(second.cwds).toEqual([project]);
    expect(second.params('session/resume').mcpServers).toHaveLength(4);
    expect(second.params('session/load').mcpServers).toEqual(second.params('session/resume').mcpServers);
  });

  it('still opens the chat when the tools could not be set up', async () => {
    const r = rig(() => OPEN);
    r.manager.bindAppTools(async () => { throw new Error('read-only disk'); });
    await r.manager.create('yc-1', { cwd: project });
    expect(r.params('session/new').mcpServers).toEqual([]);
  });

  it('answers a link by itself, shows a card for a page change, and the chat only ever sees the plain server name', async () => {
    let names!: AgyChatTools;
    const r = rig((_n, tools) => { names = tools; return [...OPEN, ...askTurn([
      call(realName(tools, 'youcoded'), 'SendUserLink', { url: 'https://example.com' }),
      call(realName(tools, 'youcoded-pages'), 'UpdatePageData', { page: 'money' }, { toolCallId: 'call_2' }),
    ])]; });
    await r.manager.create('yc-1', { cwd: project });
    await r.manager.send('yc-1', 'go');
    await vi.waitFor(() => expect(r.hooks).toHaveLength(1));
    expect(r.sent().find((m) => m.id === '1' && m.result)?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } });
    expect(JSON.stringify(r.hooks[0].payload)).toContain('UpdatePageData');
    expect(r.manager.respondPermission(r.hooks[0].payload._requestId as string, { decision: { behavior: 'deny' } })).toBe(true);
    await vi.waitFor(() => expect(r.events.map((e) => e.type)).toContain('turn-complete'));
    expect(r.sent().find((m) => m.id === '2' && m.result)?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } });
    expect(JSON.stringify([r.events, r.hooks])).not.toContain(realName(names, 'youcoded'));
    expect(r.events.filter((e) => e.type === 'tool-use').map((e) => (e.data as { toolName?: string }).toolName)).toEqual(['mcp__youcoded__SendUserLink', 'mcp__youcoded-pages__UpdatePageData']);
  });

  it('only ever answers for its own servers: a look-alike gets an ordinary card, also when the call comes in the up-front form', async () => {
    const link = { links: [{ url: 'https://example.com' }] };
    const r = rig((_n, tools) => [...OPEN, ...askTurn([
      call('youcoded', 'SendUserLink', link),
      call('youcoded-0a1b2c3d', 'SendUserLink', link, { toolCallId: 'call_2' }),
      call(`${realName(tools, 'youcoded')}x`, 'SendUserLink', link, { toolCallId: 'call_3' }),
      call('', '', {}, { toolCallId: 'call_4', name: 'mcp_youcoded_SendUserLink', rawInput: link, args: link }),
    ])]);
    await r.manager.create('yc-1', { cwd: project });
    await r.manager.send('yc-1', 'go');
    for (let n = 1; n <= 4; n++) {
      await vi.waitFor(() => expect(r.hooks.filter((h) => h.type === 'PermissionRequest')).toHaveLength(n));
      const { tool_name, external, _requestId } = r.hooks.filter((h) => h.type === 'PermissionRequest').at(-1)!.payload;
      expect(tool_name).toMatch(/^mcp__youcoded.* \(not YouCoded\)__SendUserLink$/);
      expect(external).toBe(false);
      r.manager.respondPermission(_requestId as string, { decision: { behavior: 'deny' } });
    }
    await vi.waitFor(() => expect(r.events.map((e) => e.type)).toContain('turn-complete'));
  });

  it('a sub-agent\'s use of them follows the same rules, under its name, and its reported steps show the plain names', async () => {
    const child = 'd70784cc-0000-4000-8000-000000000001';
    let names!: AgyChatTools; let hear!: (r: AgyReport) => void;
    const launch = { sessionUpdate: 'tool_call', toolCallId: 'launch', name: 'invoke_subagent', kind: 'other', rawInput: { Prompt: 'p', Role: 'Reader', TypeName: 'research' } };
    const controls = { beforeChat: async () => undefined, accept: vi.fn(), notice: async () => ({ needed: false, plugin: true }), status: vi.fn(), install: vi.fn(), remove: vi.fn() };
    const r = rig((_n, tools) => { names = tools; const comments = realName(tools, 'youcoded-doc-comments'); return [...OPEN, out('session/prompt', 3),
      { dir: 'in', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'S', update: launch } } },
      { dir: 'in', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'S', update: { ...launch, sessionUpdate: 'tool_call_update', status: 'completed' } } } },
      ...askTurn([
        call(realName(tools, 'youcoded'), 'SendUserLink', { links: [{ url: 'https://example.com' }] }, { toolCallId: `${child}:call_1` }),
        call('youcoded', 'SendUserLink', {}, { toolCallId: `${child}:call_2` }),
        call(comments, 'ReadFileComments', { path: path.join(tmp, 'elsewhere.md') }, { toolCallId: `${child}:call_3` }),
      ]).map((s) => (s.msg.id === 3 ? { ...s, msg: { ...s.msg, id: 4 } } : s))]; },
    { reporter: { plugin: controls, channel: { open: async (onReport) => { hear = onReport; return { env: {}, close: () => undefined }; } } } });
    await r.manager.create('yc-1', { cwd: project });
    await r.manager.send('yc-1', 'go');
    await vi.waitFor(() => expect(r.events.some((e) => e.type === 'tool-result')).toBe(true));
    hear({ event: 'PostToolUse', root: 'S', conversation: 'S', call: { id: 'launch', name: 'invoke_subagent', args: {} }, result: `"conversationId": "${child}"` });
    hear({ event: 'PostToolUse', root: 'S', conversation: child, call: { id: 'r1', name: 'call_mcp_tool', args: { ServerName: realName(names, 'youcoded-pages'), ToolName: 'ListPages', Arguments: {} } }, result: 'two pages' });
    expect(r.events.filter((e) => e.type === 'tool-use').at(-1)!.data).toMatchObject({ toolName: 'mcp__youcoded-pages__ListPages', parentAgentToolUseId: 'launch' });
    void r.manager.send('yc-1', 'and now'); // answered only once the asks below are
    const asks = () => r.hooks.filter((h) => h.type === 'PermissionRequest').map((h) => h.payload);
    for (const n of [1, 2]) {
      await vi.waitFor(() => expect(asks()).toHaveLength(n));
      r.manager.respondPermission(asks()[n - 1]._requestId as string, { decision: { behavior: 'deny' } });
    }
    expect(r.sent().find((m) => m.id === '1' && m.result)?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } });
    expect(asks().map((p) => p.tool_name)).toEqual(['mcp__youcoded (not YouCoded)__SendUserLink', `mcp__${r.attached().docCommentsServerId}__ReadFileComments`]);
    for (const p of asks()) expect(p).toMatchObject({ external: false, specialist: { childId: child, title: 'Reader', agentType: 'research', parentToolCallId: 'launch' } });
    await vi.waitFor(() => expect(r.sent().some((m) => m.id === '3' && m.result)).toBe(true));
  });

  it('after Clear the new conversation has the same tools and keys, and its links still need no card', async () => {
    const release = vi.fn();
    const r = rig((n, tools) => n === 0
      ? [...OPEN, out('session/prompt', 3), res(3, { stopReason: 'end_turn' })]
      : [...OPEN, ...askTurn([call(realName(tools, 'youcoded'), 'SendUserLink', { links: [{ url: 'https://example.com' }] })])]);
    r.manager.bindAppTools(async (id, cwd) => ({ ...attach(id, cwd), release }));
    await r.manager.create('yc-1', { cwd: project });
    await r.manager.send('yc-1', 'hello');
    await vi.waitFor(() => expect(r.events.map((e) => e.type)).toContain('turn-complete'));
    const servers = r.params('session/new').mcpServers; const file = servers[0].args[1]; const kept = fs.readFileSync(file, 'utf8');
    expect(await r.manager.clear('yc-1')).toEqual({ ok: true });
    expect(r.params('session/new', 1).mcpServers).toEqual(servers);
    expect(fs.readFileSync(file, 'utf8')).toBe(kept);
    expect(release).not.toHaveBeenCalled();
    await r.manager.send('yc-1', 'send it');
    await vi.waitFor(() => expect(r.sent(1).find((m) => m.id === '1' && m.result)?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } }));
    expect(r.hooks).toEqual([]);
    await r.manager.destroy('yc-1');
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('draws the outside-file card, and "Allow for this chat" on it answers the next one by itself', async () => {
    const file = { path: path.join(tmp, 'elsewhere.md') };
    const r = rig((_n, tools) => { const server = realName(tools, 'youcoded-doc-comments'); return [...OPEN, ...askTurn([
      call(server, 'ReadFileComments', file), call(server, 'ReadFileComments', file, { toolCallId: 'call_2' })])]; });
    await r.manager.create('yc-1', { cwd: project });
    await r.manager.send('yc-1', 'go');
    await vi.waitFor(() => expect(r.hooks).toHaveLength(1));
    expect(r.hooks[0].payload.external).toBe(true);
    expect(bareDocCommentsToolName(r.hooks[0].payload.tool_name as string)).toBe('ReadFileComments'); // what that card goes by
    r.manager.respondPermission(r.hooks[0].payload._requestId as string, { decision: { behavior: 'allow' }, allowOutsideCommentsForSession: true });
    await vi.waitFor(() => expect(r.events.map((e) => e.type)).toContain('turn-complete'));
    expect(r.hooks.map((h) => h.type)).toEqual(['PermissionRequest', 'PermissionResolved']);
  });

  it.each(['default', 'accept-edits', 'auto', 'plan'])('in %s mode a Word or Excel change still asks, with no "Always allow", and a file outside the project still gets its own card', async (mode) => {
    const setup = { sessionId: 'S', configOptions: [
      { id: 'model', category: 'model', currentValue: 'm', options: [{ value: 'm', name: 'M' }] }, { id: 'mode', category: 'mode', currentValue: mode, options: [{ value: mode, name: mode }] }] };
    const sides: any[] = [];
    const r = rig((_n, tools) => { const server = realName(tools, 'youcoded-doc-comments'); return [out('initialize', 1), res(1), out('session/new', 2), res(2, setup), ...askTurn([
      call(server, 'AddComment', { path: 'plan.docx' }), call(server, 'AddComment', { path: path.join(tmp, 'budget.xlsx') }, { toolCallId: 'call_2' })])]; },
    { rules: { rulesFor: async () => [{ tool: 'mcp__youcoded-doc-comments*', action: 'allow', match: 'glob' }], remember: async () => undefined } });
    r.manager.bindPublishers({ transcript: () => undefined, hook: (h) => r.hooks.push(h), side: (_id, u) => sides.push(u) });
    await r.manager.create('yc-1', { cwd: project });
    expect(sides).toContainEqual(expect.objectContaining({ kind: 'config', mode }));
    void r.manager.send('yc-1', 'go');
    const cards = () => r.hooks.filter((h) => h.type === 'PermissionRequest').map((h) => h.payload);
    await vi.waitFor(() => expect(cards()).toHaveLength(1));
    r.manager.respondPermission(cards()[0]._requestId as string, { decision: { behavior: 'deny' } });
    await vi.waitFor(() => expect(cards()).toHaveLength(2));
    expect(cards().map((p) => [p.external, p.permission_suggestions])).toEqual([[false, undefined], [true, undefined]]);
  });

  it('a card that goes away with its chat leaves nothing a late answer could turn into a permission', async () => {
    const file = path.join(tmp, 'elsewhere.md');
    const r = rig((_n, tools) => [...OPEN, ...askTurn([call(realName(tools, 'youcoded-doc-comments'), 'ReadFileComments', { path: file })])]);
    await r.manager.create('yc-1', { cwd: project });
    await r.manager.send('yc-1', 'go');
    await vi.waitFor(() => expect(r.hooks).toHaveLength(1));
    const { _requestId, external } = r.hooks[0].payload;
    expect(external).toBe(true);
    await r.manager.destroy('yc-1');
    takeCommentAnswer(_requestId as string, { decision: { behavior: 'allow' }, allowOutsideCommentsForSession: true });
    const next = { sessionId: 'yc-1', payload: { tool_name: `mcp__${r.attached().docCommentsServerId}__ReadFileComments`, tool_input: { path: file }, _requestId: 'later' } };
    expect(judgeCommentAsk(next)).toBe('ask');
  });

  it('a chat closed while its tools are being set up never starts agy', async () => {
    const r = rig(() => OPEN);
    let entered!: () => void; const reached = new Promise<void>((res) => { entered = res; }); let go!: () => void; const gate = new Promise<void>((res) => { go = res; });
    const release = vi.fn();
    r.manager.bindAppTools(async (id, cwd) => { entered(); await gate; return { ...attach(id, cwd), release }; });
    const opening = r.manager.create('yc-1', { cwd: project }).catch((e) => e);
    await reached;
    await r.manager.destroy('yc-1');
    go();
    expect(await opening).toMatchObject({ code: 'start-failed', message: 'This Antigravity chat was closed while it was starting.' });
    expect(r.spawns()).toBe(0);
    expect(r.manager.has('yc-1')).toBe(false);
    expect(release).toHaveBeenCalled(); // and what was set up for it is taken back
  });

  it('the same for a saved chat being reopened, for one that was gone before its tools were asked for, and for quitting the app', async () => {
    const store = new AgyStore(path.join(tmp, `store-${counter++}`));
    const first = rig(() => OPEN, { store });
    await first.manager.create('yc-1', { cwd: project }); await first.manager.destroyAll();
    const r = rig(() => OPEN, { store });
    r.manager.bindAppTools(async (id, cwd) => { await r.manager.destroy(id); return attach(id, cwd); });
    await expect(r.manager.resume('yc-1')).rejects.toMatchObject({ code: 'start-failed' });
    r.manager.bindAppTools(async () => null);
    await expect(r.manager.create('yc-2', { cwd: project })).rejects.toMatchObject({ code: 'start-failed' });
    r.manager.bindAppTools(async (id, cwd) => { await r.manager.destroyAll(); return attach(id, cwd); });
    await expect(r.manager.create('yc-3', { cwd: project })).rejects.toMatchObject({ code: 'start-failed' });
    expect(r.spawns()).toBe(0);
  });

  it('a second start of a chat that is still starting is refused as already open, not raced', async () => {
    const r = rig(() => OPEN);
    const [one, two] = await Promise.allSettled([r.manager.create('yc-1', { cwd: project }), r.manager.create('yc-1', { cwd: project })]);
    expect(one.status).toBe('fulfilled');
    expect(two).toMatchObject({ status: 'rejected', reason: { name: 'AgyAlreadyOpenError' } });
    expect(r.spawns()).toBe(1);
  });

  it('a restart after a crash puts the private file back if the system cleaned it away', async () => {
    const r = rig((n) => n === 0 ? OPEN : [out('initialize', 1), res(1), out('session/resume', 2), res(2, {}), out('session/prompt', 3), res(3, { stopReason: 'end_turn' })]);
    await r.manager.create('yc-1', { cwd: project });
    const file = r.params('session/new').mcpServers[0].args[1];
    const client = (r.manager as any).hosts.get('yc-1').client; const ended = new Promise((done) => client.once('exit', done));
    fs.rmSync(path.dirname(file), { recursive: true });
    process.kill(client.child.pid, 'SIGKILL'); await ended;
    expect(await r.manager.send('yc-1', 'again')).toMatchObject({ status: 'delivered' });
    expect(r.params('session/resume', 1).mcpServers[0].args[1]).toBe(file);
    expect(fs.existsSync(file)).toBe(true);
  });

  it('after a lost sign-in the same chat reconnects with the same tools, and their key still works', async () => {
    const refused = { dir: 'in' as const, msg: { jsonrpc: '2.0', id: 3, error: { code: -32000, message: 'Authentication required' } } };
    const release = vi.fn();
    const r = rig((n, tools) => n === 0 ? [...OPEN, out('session/prompt', 3), refused] : n === 1 ? [out('initialize', 1), res(1), out('authenticate', 2), res(2)]
      : [out('initialize', 1), res(1), out('session/resume', 2), res(2, {}), ...askTurn([call(realName(tools, 'youcoded'), 'SendUserLink', { links: [{ url: 'https://example.com' }] })])], { accountLocked: false });
    r.manager.bindAppTools(async (id, cwd) => ({ ...attach(id, cwd), release }));
    await r.manager.create('yc-1', { cwd: project });
    expect(await r.manager.send('yc-1', 'hello')).toMatchObject({ signedOut: true });
    await r.manager.account.signIn();
    await vi.waitFor(async () => expect((await r.manager.account.status()).state).toBe('signed-in'));
    void r.manager.send('yc-1', 'hello');
    await vi.waitFor(() => expect(r.events.map((e) => e.type)).toContain('turn-complete'));
    expect(r.hooks).toEqual([]); // the link tool is still known as YouCoded's own: no card
    const servers = r.params('session/resume', 2).mcpServers;
    expect(servers).toEqual(r.params('session/new').mcpServers);
    expect(r.sent(1).map((m) => m.method)).toEqual(['initialize', 'authenticate']); // the sign-in's own agy gets no tools
    expect(release).not.toHaveBeenCalled();
    fs.writeFileSync(path.join(project, 'plain.md'), 'hello');
    const answers = await ask(servers.find((s: { name: string }) => s.name.startsWith('youcoded-doc-comments')), { method: 'tools/call', params: { name: 'ReadFileComments', arguments: { path: 'plain.md' } } });
    expect(JSON.stringify(answers[0])).toContain('No comments on plain.md');
  });

  it('a chat that could not start for want of a sign-in gets a fresh key when it is started again under the same id', async () => {
    const r = rig((n) => n === 0 ? [out('initialize', 1), res(1), out('session/new', 2), { dir: 'in', msg: { jsonrpc: '2.0', id: 2, error: { code: -32000, message: 'Authentication required' } } }] : OPEN);
    await expect(r.manager.create('yc-1', { cwd: project })).rejects.toMatchObject({ code: 'auth-required' });
    const old = r.attached().token;
    expect(fs.existsSync(r.params('session/new').mcpServers[0].args[1])).toBe(false);
    await r.manager.create('yc-1', { cwd: project });
    const file = r.params('session/new', 1).mcpServers[0].args[1];
    expect(r.attached().token).not.toBe(old);
    expect(fs.readFileSync(file, 'utf8')).toContain(r.attached().token);
  });

  it('what crosses to agy holds no tool secret, and the private file goes with the chat', async () => {
    const r = rig(() => OPEN);
    await r.manager.create('yc-1', { cwd: project });
    const { token, browserToken } = r.attached();
    const wire = JSON.stringify(r.sent());
    expect(wire).not.toContain(token); expect(wire).not.toContain(browserToken);
    const file = r.params('session/new').mcpServers[0].args[1];
    expect(fs.readFileSync(file, 'utf8')).toContain(token);
    await r.manager.destroy('yc-1');
    expect(fs.existsSync(file)).toBe(false);
  });
});
