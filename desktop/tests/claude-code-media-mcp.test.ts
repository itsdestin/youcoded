// The Claude Code half of media making (card 267 task 5): the deployed relay script, spoken to exactly as Claude Code speaks to it
// (newline JSON-RPC on stdio, `_meta["claudecode/toolUseId"]` on a call), relaying to the app's socket server with a FAKE runner.
// No network and no real Claude Code (the real-CLI facts are recorded in docs/cc-dependencies.md).
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  MediaRelayServer, MEDIA_RELAY_JS, MEDIA_TOOL_TIMEOUT_MS, TOOL_CALL_WAIT_MS, deployMediaRelay, mediaToolsAsMcp, waitForOpenToolCall,
} from '../src/main/media/claude-code-media-mcp';
import { deployBrowserRelay } from '../src/main/assistant-browser/claude-code-browser-mcp';
import { mediaTools } from '../src/main/harness/tools/media';
import { MAKE_PICTURE_DESCRIPTION, MEDIA_DOCTRINE } from '../src/main/media/instructions';
import { SessionRecords } from '../src/main/session-record';

const isWin = process.platform === 'win32';
let root = '';
let server: MediaRelayServer;
let configPath = '';
let serverId = '';
let runCalls: any[] = [];
/** Tool calls the fake transcript shows open, per session. */
let open = new Map<string, string>();

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-media-relay-'));
  server = new MediaRelayServer({
    socketDir: isWin ? undefined : fs.mkdtempSync(path.join(os.tmpdir(), 'ycm-')),
    isClaudeSession: (id) => id === 'cc-1' || id === 'cc-nofolder',
    toolNameOf: (id, tu) => open.get(`${id}|${tu}`),
    cwdOf: (id) => (id === 'cc-1' ? '/work/project' : undefined),
    waitMs: 300,
    run: async (req) => {
      runCalls.push(req);
      if (req.args.prompt === 'slow') await new Promise<void>((r) => req.signal!.addEventListener('abort', () => r(), { once: true }));
      return req.args.prompt === 'bad' ? { text: 'Not done: nope', isError: true } : { text: 'Saved cat.png; cost $0.04; media id m_0123456789abcdef' };
    },
  });
  const socket = await server.start();
  const dep = await deployMediaRelay(root, process.execPath, socket, server.token);
  configPath = dep.configPath; serverId = dep.serverId; server.serverId = dep.serverId;
});
afterAll(async () => { await server.stop(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });
beforeEach(() => { runCalls = []; open = new Map(); });
/** The tool name Claude Code shows in the transcript for this server's make_picture. */
const PIC = () => `mcp__${serverId}__make_picture`;

function startRelay(sessionEnv: Record<string, string>): { child: ChildProcess; send: (m: unknown) => void; next: (id: number) => Promise<any> } {
  const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8')).mcpServers[serverId];
  const child = spawn(cfg.command, cfg.args, { env: { ...process.env, ...cfg.env, ...sessionEnv }, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  const waiting = new Map<number, (m: any) => void>(); const got = new Map<number, any>();
  child.stdout!.on('data', (d) => {
    buf += d.toString(); let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1);
      const w = waiting.get(m.id); if (w) { waiting.delete(m.id); w(m); } else got.set(m.id, m);
    }
  });
  return {
    child, send: (m) => child.stdin!.write(JSON.stringify(m) + '\n'),
    next: (id) => new Promise((r) => { const g = got.get(id); if (g) { got.delete(id); r(g); } else waiting.set(id, r); }),
  };
}
const call = (id: number, args: unknown, toolUseId?: string, name = 'make_picture') =>
  ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args, ...(toolUseId ? { _meta: { 'claudecode/toolUseId': toolUseId, progressToken: id } } : {}) } });

describe('media relay for Claude Code: round trip', () => {
  it('the embedded script has no template-literal syntax', () => {
    expect(MEDIA_RELAY_JS).not.toContain('`');
    expect(MEDIA_RELAY_JS).not.toContain('${');
  });

  it('advertises exactly the native tools with the same schema and words, plus the doctrine as instructions', async () => {
    const r = startRelay({ CLAUDE_DESKTOP_SESSION_ID: 'cc-1' });
    r.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } });
    const init = await r.next(1);
    expect(init.result.serverInfo.name).toBe('youcoded-media');
    expect(init.result.instructions).toBe(MEDIA_DOCTRINE);
    r.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const list = (await r.next(2)).result.tools;
    // make_picture, make_sound and make_video.
    expect(list.map((t: any) => t.name)).toEqual(['make_picture', 'make_sound', 'make_video']);
    expect(list).toEqual(mediaToolsAsMcp());
    expect(list[0].description).toBe(MAKE_PICTURE_DESCRIPTION);
    expect(mediaTools().map((t) => t.name)).toEqual(['make_picture', 'make_sound', 'make_video']);
    expect(list[0].inputSchema.required).toEqual(['prompt']);
    expect(list[0].inputSchema.additionalProperties).toBe(false);
    r.child.kill();
  });

  it('runs the runner for an open tool call of its own chat, with the chat folder, and returns the text', async () => {
    open.set('cc-1|toolu_1', PIC());
    const r = startRelay({ CLAUDE_DESKTOP_SESSION_ID: 'cc-1' });
    r.send(call(3, { prompt: 'a cat', aspect: '1:1' }, 'toolu_1'));
    const res = await r.next(3);
    expect(res.result.content[0].text).toContain('media id m_0123456789abcdef');
    expect(res.result.isError).toBeUndefined();
    expect(runCalls).toHaveLength(1);
    expect(runCalls[0]).toMatchObject({ sessionId: 'cc-1', tool: 'make_picture', args: { prompt: 'a cat', aspect: '1:1' }, cwd: '/work/project' });
    r.child.kill();
  });

  it('a chat whose folder is not known is passed on as "folder unknown", never as this app\'s own folder', async () => {
    open.set('cc-nofolder|toolu_nf', PIC());
    const r = startRelay({ CLAUDE_DESKTOP_SESSION_ID: 'cc-nofolder' });
    r.send(call(3, { prompt: 'a cat' }, 'toolu_nf'));
    await r.next(3);
    expect(runCalls[0].cwdUnknown).toBe(true);
    r.child.kill();
  });

  it('a runner refusal comes back as an error result', async () => {
    open.set('cc-1|toolu_2', PIC());
    const r = startRelay({ CLAUDE_DESKTOP_SESSION_ID: 'cc-1' });
    r.send(call(4, { prompt: 'bad' }, 'toolu_2'));
    const res = await r.next(4);
    expect(res.result.isError).toBe(true);
    expect(res.result.content[0].text).toBe('Not done: nope');
    r.child.kill();
  });

  it('Esc in Claude Code (cancel) aborts the call in the app', async () => {
    open.set('cc-1|toolu_3', PIC());
    const r = startRelay({ CLAUDE_DESKTOP_SESSION_ID: 'cc-1' });
    r.send(call(5, { prompt: 'slow' }, 'toolu_3'));
    await expect.poll(() => runCalls.length).toBe(1);
    const signal = runCalls[0].signal as AbortSignal;
    r.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 5 } });
    await expect.poll(() => signal.aborted).toBe(true);
    r.child.kill();
  });

  it('unknown tools are protocol errors', async () => {
    const r = startRelay({ CLAUDE_DESKTOP_SESSION_ID: 'cc-1' });
    r.send(call(6, { prompt: 'x' }, 'toolu_9', 'make_music'));
    expect((await r.next(6)).error.code).toBe(-32602);
    r.child.kill();
  });
});

describe('media relay: who may call', () => {
  it('refuses a wrong token without running anything', async () => {
    open.set('cc-1|toolu_1', PIC());
    const r = startRelay({ CLAUDE_DESKTOP_SESSION_ID: 'cc-1', YOUCODED_MEDIA_TOKEN: 'x'.repeat(48) });
    r.send(call(10, { prompt: 'a cat' }, 'toolu_1'));
    const res = await r.next(10);
    expect(res.result.isError).toBe(true);
    expect(res.result.content[0].text).toBe('Not allowed.');
    expect(runCalls).toHaveLength(0);
    r.child.kill();
  });

  it('refuses a session that is not one of this app\'s Claude Code conversations', async () => {
    open.set('other|toolu_1', PIC());
    const r = startRelay({ CLAUDE_DESKTOP_SESSION_ID: 'other' });
    r.send(call(11, { prompt: 'a cat' }, 'toolu_1'));
    expect((await r.next(11)).result.isError).toBe(true);
    expect(runCalls).toHaveLength(0);
    r.child.kill();
  });

  it('outside the app (no session id) the script says so and sends nothing', async () => {
    const r = startRelay({ CLAUDE_DESKTOP_SESSION_ID: '' });
    r.send(call(12, { prompt: 'a cat' }, 'toolu_1'));
    expect((await r.next(12)).result.content[0].text).toBe('Making pictures is only available inside the YouCoded app.');
    expect(runCalls).toHaveLength(0);
    r.child.kill();
  });
});

describe('media relay: the _meta tool-call check', () => {
  it('no tool-call id at all: refused, nothing spent', async () => {
    const r = startRelay({ CLAUDE_DESKTOP_SESSION_ID: 'cc-1' });
    r.send(call(20, { prompt: 'a cat' }));
    const res = await r.next(20);
    expect(res.result.isError).toBe(true);
    expect(res.result.content[0].text).toContain('could not tell which tool call');
    expect(runCalls).toHaveLength(0);
    r.child.kill();
  });

  it('an id the chat\'s transcript does not show open: refused after a short wait', async () => {
    const r = startRelay({ CLAUDE_DESKTOP_SESSION_ID: 'cc-1' });
    r.send(call(21, { prompt: 'a cat' }, 'toolu_never'));
    const res = await r.next(21);
    expect(res.result.isError).toBe(true);
    expect(res.result.content[0].text).toContain('does not match a media tool call open in this chat');
    expect(runCalls).toHaveLength(0);
    r.child.kill();
  });

  it('an id open in ANOTHER chat does not count', async () => {
    open.set('cc-2|toolu_x', PIC());
    const r = startRelay({ CLAUDE_DESKTOP_SESSION_ID: 'cc-1' });
    r.send(call(22, { prompt: 'a cat' }, 'toolu_x'));
    expect((await r.next(22)).result.isError).toBe(true);
    expect(runCalls).toHaveLength(0);
    r.child.kill();
  });

  it('a transcript that lags the tool starting is waited for', async () => {
    const r = startRelay({ CLAUDE_DESKTOP_SESSION_ID: 'cc-1' });
    r.send(call(23, { prompt: 'a cat' }, 'toolu_late'));
    setTimeout(() => open.set('cc-1|toolu_late', PIC()), 120);
    expect((await r.next(23)).result.isError).toBeUndefined();
    expect(runCalls).toHaveLength(1);
    r.child.kill();
  });

  it('waitForOpenToolCall stops early when the call is cancelled', async () => {
    const ac = new AbortController(); setTimeout(() => ac.abort(), 20);
    const t0 = Date.now();
    expect(await waitForOpenToolCall({ toolNameOf: () => undefined, waitMs: 5000 }, 'mcp__x__make_picture', 's', 't', ac.signal)).toBe(false);
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it('the real record answers it: open from tool-use until its result lands', () => {
    const rec = new SessionRecords(); rec.begin('s1');
    expect(rec.toolNameOf('s1', 'toolu_a')).toBeUndefined();
    rec.note('s1', 'transcript:event', { type: 'tool-use', sessionId: 's1', uuid: 'u1', timestamp: 1, data: { toolUseId: 'toolu_a', toolName: 'mcp__x__make_picture', toolInput: {} } });
    expect(rec.toolNameOf('s1', 'toolu_a')).toBe('mcp__x__make_picture');
    expect(rec.toolNameOf('s2', 'toolu_a')).toBeUndefined();
    rec.note('s1', 'transcript:event', { type: 'tool-result', sessionId: 's1', uuid: 'u2', timestamp: 2, data: { toolUseId: 'toolu_a', result: 'ok' } });
    expect(rec.toolNameOf('s1', 'toolu_a')).toBeUndefined();
  });
});

describe('media relay: which tool call, and only once', () => {
  it('an open Bash call\'s id does not pass (the id must be THIS server\'s make_picture)', async () => {
    open.set('cc-1|toolu_bash', 'Bash');
    open.set('cc-1|toolu_other', 'mcp__youcoded-media-deadbeef__make_picture'); // another server's tool of the same name
    const r = startRelay({ CLAUDE_DESKTOP_SESSION_ID: 'cc-1' });
    r.send(call(30, { prompt: 'a cat' }, 'toolu_bash'));
    expect((await r.next(30)).result.isError).toBe(true);
    r.send(call(31, { prompt: 'a cat' }, 'toolu_other'));
    expect((await r.next(31)).result.isError).toBe(true);
    expect(runCalls).toHaveLength(0);
    r.child.kill();
  });

  it('the same open id claimed twice runs once; the id is free again when the call ends', async () => {
    open.set('cc-1|toolu_dup', PIC());
    const a = startRelay({ CLAUDE_DESKTOP_SESSION_ID: 'cc-1' });
    const b = startRelay({ CLAUDE_DESKTOP_SESSION_ID: 'cc-1' });
    a.send(call(40, { prompt: 'slow' }, 'toolu_dup'));
    await expect.poll(() => runCalls.length).toBe(1);
    b.send(call(41, { prompt: 'a cat' }, 'toolu_dup'));
    const second = await b.next(41);
    expect(second.result.isError).toBe(true);
    expect(second.result.content[0].text).toContain('already being used');
    expect(runCalls).toHaveLength(1);
    a.child.kill(); // cancel: the slow call ends and releases the claim
    await expect.poll(() => (runCalls[0].signal as AbortSignal).aborted).toBe(true);
    const c = startRelay({ CLAUDE_DESKTOP_SESSION_ID: 'cc-1' });
    await new Promise((r) => setTimeout(r, 300)); // the aborted call finishes and releases its claim
    c.send(call(42, { prompt: 'a cat' }, 'toolu_dup'));
    expect((await c.next(42)).result.isError).toBeUndefined();
    expect(runCalls).toHaveLength(2);
    b.child.kill(); c.child.kill();
  });

  it('two make_picture calls of one assistant message (parallel) both pass', async () => {
    open.set('cc-1|toolu_p1', PIC()); open.set('cc-1|toolu_p2', PIC());
    const r = startRelay({ CLAUDE_DESKTOP_SESSION_ID: 'cc-1' });
    r.send(call(50, { prompt: 'one' }, 'toolu_p1')); r.send(call(51, { prompt: 'two' }, 'toolu_p2'));
    expect((await r.next(50)).result.isError).toBeUndefined();
    expect((await r.next(51)).result.isError).toBeUndefined();
    expect(runCalls.map((c) => c.args.prompt).sort()).toEqual(['one', 'two']);
    r.child.kill();
  });

  it('after an interrupt (the call is no longer open) the refusal says plainly that nothing was spent and trying again is fine', async () => {
    const r = startRelay({ CLAUDE_DESKTOP_SESSION_ID: 'cc-1' });
    r.send(call(60, { prompt: 'a cat' }, 'toolu_gone'));
    const text = (await r.next(60)).result.content[0].text;
    expect(text).toContain('nothing was made or charged');
    expect(text).toContain('you may try again');
    r.child.kill();
  });

  it('the media tool names are exactly picture, sound and video', () => {
    // A new media tool is added to this list DELIBERATELY.
    expect(mediaToolsAsMcp().map((t) => t.name)).toEqual(['make_picture', 'make_sound', 'make_video']);
  });
});

describe.skipIf(isWin)('relay sockets left by dead app runs', () => {
  it('are swept at start; a live run\'s file and unrelated files are kept', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycsw-'));
    // pid 2^22+ is above Linux's default pid_max; pick one that is not alive.
    let dead = 4_000_000; while (true) { try { process.kill(dead, 0); dead++; } catch { break; } }
    const mine = `md-${process.pid}-aaaaaaaa.sock`; const stale1 = `md-${dead}-bbbbbbbb.sock`; const stale2 = `br-${dead}-cccccccc.sock`;
    for (const f of [mine, stale1, stale2, 'notes.txt', `xx-${dead}-dddddddd.sock`]) fs.writeFileSync(path.join(dir, f), '');
    const other = new MediaRelayServer({ socketDir: dir, isClaudeSession: () => false, toolNameOf: () => undefined, cwdOf: () => undefined, run: async () => ({ text: '' }) });
    await other.start();
    const left = fs.readdirSync(dir).filter((f) => !f.startsWith(`md-${process.pid}-`) || f === mine).sort();
    expect(left).toEqual([mine, 'notes.txt', `xx-${dead}-dddddddd.sock`].sort());
    await other.stop(); fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('media relay: timeout and registration', () => {
  it('the config gives Claude Code a per-call limit longer than the 10-minute card', () => {
    const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8')).mcpServers[serverId];
    expect(cfg.timeout).toBe(MEDIA_TOOL_TIMEOUT_MS);
    expect(MEDIA_TOOL_TIMEOUT_MS).toBeGreaterThan(10 * 60 * 1000);
    expect(TOOL_CALL_WAIT_MS).toBe(10_000);
  });

  it('the Browser relay config still carries no timeout key (unchanged)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-br-'));
    const dep = await deployBrowserRelay(dir, process.execPath, '/tmp/x.sock', 'tok');
    expect(JSON.parse(fs.readFileSync(dep.configPath, 'utf8')).mcpServers[dep.serverId].timeout).toBeUndefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('the deployed config is private; tool names carry the random server id for --allowedTools', async () => {
    if (!isWin) expect(fs.statSync(configPath).mode & 0o077).toBe(0);
    expect(serverId).toMatch(/^youcoded-media-[0-9a-f]{8}$/);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-md-'));
    const dep = await deployMediaRelay(dir, process.execPath, '/tmp/x.sock', 'tok');
    expect(dep.allowedTools).toEqual([`mcp__${dep.serverId}__make_picture`, `mcp__${dep.serverId}__make_sound`, `mcp__${dep.serverId}__make_video`]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
