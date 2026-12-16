import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgyAcpClient } from '../src/main/agy/acp-client';
import { AgyAppTools } from '../src/main/agy/app-tools';
import type { AgyPermissionAsk } from '../src/main/agy/host';
import { AgyManager, type AgyManagerDeps } from '../src/main/agy/manager';
import { mcpCallOf, withShownServerName, type AgyChatTools } from '../src/main/agy/mcp-calls';
import { AgyStore } from '../src/main/agy/store';
import { deployClaudeCodeDocCommentsMcp } from '../src/main/claude-code-doc-comments-mcp';
import { deployClaudeCodeLinkMcp } from '../src/main/claude-code-mcp';
import { YOUCODED_MCP_TOKEN_ENV } from '../src/shared/doc-comments-mcp';
import { judgeCommentAsk, resetOutsideCommentsForTests, takeCommentAnswer, trackOutsideComments } from '../src/main/cc-outside-comments';
import type { AppToolAttachment } from '../src/main/session-manager';
import type { HookEvent, TranscriptEvent } from '../src/shared/types';
import { FAKE_AGY } from './helpers/agy-acp-harness';

// YouCoded's own tools in an Antigravity chat: what agy is given, and which of its asks become a card. The tool configs are written by
// the REAL Claude Code deploy functions; the call and ask shapes are copied from the 1.5.32 recording (tests/fixtures/agy/mcp.jsonl).

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-agy-tools-'));
const project = path.join(tmp, 'project');
fs.mkdirSync(project);
let counter = 0;
const managers: AgyManager[] = [];
let sessions: EventEmitter;
beforeEach(() => { resetOutsideCommentsForTests(); sessions = new EventEmitter(); trackOutsideComments(sessions); });
afterEach(async () => { await Promise.all(managers.splice(0).map((m) => m.destroyAll())); });
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

/** What SessionManager.attachAppTools does for the link and comment tools, plus a Pages config (its own deploy needs a built script). */
function attach(sessionId: string, cwd: string): AppToolAttachment & { token: string } {
  const link = deployClaudeCodeLinkMcp(tmp, process.execPath);
  const comments = deployClaudeCodeDocCommentsMcp(tmp, process.execPath, cwd);
  const pages = path.join(tmp, `pages-${counter++}.json`);
  fs.writeFileSync(pages, JSON.stringify({ mcpServers: { 'youcoded-pages': { type: 'stdio', command: process.execPath, args: ['pages.js'] } } }));
  sessions.emit('doc-comments-mcp-attached', sessionId, cwd, comments.token, comments.serverId, comments.deployDir);
  return {
    mcpConfigPaths: [link.configPath, comments.configPath, pages],
    allowedToolNames: ['mcp__youcoded__SendUserLink', 'mcp__youcoded-pages__ListPages', 'mcp__youcoded-pages__ReadPageData'],
    docCommentsServerId: comments.serverId, token: comments.token,
  };
}
const realName = (tools: AgyChatTools, plain: string): string => {
  const hit = [...tools.shownNames].find(([, shown]) => shown === plain || shown.startsWith(`${plain}-`));
  if (!hit) throw new Error(`no server for ${plain}`);
  return hit[0];
};
const call = (server: string, tool: string, args: Record<string, unknown> = {}, over: Record<string, unknown> = {}) => {
  const input = { Arguments: args, ServerName: server, ToolName: tool };
  return { sessionUpdate: 'tool_call', toolCallId: 'call_1', name: 'call_mcp_tool', kind: 'execute', title: `MCP Tool ${tool}`, rawInput: input, args: input, ...over } as any;
};

describe('AgyAppTools.toolsFor', () => {
  it('gives agy every server of the Claude Code set-up, in its own wording, with the chat id the Browser needs', async () => {
    const app = new AgyAppTools();
    let made!: ReturnType<typeof attach>;
    app.bind(async (id, cwd) => (made = attach(id, cwd)));
    const { servers, shownNames } = await app.toolsFor('yc-1', project);
    expect([...shownNames.values()]).toEqual(['youcoded', made.docCommentsServerId, 'youcoded-pages']);
    for (const s of servers) {
      expect(Object.keys(s).sort()).toEqual(['args', 'command', 'env', 'name']);
      expect(s.env).toContainEqual({ name: 'CLAUDE_DESKTOP_SESSION_ID', value: 'yc-1' });
    }
    expect(servers[1].env).toContainEqual({ name: YOUCODED_MCP_TOKEN_ENV, value: made.token });
  });

  it('never hands agy a fixed name somebody else could already hold, and reuses it so agy does not collect a folder per chat', async () => {
    const app = new AgyAppTools();
    app.bind(async (id, cwd) => attach(id, cwd));
    const [a, b] = [await app.toolsFor('a', project), await app.toolsFor('b', project)];
    expect(a.servers[0].name).toMatch(/^youcoded-[0-9a-f]{8}$/);
    expect(b.servers[0].name).toBe(a.servers[0].name);
    const nextRun = new AgyAppTools();
    nextRun.bind(async (id, cwd) => attach(id, cwd));
    expect((await nextRun.toolsFor('c', project)).servers[0].name).not.toBe(a.servers[0].name);
  });

  it('starts without tools, and says so without quoting a config, when the set-up throws, is gone, or one file is broken', async () => {
    const log = vi.fn();
    const throwing = new AgyAppTools(log);
    throwing.bind(async () => { throw new Error('disk full'); });
    expect((await throwing.toolsFor('a', project)).servers).toEqual([]);
    const closed = new AgyAppTools(log);
    closed.bind(async () => null);
    expect((await closed.toolsFor('a', project)).servers).toEqual([]);
    expect((await new AgyAppTools(log).toolsFor('a', project)).servers).toEqual([]); // nothing bound

    const broken = path.join(tmp, 'broken.json');
    fs.writeFileSync(broken, '{"mcpServers":{"x":{"env":{"T":"SECRET-MARKER" oops');
    const partly = new AgyAppTools(log);
    partly.bind(async (id, cwd) => { const a = attach(id, cwd); return { ...a, mcpConfigPaths: [broken, path.join(tmp, 'absent.json'), ...a.mcpConfigPaths] }; });
    expect((await partly.toolsFor('a', project)).servers).toHaveLength(3);
    expect(log).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(log.mock.calls)).not.toContain('SECRET-MARKER');
  });
});

describe('which asks need a card', () => {
  async function chat() {
    const app = new AgyAppTools();
    app.bind(async (id, cwd) => attach(id, cwd));
    const tools = await app.toolsFor('yc-1', project);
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
    const other = await (async () => { const a = new AgyAppTools(); a.bind(async (id, cwd) => attach(id, cwd)); return a.toolsFor('yc-2', project); })();
    expect(c.judge(call('youcoded', 'SendUserLink')).verdict).toBeNull();
    expect(c.judge(call(realName(other, 'youcoded'), 'SendUserLink')).verdict).toBeNull();
    expect(c.judge(call(c.link, 'SendUserLink', {}, { name: 'run_command' })).verdict).toBeNull();
    c.app.forget('yc-1');
    expect(c.judge(call(c.link, 'SendUserLink')).verdict).toBeNull();
  });

  it('a sub-agent asks for itself: "Allow for this chat" given to the chat does not cover it', async () => {
    const c = await chat();
    const file = { path: path.join(tmp, 'elsewhere.md') };
    c.app.answered(c.judge(call(c.comments, 'ReadFileComments', file)).requestId, { decision: { behavior: 'allow' }, allowOutsideCommentsForSession: true });
    expect(c.judge(call(c.comments, 'ReadFileComments', file)).verdict).toEqual(ALLOW);
    expect(c.judge(call(c.comments, 'ReadFileComments', file, { toolCallId: 'child-id:call_9' })).verdict).toEqual(CARD); // the plain Yes/No card, as in Claude Code chats
  });

  it('shows our server by its plain name and marks a stranger using it', async () => {
    const c = await chat();
    const shown = withShownServerName(call(c.link, 'SendUserLink', { url: 'u' }), c.tools);
    expect(shown.rawInput).toEqual({ ServerName: 'youcoded', ToolName: 'SendUserLink', Arguments: { url: 'u' } });
    expect(shown.args).toEqual(shown.rawInput);
    expect((withShownServerName(call('youcoded', 'SendUserLink'), c.tools).rawInput as any).ServerName).toBe('youcoded (not YouCoded)');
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
  return { manager, hooks, events, appLog, cwds, sent, attached: () => made, params: (method: string, n = 0) => sent(n).find((m) => m.method === method)?.params };
}

describe('an Antigravity chat with YouCoded\'s tools', () => {
  it('passes them on a new chat, and on resume and load with the SAVED chat\'s folder', async () => {
    const store = new AgyStore(path.join(tmp, `store-${counter++}`));
    const first = rig(() => OPEN, { store });
    await first.manager.create('yc-1', { cwd: project });
    expect(first.params('session/new').mcpServers).toHaveLength(3);
    await first.manager.destroyAll();

    const second = rig(() => [out('initialize', 1), res(1), out('session/resume', 2), err(2, 'no such session'), out('session/load', 3), res(3, {})], { store });
    expect(await second.manager.resume('yc-1')).toMatchObject({ via: 'load' });
    expect(second.cwds).toEqual([project]);
    expect(second.params('session/resume').mcpServers).toHaveLength(3);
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
  });

  it('draws the outside-file card, and "Allow for this chat" on it answers the next one by itself', async () => {
    const file = { path: path.join(tmp, 'elsewhere.md') };
    const r = rig((_n, tools) => { const server = realName(tools, 'youcoded-doc-comments'); return [...OPEN, ...askTurn([
      call(server, 'ReadFileComments', file), call(server, 'ReadFileComments', file, { toolCallId: 'call_2' })])]; });
    await r.manager.create('yc-1', { cwd: project });
    await r.manager.send('yc-1', 'go');
    await vi.waitFor(() => expect(r.hooks).toHaveLength(1));
    expect(r.hooks[0].payload.external).toBe(true);
    r.manager.respondPermission(r.hooks[0].payload._requestId as string, { decision: { behavior: 'allow' }, allowOutsideCommentsForSession: true });
    await vi.waitFor(() => expect(r.events.map((e) => e.type)).toContain('turn-complete'));
    expect(r.hooks.map((h) => h.type)).toEqual(['PermissionRequest', 'PermissionResolved']);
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

  it('never lets a tool secret out, even if agy repeats it in an error', async () => {
    const r = rig((_n, tools) => [...OPEN.slice(0, 3), err(2, `bad server ${JSON.stringify(tools.servers)}`)]);
    const error = await r.manager.create('yc-1', { cwd: project }).catch((e) => e);
    const token = r.attached().token;
    expect(JSON.stringify(r.params('session/new'))).toContain(token); // the test can see it: agy really was given it
    expect(`${error.message} ${error.detail}`).toContain('[hidden]');
    expect(`${error.message} ${error.detail} ${JSON.stringify(r.appLog.mock.calls)} ${JSON.stringify([r.events, r.hooks])}`).not.toContain(token);
  });
});
