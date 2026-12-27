// Starting, tracking and closing chats through the REAL SessionManager. Only the PTY worker (a child process) and
// Electron are faked, because the point is the ORDER in which the manager talks to the worker.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import os from 'os';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { setMediaRelayAttachment } from '../src/main/media/claude-code-media-mcp';
import { SessionManager, resolveShellCommand, shellDisplayName, prepareRunInTerminal, supportsClaudeControlVersion } from '../src/main/session-manager';
import { createTransferredExitGate } from '../src/main/conversations/handoff-exit';
import { createResumeAdmission } from '../src/main/conversations/resume-admission';
import { DOC_COMMENTS_MCP_SERVER_PREFIX, YOUCODED_PROJECT_ROOT_ENV, YOUCODED_MCP_TOKEN_ENV } from '../src/shared/doc-comments-mcp';

const tmpDir = os.tmpdir();
const handlers: Record<string, (...args: any[]) => void> = {};
const captureOn = (...[event, cb]: any[]) => { handlers[event] = cb; };
const mockWorker: any = { send: vi.fn(), on: vi.fn(captureOn), off: vi.fn(), disconnect: vi.fn(), kill: vi.fn(), stderr: { on: vi.fn() } };
vi.mock('child_process', () => ({ fork: vi.fn(() => mockWorker), spawn: vi.fn(() => mockWorker) }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: vi.fn(() => tmpDir) } }));

const managers: SessionManager[] = [];
/** A manager that is always torn down, so no chat outlives its test. */
const make = (options?: ConstructorParameters<typeof SessionManager>[0]) => { const m = new SessionManager(options); managers.push(m); return m; };
const sent = (type: string) => mockWorker.send.mock.calls.map((c: any[]) => c[0]).filter((m: any) => m?.type === type);
const spawnMsg = () => sent('spawn')[0];
const typed = () => mockWorker.send.mock.calls.map((c: any[]) => c[0]).filter((m: any) => m?.type === 'input' || m?.type === 'input-chunked');
const base = { cwd: tmpDir, skipPermissions: false };
const workerMessage = (m: any) => handlers.message(m);
/** The last registered handler for an event (a worker registers one per session; the newest is the live one). */
const lastHandler = (ev: string) => mockWorker.on.mock.calls.slice().reverse().find((c: any) => c[0] === ev)?.[1];

beforeEach(() => {
  vi.clearAllMocks();
  for (const k of Object.keys(handlers)) delete handlers[k];
  mockWorker.on = vi.fn(captureOn); mockWorker.send = vi.fn(); mockWorker.disconnect = vi.fn();
});
afterEach(() => { for (const m of managers.splice(0)) m.destroyAll(); vi.useRealTimers(); delete mockWorker.connected; });

describe('opening and closing a chat', () => {
  it('a new chat lists with what it was given, starts the program, and disappears when closed', () => {
    const m = make();
    const created: any[] = [];
    let sizeSeenByObserver: unknown = null;
    m.on('session-created', (info) => { created.push(info); sizeSeenByObserver = m.getPtySize(info.id); });
    const info = m.createSession({ ...base, name: 'one', model: 'claude-sonnet-4-6', initialInput: 'prefill', skipPermissions: true, cols: 100, rows: 35 });
    expect(info).toMatchObject({ name: 'one', cwd: tmpDir, status: 'active', model: 'claude-sonnet-4-6', initialInput: 'prefill', awaitingStart: true });
    expect(created).toHaveLength(1);
    expect(created[0].initialInput).toBe('prefill');
    // WHY: observers build their terminal from this size the moment they hear about the chat
    expect(sizeSeenByObserver).toEqual({ cols: 100, rows: 35 });
    expect(spawnMsg()).toMatchObject({ command: 'claude', cols: 100, rows: 35, sessionId: info.id });
    expect(spawnMsg().args).toEqual(expect.arrayContaining(['--dangerously-skip-permissions', '--model', 'claude-sonnet-4-6']));
    expect(m.listSessions()).toHaveLength(1);
    expect(m.hasSession(info.id) && m.getSession(info.id)).toBe(info);
    m.markStarted(info.id);
    expect(info.awaitingStart).toBeUndefined();

    const plain = m.createSession({ ...base, name: 'two' });
    expect(plain.model).toBeUndefined();
    expect('initialInput' in plain).toBe(false);
    expect(sent('spawn')[1].args).not.toContain('--dangerously-skip-permissions');
    expect(sent('spawn')[1]).toMatchObject({ cols: 80, rows: 24 });
    expect(m.getPtySize(plain.id)).toEqual({ cols: 80, rows: 24 });

    const exits: string[] = [];
    m.on('session-exit', (id: string) => exits.push(id));
    expect(m.destroySession(info.id)).toBe(true);
    expect(m.destroySession(info.id)).toBe(false);
    expect(exits).toEqual([info.id]);
    expect(info.status).toBe('destroyed');
    expect(m.hasSession(info.id)).toBe(false);
    expect(m.getPtySize(info.id)).toBeNull();
    expect(m.listSessions()).toEqual([plain]);
    expect(mockWorker.send).toHaveBeenCalledWith({ type: 'kill' });
    expect(mockWorker.disconnect).toHaveBeenCalled();
  });

  it('a resumed chat remembers which conversation it holds', () => {
    const m = make();
    const info = m.createSession({ ...base, name: 'resumed', resumeSessionId: 'abc-123' });
    expect(info.resumeSessionId).toBe('abc-123');
    expect(m.resumedConversationOf(info.id)).toBe('abc-123');
    const args: string[] = spawnMsg().args;
    expect(args[args.indexOf('--resume') + 1]).toBe('abc-123');
    expect(m.resumedConversationOf(m.createSession({ ...base, name: 'fresh' }).id)).toBeUndefined();
    expect(sent('spawn')[1].args).not.toContain('--resume');
  });

  it('a chat without a usable name gets the standard one, a real name is kept as typed', () => {
    const m = make();
    const native = { provider: 'native', binding: { providerId: 'openrouter', modelId: 'test' } };
    expect(m.createSession({ ...base } as any).name).toBe('New Session');
    expect(m.createSession({ ...base, name: '  ' } as any).name).toBe('New Session');
    expect(m.createSession({ ...base, ...native } as any).name).toBe('New Session');
    expect(m.createSession({ ...base, name: ' My chat ' }).name).toBe(' My chat ');
  });

  it('a chat on the built-in assistant has no program to talk to but still closes cleanly', () => {
    const m = make();
    const opts = { ...base, name: 'native', provider: 'native' as const };
    expect(() => m.createSession(opts)).toThrow(/binding/);
    const info = m.createSession({ ...opts, binding: { providerId: 'openrouter', modelId: 'test' } as any, preset: 'coder', initialInput: 'hi' });
    expect(info).toMatchObject({ provider: 'native', model: 'test', harnessId: 'coder', initialInput: 'hi' });
    const resumed = m.createSession({ ...opts, resumeSessionId: 'native-id', preset: 'coder' });
    expect(resumed.id).toBe('native-id');
    expect(resumed.harnessId).toBeUndefined();
    expect(sent('spawn')).toHaveLength(0);
    expect(m.sendInput(info.id, 'x')).toBe(false);
    expect(m.resizeSession(info.id, 10, 10)).toBe(false);
    expect(m.ackOutput(info.id, 1)).toBe(false);
    expect(m.bounceSize(info.id)).toBe(false);
    const exits: string[] = [];
    m.on('session-exit', (id: string) => exits.push(id));
    m.destroySession(info.id);
    expect(exits).toEqual([info.id]);
  });
});

describe('what each Claude Code chat is given on startup', () => {
  const configOf = (args: string[], at: number) => JSON.parse(fs.readFileSync(args[args.indexOf('--mcp-config') + 1 + at], 'utf8'));

  it('gets the link tool and the document-comments tool under ONE pair of flags, with a private secret per chat', () => {
    const m = make();
    const attached = vi.fn(); const created = vi.fn();
    m.on('doc-comments-mcp-attached', attached); m.on('session-created', created);
    m.createSession({ ...base, name: 'a' });
    m.createSession({ ...base, name: 'b' });
    const [argsA, argsB]: string[][] = sent('spawn').map((s: any) => s.args);

    // link tool: a file inside the app's own data folder, pre-approved
    const link = configOf(argsA, 0);
    expect(Object.keys(link.mcpServers)).toEqual(['youcoded']);
    expect(fs.existsSync(link.mcpServers.youcoded.args[0])).toBe(true);
    expect(argsA[argsA.indexOf('--mcp-config') + 1].startsWith(path.join(tmpDir, 'claude-code-mcp'))).toBe(true);
    // WHY one occurrence each: a repeated variadic flag means "last wins", which would silently un-approve the link tool
    expect(argsA.filter((a) => a === '--mcp-config')).toHaveLength(1);
    expect(argsA.filter((a) => a === '--allowedTools')).toHaveLength(1);
    const allowed = argsA.slice(argsA.indexOf('--allowedTools') + 1);
    expect(allowed[0]).toBe('mcp__youcoded__SendUserLink');
    expect(allowed).toContain('mcp__youcoded__NotifyUser');
    const told = argsA[argsA.indexOf('--append-system-prompt') + 1];
    expect(told).toContain('NotifyUser');
    expect(told).not.toMatch(/["'{}]/); // Windows re-joins the command line

    const docs = (args: string[]) => { const c = configOf(args, 1); const id = Object.keys(c.mcpServers)[0]; return { id, env: c.mcpServers[id].env, entry: c.mcpServers[id].args[0] }; };
    const a = docs(argsA); const b = docs(argsB);
    expect(a.id.startsWith(`${DOC_COMMENTS_MCP_SERVER_PREFIX}-`)).toBe(true);
    expect(a.env[YOUCODED_PROJECT_ROOT_ENV]).toBe(tmpDir);
    expect(a.env[YOUCODED_MCP_TOKEN_ENV].length).toBeGreaterThan(16);
    expect(fs.existsSync(a.entry)).toBe(true);
    expect(a.id).not.toBe(b.id);
    expect(a.env[YOUCODED_MCP_TOKEN_ENV]).not.toBe(b.env[YOUCODED_MCP_TOKEN_ENV]);
    // WHY: no comment tool is pre-approved; main asks the person for each (a file outside the project must ask first)
    expect(allowed.some((t) => t.startsWith(`mcp__${a.id}__`))).toBe(false);

    // the secret travels on a private event, never on what the window hears
    const [sessionId, cwd, token, serverId, deployDir] = attached.mock.calls[0];
    expect([cwd, token, serverId]).toEqual([tmpDir, a.env[YOUCODED_MCP_TOKEN_ENV], a.id]);
    expect(typeof deployDir).toBe('string');
    const broadcast = JSON.stringify(created.mock.calls[0][0]);
    expect(created.mock.calls[0][0].id).toBe(sessionId);
    expect(broadcast).not.toContain(token);
    expect(broadcast).not.toContain(serverId);
  });

  // Claude Code keeps only the LAST --append-system-prompt (measured on 2.1.356: the first is not sent at all), so a
  // page chat's note and the app's own sentence must travel in one.
  it('sends a page chat’s opening note and the app’s own instructions in ONE --append-system-prompt', () => {
    const m = make();
    m.createSession({ name: 'page', cwd: tmpDir, skipPermissions: false, appendSystemPrompt: 'NOTE ABOUT THE PAGE' });
    const args: string[] = spawnMsg().args;
    expect(args.filter((a) => a === '--append-system-prompt')).toHaveLength(1);
    const told = args[args.indexOf('--append-system-prompt') + 1];
    expect(told).toContain('NOTE ABOUT THE PAGE');
    expect(told).toContain('NotifyUser');
  });

  // The "System prompt" box writes settings.json `systemPrompt`, which Claude Code itself never reads.
  it('passes the System prompt preference to a new Claude Code chat, in the one --append-system-prompt', async () => {
    const m = make();
    const settings = path.join(os.homedir(), '.claude', 'settings.json');
    const before = fs.existsSync(settings) ? fs.readFileSync(settings, 'utf8') : null;
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(settings, JSON.stringify({ systemPrompt: 'Always answer in French.' }));
    try {
      await m.primeStartMode(tmpDir);
      m.createSession({ name: 'mine', cwd: tmpDir, skipPermissions: false });
      const args: string[] = spawnMsg().args;
      expect(args.filter((a) => a === '--append-system-prompt')).toHaveLength(1);
      const told = args[args.indexOf('--append-system-prompt') + 1];
      expect(told).toContain('NotifyUser');
      expect(told).toContain('Always answer in French.');
    } finally {
      if (before === null) fs.rmSync(settings, { force: true }); else fs.writeFileSync(settings, before);
      await m.primeStartMode(tmpDir);
    }
  });

  it('keeps a page’s note on one line on Windows too, and short enough to start the chat', () => {
    const m = make();
    const platform = process.platform;
    try {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      m.createSession({ name: 'page', cwd: tmpDir, skipPermissions: false, appendSystemPrompt: 'The page "Money".\n\n' + 'x'.repeat(40_000) });
      const args: string[] = spawnMsg().args;
      const told = args[args.indexOf('--append-system-prompt') + 1];
      expect(told).not.toMatch(/[\r\n"]/);
      expect(told.length).toBeLessThanOrEqual(28_000);
    } finally { Object.defineProperty(process, 'platform', { value: platform }); }
  });

  // Windows re-joins the arguments, and an npm-installed claude.cmd cuts the line at a break.
  it('keeps the appended prompt on one line on Windows', async () => {
    const m = make();
    const settings = path.join(os.homedir(), '.claude', 'settings.json');
    const before = fs.existsSync(settings) ? fs.readFileSync(settings, 'utf8') : null;
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(settings, JSON.stringify({ systemPrompt: 'Be "brief".\nAnswer in French.' }));
    const platform = process.platform;
    try {
      await m.primeStartMode(tmpDir);
      Object.defineProperty(process, 'platform', { value: 'win32' });
      m.createSession({ name: 'mine', cwd: tmpDir, skipPermissions: false });
      const args: string[] = spawnMsg().args;
      const told = args[args.indexOf('--append-system-prompt') + 1];
      expect(told).not.toMatch(/[\r\n"]/);
      expect(told).toContain("Be 'brief'. Answer in French.");
    } finally {
      Object.defineProperty(process, 'platform', { value: platform });
      if (before === null) fs.rmSync(settings, { force: true }); else fs.writeFileSync(settings, before);
      await m.primeStartMode(tmpDir);
    }
  });

  // Antigravity chats get the same tools through the same method, only worded differently (agy/app-tools.ts).
  it('attachAppTools sets up the same tools without a Claude Code command line, for a chat in the folder it is given', () => {
    const m = make();
    const attached = vi.fn();
    m.on('doc-comments-mcp-attached', attached);
    const tools = m.attachAppTools('agy-1', tmpDir, 'node');
    expect(mockWorker.send).not.toHaveBeenCalled();
    expect(tools.allowedToolNames[0]).toBe('mcp__youcoded__SendUserLink');
    expect(attached.mock.calls[0].slice(0, 2)).toEqual(['agy-1', tmpDir]);
    expect(tools.docCommentsServerId).toBe(attached.mock.calls[0][3]);

    // What Antigravity is given directly is what Claude Code reads from the files.
    const inFiles = Object.assign({}, ...tools.mcpConfigPaths.map((f) => JSON.parse(fs.readFileSync(f, 'utf8')).mcpServers));
    expect(tools.servers).toEqual(inFiles);
    m.createSession({ name: 'cc', cwd: tmpDir, skipPermissions: false });
    const args: string[] = spawnMsg().args;
    const configs = args.slice(args.indexOf('--mcp-config') + 1, args.indexOf('--allowedTools'));
    expect(configs).toHaveLength(tools.mcpConfigPaths.length);
    expect(args.slice(args.indexOf('--allowedTools') + 1, args.indexOf('--allowedTools') + 1 + tools.allowedToolNames.length)).toEqual(tools.allowedToolNames);
  });

  // Pages are not offered on an iPhone (App Store rule), so a Claude Code chat there gets no page tools either.
  it('gives an iPhone chat no Pages tools, and every other device the Pages tools', () => {
    const m = make();
    const tools = () => JSON.stringify(m.attachAppTools('agy-1', tmpDir, 'node'));
    expect(tools()).toContain('youcoded-pages');
    process.env.YOUCODED_HOST_OS = 'ios';
    try {
      expect(tools()).not.toContain('youcoded-pages');
      m.createSession({ name: 'cc', cwd: tmpDir, skipPermissions: false });
      expect(JSON.stringify(spawnMsg().args)).not.toContain('youcoded-pages');
    } finally { delete process.env.YOUCODED_HOST_OS; }
  });

  // Card 267: media making is offered to Claude Code chats only. The shared set-up must not carry it, or Antigravity would be handed
  // a tool whose every call is refused.
  it('media making goes to a Claude Code chat and is not in the set-up Antigravity chats share', () => {
    const m = make();
    setMediaRelayAttachment({ configPath: '/x/media.json', serverId: 'youcoded-media-1', allowedTools: ['mcp__youcoded-media-1__make_picture'], servers: { 'youcoded-media-1': { command: 'node', args: [] } } });
    try {
      const shared = m.attachAppTools('agy-1', tmpDir, 'node');
      expect(JSON.stringify(shared)).not.toContain('youcoded-media');
      m.createSession({ name: 'cc', cwd: tmpDir, skipPermissions: false });
      const args: string[] = spawnMsg().args;
      expect(args).toContain('/x/media.json');
      expect(args).toContain('mcp__youcoded-media-1__make_picture');
    } finally { setMediaRelayAttachment(null); }
  });

  it('gets its own messaging socket only when a socket folder is configured (the phone)', () => {
    make().createSession({ ...base, name: 'plain' });
    expect(spawnMsg().args).not.toContain('--messaging-socket-path');
    const info = make({ claudeMessagingSocketDir: '/data/app/tmp' }).createSession({ ...base, name: 'phone' });
    const args: string[] = sent('spawn')[1].args;
    expect(args[args.indexOf('--messaging-socket-path') + 1]).toBe(path.join('/data/app/tmp', `ccmsg-${info.id.slice(0, 8)}.sock`));
  });
});

describe('a chat that starts before the start-up chores finish (phone backend)', () => {
  it('holds the program and its input until the chores settle, then starts with the pipe name the chores chose', async () => {
    const m = make();
    let finish!: () => void;
    m.setPipeName('pipe-before-relay');
    m.setLaunchGate(new Promise<void>((r) => { finish = r; }));
    const info = m.createSession({ ...base, name: 'early' });
    await Promise.resolve();
    expect(sent('spawn')).toHaveLength(0);
    expect(m.sendInput(info.id, 'not yet')).toBe(false);
    expect(m.resizeSession(info.id, 120, 40)).toBe(false); // queued, not lost
    m.setPipeName('pipe-after-relay');
    finish();
    await vi.waitFor(() => expect(sent('spawn')).toHaveLength(1));
    expect(spawnMsg().pipeName).toBe('pipe-after-relay');
    expect(m.sendInput(info.id, 'still starting')).toBe(false); // input waits for the program to confirm
    workerMessage({ type: 'spawned', pid: 1 });
    expect(mockWorker.send).toHaveBeenCalledWith({ type: 'resize', cols: 120, rows: 40 });
    expect(m.sendInput(info.id, 'now')).toBe(true);
    expect(mockWorker.send).toHaveBeenCalledWith({ type: 'input', data: 'now' });
  });

  it('still starts when the chores fail, and later chats start at once', async () => {
    const m = make();
    m.setLaunchGate(Promise.reject(new Error('chore failed')));
    m.createSession({ ...base, name: 'after failure' });
    await vi.waitFor(() => expect(sent('spawn')).toHaveLength(1));
    m.createSession({ ...base, name: 'later' });
    expect(sent('spawn')).toHaveLength(2);
  });
});

describe('direct Claude control startup', () => {
  const bridge = () => ({ prepare: vi.fn(), execute: vi.fn(async () => ({ status: 'accepted' as const, requestId: 'r' })), isReady: vi.fn(() => true), closeSession: vi.fn(), close: vi.fn(async () => {}), on: vi.fn() });
  const plugin = { args: ['--plugin-dir', '/private/test-plugin'], env: { YOUCODED_CC_CONTROL_TOKEN: 'secret' } };
  /** A bridge whose preparation we finish by hand. */
  const held = () => {
    const control = bridge(); let prepared!: (v: any) => void;
    control.prepare.mockReturnValue(new Promise((resolve) => { prepared = resolve; }));
    return { control, prepared: (v: any = { ...plugin, env: {} }) => prepared(v), m: make({ claudeControls: control, detectClaudeMods: async () => true }) };
  };

  it.each([['2.1.299 (Claude Code)', false], ['2.0.999', false], ['1.9.400', false], ['not installed', false], ['2.1.300 (Claude Code)', true], ['2.1.302 (Claude Code)', true], ['2.2.0 (Claude Code)', true], ['3.0.1', true]])(
    'recognises Claude version %s as supported: %s', (version, ok) => { expect(supportsClaudeControlVersion(version)).toBe(ok); });

  it('keeps input unreceived until preparation finishes and the program confirms it started', async () => {
    const { control, prepared, m } = held();
    const info = m.createSession({ ...base, name: 'direct' });
    await vi.waitFor(() => expect(control.prepare).toHaveBeenCalledWith(info.id));
    expect(sent('spawn')).toHaveLength(0);
    expect(m.sendInput(info.id, 'do not lose this')).toBe(false);
    expect(m.isControlReady(info.id)).toBe(false);
    expect(await m.control(info.id, { kind: 'send-text', text: 'hello', sendId: 's' })).toMatchObject({ status: 'rejected' });
    prepared(plugin);
    await vi.waitFor(() => expect(sent('spawn')).toHaveLength(1));
    expect(spawnMsg().args).toContain('/private/test-plugin');
    expect(spawnMsg().controlEnv.YOUCODED_CC_CONTROL_TOKEN).toBe('secret');
    expect(m.sendInput(info.id, 'still starting')).toBe(false);
    workerMessage({ type: 'spawned', pid: 1 });
    expect(m.sendInput(info.id, 'raw')).toBe(true);
    expect(m.isControlReady(info.id)).toBe(true);
    expect(await m.control(info.id, { kind: 'send-text', text: 'hello', sendId: 's' })).toMatchObject({ status: 'accepted' });
    expect(control.execute).toHaveBeenCalledTimes(1);
  });

  it('never starts a chat that was closed, or being handed off, while it was preparing', async () => {
    for (const how of ['destroy', 'handoff'] as const) {
      mockWorker.send.mockClear();
      const { control, prepared, m } = held();
      const info = m.createSession({ ...base, name: how });
      await vi.waitFor(() => expect(control.prepare).toHaveBeenCalled());
      const stopped = how === 'handoff' ? m.stopSessionForHandoff(info.id) : (m.destroySession(info.id), null);
      // WHY: no spawn was sent yet, so no terminal exists and the stop is provable at once instead of timing out.
      if (stopped) expect(await stopped).toEqual({ status: 'stopped' });
      prepared();
      await vi.waitFor(() => expect(control.closeSession).toHaveBeenCalledWith(info.id));
      expect(sent('spawn')).toHaveLength(0);
      if (stopped) expect(m.listSessions()).toHaveLength(0);
    }
  });

  it('still waits for the program to really exit once it was told to start but has not confirmed', async () => {
    const control = bridge(); control.prepare.mockResolvedValue(null);
    const m = make({ claudeControls: control, detectClaudeMods: async () => true });
    const info = m.createSession({ ...base, name: 'spawn-in-flight' });
    await vi.waitFor(() => expect(sent('spawn')).toHaveLength(1));
    const stopped = m.stopSessionForHandoff(info.id);
    expect(mockWorker.send).toHaveBeenCalledWith({ type: 'stop-for-handoff' }, expect.any(Function));
    expect(m.listSessions()).toHaveLength(1);
    workerMessage({ type: 'exit', exitCode: 0 });
    expect(await stopped).toEqual({ status: 'stopped' });
  });

  it('asks again after a version check that failed, instead of remembering it for the whole run', async () => {
    const control = bridge(); control.prepare.mockResolvedValue(null);
    const detect = vi.fn<() => Promise<boolean>>().mockRejectedValueOnce(new Error('timed out')).mockResolvedValue(true);
    const manager = make({ claudeControls: control, detectClaudeMods: detect });
    manager.createSession({ name: 'busy boot', cwd: tmpDir, skipPermissions: false });
    await vi.waitFor(() => expect(mockWorker.send.mock.calls.some(([m]: any[]) => m.type === 'spawn')).toBe(true));
    const next = manager.createSession({ name: 'later', cwd: tmpDir, skipPermissions: false });
    await vi.waitFor(() => expect(control.prepare).toHaveBeenCalledWith(next.id));
  });

  it('falls back to the plain terminal when preparation fails, and on a CLI too old for it', async () => {
    const failing = bridge(); failing.prepare.mockRejectedValue(new Error('no'));
    make({ claudeControls: failing, detectClaudeMods: async () => true }).createSession({ ...base, name: 'broken' });
    await vi.waitFor(() => expect(sent('spawn')).toHaveLength(1));
    expect(failing.closeSession).toHaveBeenCalled();
    expect(spawnMsg().controlEnv).toBeUndefined();

    const old = bridge();
    const m = make({ claudeControls: old, detectClaudeMods: async () => false });
    const info = m.createSession({ ...base, name: 'old' });
    await vi.waitFor(() => expect(sent('spawn')).toHaveLength(2));
    workerMessage({ type: 'spawned', pid: 1 });
    expect(old.prepare).not.toHaveBeenCalled();
    expect(await m.control(info.id, { kind: 'stop' })).toEqual({ status: 'unavailable' });
    expect(await m.control('missing', { kind: 'stop' })).toMatchObject({ status: 'rejected' });
  });

  it('forwards stop receipts for live chats, drops them once the chat is gone, and closes the poll when it exits', () => {
    const control = bridge(); control.prepare.mockResolvedValue(null);
    const m = make({ claudeControls: control, detectClaudeMods: async () => true });
    const info = m.createSession({ ...base, name: 'stop' });
    const targeted = vi.fn(); const settled = vi.fn();
    m.on('claude-control-stop-targeted', targeted); m.on('claude-control-settled', settled);
    const subs = control.on.mock.calls as unknown as Array<[string, (...a: any[]) => void]>;
    const target = subs.find(([e]) => e === 'stop-targeted')![1]; const receipt = subs.find(([e]) => e === 'settled')![1];
    target(info.id, 'r1', 'u1'); receipt(info.id, { kind: 'stop' }, { status: 'accepted', requestId: 'r1' });
    expect(targeted).toHaveBeenCalledExactlyOnceWith(info.id, 'r1', 'u1');
    expect(settled).toHaveBeenCalledExactlyOnceWith(info.id, { kind: 'stop' }, { status: 'accepted', requestId: 'r1' });
    m.destroySession(info.id);
    expect(control.closeSession).toHaveBeenCalledWith(info.id);
    target(info.id, 'late'); receipt(info.id, { kind: 'stop' }, { status: 'accepted', requestId: 'late' });
    expect(targeted).toHaveBeenCalledTimes(1);
    expect(settled).toHaveBeenCalledTimes(1);
    m.destroyAll();
    expect(control.close).toHaveBeenCalled();
  });
});

describe('the terminal talking to a running chat', () => {
  it('passes output and sizes up, and input, acknowledgements and repaint requests down', () => {
    const m = make();
    const info = m.createSession({ ...base, name: 't', cols: 80, rows: 24 });
    const noter = vi.fn(() => ({ epoch: 'e', offset: 5 }));
    m.setChunkNoter(noter);
    const out: any[] = []; const sizes: string[] = [];
    m.on('pty-output', (...a: any[]) => out.push(a));
    m.on('pty-size', (id: string, c: number, r: number) => sizes.push(`${id === info.id ? 'S' : id} ${c}x${r}`));
    workerMessage({ type: 'data', data: 'hello world' });
    expect(out).toEqual([[info.id, 'hello world', { epoch: 'e', offset: 5 }]]);

    // WHY: the worker is the one authority on size; a request alone changes nothing the manager reports
    workerMessage({ type: 'spawned', pid: 1 });
    expect(m.resizeSession(info.id, 100, 30)).toBe(true);
    expect(mockWorker.send).toHaveBeenCalledWith({ type: 'resize', cols: 100, rows: 30 });
    expect(m.getPtySize(info.id)).toEqual({ cols: 80, rows: 24 });
    expect(sizes).toEqual([]);
    workerMessage({ type: 'size', cols: 79, rows: 24 });
    workerMessage({ type: 'size', cols: 100, rows: 30 });
    expect(sizes).toEqual(['S 79x24', 'S 100x30']);
    expect(m.getPtySize(info.id)).toEqual({ cols: 100, rows: 30 });

    expect(m.ackOutput(info.id, 1234)).toBe(true);
    expect(mockWorker.send).toHaveBeenCalledWith({ type: 'ack', n: 1234 });
    expect(m.bounceSize(info.id)).toBe(true);
    expect(mockWorker.send).toHaveBeenCalledWith({ type: 'bounce' });
    expect(m.sendInput(info.id, 'hi\r')).toBe(true);
    expect(mockWorker.send).toHaveBeenCalledWith({ type: 'input', data: 'hi\r' });
    for (const f of [() => m.ackOutput('nope', 5), () => m.bounceSize('nope'), () => m.sendInput('nope', 'x'), () => m.resizeSession('nope', 1, 1)]) expect(f()).toBe(false);

    // a worker whose pipe has closed makes every send report failure, never throw
    mockWorker.send = vi.fn(() => { throw new Error('closed'); });
    expect([m.sendInput(info.id, 'x'), m.ackOutput(info.id, 1), m.bounceSize(info.id), m.resizeSession(info.id, 1, 1)]).toEqual([false, false, false, false]);
  });

  it('answers a queue request only with the matching acknowledgement, and says blocked when it cannot ask', async () => {
    const m = make();
    const info = m.createSession({ ...base, name: 'queue' });
    expect(await m.queueWorkerCommand('nope', {} as any)).toEqual({ status: 'blocked' });
    workerMessage({ type: 'spawned', pid: 1 });
    const command = { type: 'queue-acquire' as const, attemptId: 'attempt', incarnation: 'live', boundarySeq: 1, expiresAt: Date.now() + 10000 };
    const pending = m.queueWorkerCommand(info.id, command);
    const asked = mockWorker.send.mock.lastCall![0];
    expect(asked).toMatchObject(command);
    expect(asked.requestId).toBeTypeOf('string');
    const receive = lastHandler('message');
    receive({ type: 'queue-worker-result', requestId: 'unrelated', attemptId: 'attempt', status: 'owned' });
    receive({ type: 'queue-worker-result', requestId: asked.requestId, attemptId: 'other', status: 'owned' });
    receive({ type: 'queue-worker-result', requestId: asked.requestId, attemptId: 'attempt', status: 'owned' });
    expect(await pending).toEqual({ status: 'owned' });
    expect(mockWorker.off).toHaveBeenCalled();
    // a worker that dies mid-question never counts as an answer
    const second = m.queueWorkerCommand(info.id, command);
    handlers.disconnect();
    expect(await second).toEqual({ status: 'unknown' });
  });
});

describe('a chat ending', () => {
  const codesOf = (m: SessionManager) => { const codes: number[] = []; m.on('session-exit', (_id: string, c: number) => codes.push(c)); return codes; };

  it('reports the worker exit once, removes the chat and runs its clean-up', () => {
    const m = make();
    const info = m.createSession({ ...base, name: 'x' });
    const codes = codesOf(m); const cleaned = vi.fn();
    m.onSessionClose(info.id, cleaned);
    workerMessage({ type: 'exit', exitCode: 3 });
    expect(codes).toEqual([3]);
    expect(cleaned).toHaveBeenCalledTimes(1);
    expect(m.listSessions()).toHaveLength(0);
    workerMessage({ type: 'exit', exitCode: 3 });
    expect(codes).toEqual([3]);
  });

  it('a worker that cannot start ends the chat as a failure; a deliberate close says nothing more afterwards', () => {
    const m = make();
    const failing = m.createSession({ ...base, name: 'fails' });
    const codes = codesOf(m); const cleaned = vi.fn();
    m.onSessionClose(failing.id, cleaned);
    handlers.error(new Error('spawn failed'));
    expect(codes).toEqual([1]);
    expect(cleaned).toHaveBeenCalledTimes(1);
    expect(m.getPtySize(failing.id)).toBeNull();
    expect(m.hasSession(failing.id)).toBe(false);

    const closed = m.createSession({ ...base, name: 'closed' });
    const exitHandler = handlers.exit;
    const cleanedClosed = vi.fn();
    m.onSessionClose(closed.id, cleanedClosed);
    m.destroySession(closed.id);
    expect(cleanedClosed).toHaveBeenCalledTimes(1);
    exitHandler();
    expect(codes).toEqual([1, 0]);
  });

  describe('when the worker process exits', () => {
    beforeEach(() => { vi.useFakeTimers(); mockWorker.connected = true; });

    it.each([
      ['a clean exit whose process event beats its message', 'exit-first', [0]],
      ['a worker that died without a message, once the channel closes', 'died', [1]],
      ['a worker whose channel never reports closing', 'no-close', [1]],
    ] as const)('%s', (_n, how, expected) => {
      const m = make();
      m.createSession({ ...base, name: 'x' });
      const codes = codesOf(m);
      lastHandler('exit')();
      if (how === 'exit-first') {
        expect(codes).toEqual([]); // WHY: nothing is decided until the real message had its chance
        lastHandler('message')({ type: 'exit', exitCode: 0 });
        lastHandler('disconnect')();
      }
      // WHY: a closed channel means every frame was delivered, so the verdict comes at once without waiting out the settle time
      if (how === 'died') { lastHandler('disconnect')(); expect(codes).toEqual([1]); }
      vi.advanceTimersByTime(1000);
      expect(codes).toEqual(expected);
    });

    it('keeps a deliberate handoff stop clean even when the exit event comes first and the frame carries a signal code', () => {
      const m = make();
      const info = m.createSession({ ...base, name: 'handoff' });
      const codes = codesOf(m);
      void m.stopSessionForHandoff(info.id);
      lastHandler('exit')();
      lastHandler('message')({ type: 'exit', exitCode: 143 });
      lastHandler('disconnect')();
      vi.advanceTimersByTime(1000);
      expect(codes).toEqual([0]);
    });
  });
});

describe('handing a chat over to another device', () => {
  it('is confirmed only by the program really exiting, shared between askers, and blocks input meanwhile', async () => {
    const m = make();
    const info = m.createSession({ ...base, name: 'handoff' });
    const exits = vi.fn(); const stopped = vi.fn();
    m.on('session-stopped', stopped); m.on('session-exit', exits);
    const first = m.stopSessionForHandoff(info.id);
    expect(m.stopSessionForHandoff(info.id)).toBe(first);
    expect(mockWorker.send).toHaveBeenCalledWith({ type: 'stop-for-handoff' }, expect.any(Function));
    expect(mockWorker.disconnect).not.toHaveBeenCalled();
    expect(m.sendInput(info.id, 'late turn\r')).toBe(false);
    expect(await m.control(info.id, { kind: 'stop' })).toMatchObject({ status: 'rejected' });
    expect(await m.queueWorkerCommand(info.id, { type: 'queue-acquire' } as any)).toEqual({ status: 'blocked' });
    expect(m.listSessions()).toHaveLength(1);
    // WHY: a killed program reports a signal code, but a deliberate stop is a clean exit
    workerMessage({ type: 'exit', exitCode: 129 });
    expect(exits).toHaveBeenCalledWith(info.id, 0, 'claude'); // the provider: the chat is already gone by now
    expect(mockWorker.send).toHaveBeenCalledWith({ type: 'handoff-exit-received' });
    expect(await first).toEqual({ status: 'stopped' });
    expect(stopped).toHaveBeenCalledOnce();
    handlers.exit(0);
    expect(exits).toHaveBeenCalledTimes(1);
    expect(await m.stopSessionForHandoff(info.id)).toEqual({ status: 'unknown' });
  });

  it('is not inferred from a natural exit, a native chat, or an early close', async () => {
    const m = make();
    const info = m.createSession({ ...base, name: 'natural' });
    workerMessage({ type: 'exit', exitCode: 0 });
    expect(await m.stopSessionForHandoff(info.id)).toEqual({ status: 'unknown' });
    const native = m.createSession({ ...base, name: 'native', provider: 'native', binding: { providerId: 'openrouter', modelId: 'test' } as any });
    expect(await m.stopSessionForHandoff(native.id)).toEqual({ status: 'unknown' });

    const early = m.createSession({ ...base, name: 'early' });
    const events: string[] = [];
    m.on('session-exit', () => events.push('exit')); m.on('session-stopped', () => events.push('stopped'));
    m.destroySession(early.id);
    handlers.disconnect();
    workerMessage({ type: 'exit', exitCode: 0 });
    // WHY: a close is not proof the program stopped, and a frame arriving after the worker died cannot become proof
    expect(events).toEqual(['exit']);
  });

  it.each(['exit', 'disconnect', 'error', 'send-error', 'kill-error', 'destroy', 'timeout'])('is never certified when the worker %s without a PTY exit', async (failure) => {
    vi.useFakeTimers();
    const m = make();
    const info = m.createSession({ ...base, name: 'handoff' });
    if (failure === 'kill-error') mockWorker.send.mockImplementationOnce(() => { throw new Error('send failed'); });
    const stop = m.stopSessionForHandoff(info.id);
    if (failure === 'exit') handlers.exit(0);
    if (failure === 'disconnect') handlers.disconnect();
    if (failure === 'error') handlers.error(new Error('crash'));
    if (failure === 'send-error') mockWorker.send.mock.lastCall?.[1](new Error('send failed'));
    if (failure === 'destroy') m.destroySession(info.id);
    if (failure === 'timeout') await vi.runAllTimersAsync();
    expect(await stop).toEqual({ status: 'unknown' });
    if (['timeout', 'send-error', 'kill-error'].includes(failure)) {
      // the fence stays up until a genuine exit
      expect(m.sendInput(info.id, 'late turn\r')).toBe(false);
      // asking again forces the end; without a real exit it is still not proof
      const again = m.stopSessionForHandoff(info.id);
      await vi.runAllTimersAsync();
      expect(await again).toEqual({ status: 'unknown' });
    }
    workerMessage({ type: 'exit', exitCode: 0 });
    // A queued exit frame delivered after worker death cannot resurrect proof.
    if (failure === 'exit') expect(mockWorker.send).not.toHaveBeenCalledWith({ type: 'handoff-exit-received' });
    expect(await stop).toEqual({ status: 'unknown' });
  });

  describe('the lease a transferred chat holds', () => {
    /** A chat whose exit is wired through the transferred-lease gate; `teardown` is what session-exit awaits. */
    function leaseFixture(opts: { teardown?: Promise<void>; pinById?: boolean; passTeardownToAdmission?: boolean } = {}) {
      const m = make();
      const info = m.createSession({ ...base, name: 'transferred' });
      const release = vi.fn(async () => {});
      const admission = createResumeAdmission({ acquire: vi.fn(async () => ({ ok: true })), release, getLive: () => undefined });
      const pinRelease = vi.fn(); const state = { pinned: true };
      const teardown = opts.teardown ?? Promise.resolve();
      const gate = createTransferredExitGate(admission, (id: string) => (opts.pinById ? id === info.id : true) && state.pinned, () => { state.pinned = false; pinRelease(); });
      m.on('session-stopped', gate.onStopped);
      m.on('session-exit', (id: string) => { if (!gate.onExit(id, 'conversation', teardown)) admission.markExit('conversation', ...(opts.passTeardownToAdmission ? [teardown] : []) as []); });
      return { m, info, release, admission, pinRelease, state, gate };
    }

    it('stays held when the chat is closed directly, until the program itself reports exit before disconnect', async () => {
      const f = leaseFixture({ pinById: true });
      f.m.destroySession(f.info.id);
      await Promise.resolve();
      expect(f.admission.isUnsafe('conversation')).toBe(true);
      handlers.disconnect();
      workerMessage({ type: 'exit', exitCode: 0 });
      expect([f.release.mock.calls.length, f.pinRelease.mock.calls.length]).toEqual([0, 0]);

      const g = leaseFixture();
      g.m.destroySession(g.info.id);
      expect(g.release).not.toHaveBeenCalled();
      workerMessage({ type: 'exit', exitCode: 0 });
      await vi.waitFor(() => expect(g.release).toHaveBeenCalledTimes(1));
      expect(g.pinRelease).toHaveBeenCalledTimes(1);
      handlers.exit(0); g.gate.onStopped(g.info.id); g.gate.onExit(g.info.id, 'conversation', Promise.resolve());
      expect([g.release.mock.calls.length, g.pinRelease.mock.calls.length]).toEqual([1, 1]);
    });

    it('is released exactly once when the program exits on its own, and only after teardown succeeds', async () => {
      const done = leaseFixture({ pinById: true });
      workerMessage({ type: 'exit', exitCode: 0 });
      await vi.waitFor(() => expect(done.release).toHaveBeenCalledTimes(1));
      expect(done.pinRelease).toHaveBeenCalledTimes(1);
      handlers.exit(0);
      expect(done.release).toHaveBeenCalledTimes(1);

      for (const outcome of ['resolves', 'rejects']) {
        let finish!: () => void; let fail!: (e: Error) => void;
        const teardown = new Promise<void>((res, rej) => { finish = res; fail = rej; });
        const f = leaseFixture({ teardown, passTeardownToAdmission: true });
        workerMessage({ type: 'exit', exitCode: 0 });
        expect(f.pinRelease).not.toHaveBeenCalled();
        expect(f.admission.isUnsafe('conversation')).toBe(true);
        f.gate.onStopped(f.info.id); f.gate.onExit(f.info.id, 'conversation', teardown); // duplicate proof cannot settle twice
        if (outcome === 'rejects') {
          fail(new Error('append chain failed'));
          await Promise.resolve(); await Promise.resolve();
          expect([f.release.mock.calls.length, f.pinRelease.mock.calls.length]).toEqual([0, 0]);
          expect(f.admission.isUnsafe('conversation')).toBe(true);
        } else {
          finish();
          await vi.waitFor(() => expect(f.release).toHaveBeenCalledTimes(1));
          expect(f.pinRelease).toHaveBeenCalledTimes(1);
        }
      }
    });

    it('is kept when the exit proof arrives but teardown fails', async () => {
      const rejected = Promise.reject(new Error('native teardown failed'));
      rejected.catch(() => {});
      const f = leaseFixture({ teardown: rejected });
      f.m.destroySession(f.info.id);
      workerMessage({ type: 'exit', exitCode: 0 });
      await vi.waitFor(() => expect(f.admission.isUnsafe('conversation')).toBe(true));
      expect(f.release).not.toHaveBeenCalled();
      expect(f.state.pinned).toBe(true);
    });
  });
});

describe('refreshing plugins in open chats', () => {
  const reloads = () => typed().filter((m: any) => m.data === '/reload-plugins\r');
  beforeEach(() => { vi.useFakeTimers(); });

  it('sends after the delay, waits while a permission or pop-up holds the keyboard, and gives up after the retry cap', () => {
    const m = make();
    const info = m.createSession({ ...base, name: 's1' });
    workerMessage({ type: 'spawned', pid: 1 });
    m.broadcastReloadPlugins(100);
    expect(reloads()).toHaveLength(0);
    vi.advanceTimersByTime(100);
    expect(reloads()).toHaveLength(1);

    let blocked = true;
    m.setReloadPluginsGate(() => blocked);
    m.broadcastReloadPlugins(100);
    vi.advanceTimersByTime(5100);
    expect(reloads()).toHaveLength(1);
    blocked = false;
    vi.advanceTimersByTime(5000);
    expect(reloads()).toHaveLength(2);

    // an unreported pop-up read off the screen blocks as well
    m.setInputBlocked(info.id, true);
    m.broadcastReloadPlugins(100);
    vi.advanceTimersByTime(5100);
    expect(reloads()).toHaveLength(2);
    m.setInputBlocked(info.id, false);
    vi.advanceTimersByTime(5000);
    expect(reloads()).toHaveLength(3);

    m.setReloadPluginsGate(() => true);
    m.broadcastReloadPlugins(0);
    vi.advanceTimersByTime(10 * 60 * 1000);
    expect(reloads()).toHaveLength(3);
  });

  it('drops the retry when the chat is closed in the meantime, and does not mark a closed chat as blocked', () => {
    const m = make();
    const info = m.createSession({ ...base, name: 's1' });
    workerMessage({ type: 'spawned', pid: 1 });
    let blocked = true;
    m.setReloadPluginsGate(() => blocked);
    m.broadcastReloadPlugins(0);
    vi.advanceTimersByTime(0);
    m.destroySession(info.id);
    m.setInputBlocked(info.id, true); // WHY: a closed chat must not leave a block behind
    blocked = false;
    vi.advanceTimersByTime(5000);
    expect(reloads()).toHaveLength(0);
  });
});

describe('plain terminal chats ("Run in terminal")', () => {
  const COMMAND = 'sudo pacman -S rocm-hip-runtime';
  const shellOpts = (extra: object = {}) => ({ ...base, name: 'fish', provider: 'shell' as const, shellToken: prepareRunInTerminal('echo placeholder').shellToken, ...extra });
  const madeShell = (extra: object = {}) => { const m = make(); m.setPipeName('pipe-x'); return { m, info: m.createSession(shellOpts(extra)) }; };

  it('spawns the person\'s own shell with no Claude flags, no hook pipe and no model, while a Claude chat keeps its own', () => {
    const { info } = madeShell({ skipPermissions: true, model: 'claude-sonnet-4-6', resumeSessionId: 'abc' });
    // WHY: with a real pipe or id, Claude Code started inside the terminal would attach a transcript to a plain shell
    expect(spawnMsg()).toMatchObject({ command: resolveShellCommand(), args: [], pipeName: '', sessionId: '' });
    expect(info).toMatchObject({ provider: 'shell', shellName: shellDisplayName(resolveShellCommand()) });
    expect(info.model).toBeUndefined();
    const cc = make(); cc.setPipeName('pipe-x');
    const claude = cc.createSession({ ...base, name: 'cc' });
    expect(sent('spawn')[1]).toMatchObject({ command: 'claude', pipeName: 'pipe-x', sessionId: claude.id });
  });

  it('types the command on the first output without pressing Enter, exactly once, and never into a Claude chat', () => {
    madeShell({ initialCommand: COMMAND });
    expect(typed()).toEqual([]);
    workerMessage({ type: 'data', data: 'welcome\r\n' });
    workerMessage({ type: 'data', data: '$ ' });
    expect(typed()).toHaveLength(1);
    // WHY: the carriage return is the difference between "here is the command" and "I ran a sudo command on your machine"
    expect(typed()[0]).toEqual({ type: 'input-chunked', data: COMMAND });

    mockWorker.send.mockClear();
    madeShell(); workerMessage({ type: 'data', data: '$ ' });
    make().createSession({ ...base, name: 'cc', initialCommand: COMMAND }); workerMessage({ type: 'data', data: 'hi' });
    expect(typed()).toEqual([]);
  });

  it('types it anyway after the fallback wait for a silent shell, only once, and counts that wait from launch', async () => {
    vi.useFakeTimers();
    madeShell({ initialCommand: 'echo hi' });
    expect(typed()).toEqual([]);
    await vi.advanceTimersByTimeAsync(3100);
    expect(typed().map((m: any) => m.data)).toEqual(['echo hi']);
    workerMessage({ type: 'data', data: '$ ' });
    expect(typed()).toHaveLength(1);

    mockWorker.send.mockClear();
    const m = make(); let open!: () => void;
    m.setLaunchGate(new Promise<void>((r) => { open = r; }));
    m.createSession(shellOpts({ initialCommand: COMMAND }));
    await vi.advanceTimersByTimeAsync(4000);
    expect(typed()).toEqual([]);
    open();
    await vi.advanceTimersByTimeAsync(3001);
    expect(typed().map((x: any) => x.data)).toEqual([COMMAND]);
  });

  it('is never sent a plugin refresh, and cannot be opened without the validator\'s token', () => {
    vi.useFakeTimers();
    const { m } = madeShell();
    mockWorker.send.mockClear();
    m.broadcastReloadPlugins(0);
    vi.advanceTimersByTime(10);
    expect(typed()).toEqual([]);
    const m2 = make();
    const bad = [undefined, 'run-in-terminal', Symbol('run-in-terminal')];
    for (const shellToken of bad) expect(() => m2.createSession({ ...base, name: 'fish', provider: 'shell', initialCommand: 'echo hi', shellToken } as any)).toThrow(/prepareRunInTerminal/);
    const ok = prepareRunInTerminal('echo hi');
    expect(m2.createSession({ ...base, name: 'fish', provider: 'shell', initialCommand: ok.command, shellToken: ok.shellToken }).provider).toBe('shell');
  });

  it.each([
    ['a carriage return', 'echo a\recho b', /carriage return at character 7/],
    ['a line feed', 'echo a\necho b', /line feed/],
    ['a tab', 'echo a\techo b', /tab/],
    ['a carriage return after an emoji, counted as people count', 'echo 😀\recho', /character 7/],
    ['an escape', 'echo \x1b[31m', /control character \(U\+001B\)/],
    ['a null', 'echo \x00', /control character \(U\+0000\)/],
    ['a delete', 'echo \x7f', /control character \(U\+007F\)/],
    ['nothing', '', /no command/],
    ['only spaces', '   ', /no command/],
    ['not text', { command: 'x' }, /no command/],
  ])('refuses a command with %s, because it would run itself', (_name, command, why) => {
    expect(() => prepareRunInTerminal(command)).toThrow(why);
  });

  it('accepts what real install commands need, and refuses a shell that is not installed', () => {
    for (const cmd of [
      'sudo pacman -S --needed rocm-hip-runtime hipblas; echo "done"', 'sudo apt-get update && sudo apt-get install -y x',
      'curl -fsSL https://example.com/key | sudo gpg --dearmor -o /etc/keyring.gpg', 'echo "deb [arch=$(dpkg --print-architecture)] https://r.example.com"',
      "sudo dnf install -y 'rocm-hip*'", 'cd "/home/user/My Documents/setup" && ./install.sh', 'echo naïve — ✅',
    ]) expect(prepareRunInTerminal(cmd).command).toBe(cmd);
    expect(prepareRunInTerminal('echo hi').shell).toBe(resolveShellCommand());
    if (process.platform === 'win32') return;
    const real = process.env.SHELL;
    try {
      process.env.SHELL = '/definitely/not/a/shell';
      expect(() => prepareRunInTerminal('echo hi')).toThrow(/\/definitely\/not\/a\/shell.*does not exist/);
      process.env.SHELL = '/usr/bin/fish';
      expect(resolveShellCommand()).toBe('/usr/bin/fish');
      delete process.env.SHELL;
      expect(resolveShellCommand()).toBe('/bin/sh');
    } finally { if (real === undefined) delete process.env.SHELL; else process.env.SHELL = real; }
    expect([shellDisplayName('/usr/bin/fish'), shellDisplayName('/bin/zsh'), shellDisplayName('powershell.exe')]).toEqual(['fish', 'zsh', 'powershell']);
  });
});

describe('the environment a session starts with', () => {
  afterEach(() => { vi.unstubAllEnvs(); });
  it('drops the identity and control token of the session the app was started from, and keeps the rest', () => {
    const inherited = ['CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_EFFORT', 'YOUCODED_CC_CONTROL_URL', 'YOUCODED_CC_CONTROL_TOKEN'];
    for (const name of inherited) vi.stubEnv(name, 'outer');
    vi.stubEnv('SSH_AUTH_SOCK', '/run/agent');
    const manager = make();
    try {
      manager.createSession({ cwd: tmpDir, name: 'nested start', skipPermissions: false });
      const { env } = vi.mocked(spawn).mock.lastCall![2] as { env: NodeJS.ProcessEnv };
      expect(inherited.filter((name) => name in env)).toEqual([]);
      expect(env.SSH_AUTH_SOCK).toBe('/run/agent');
    } finally { manager.destroyAll(); }
  });
});

describe('a listener for a chat ending', () => {
  it.each(['exit message', 'worker error'])('has already dropped the session when session-exit is heard (%s)', (route) => {
    const m = make();
    const info = m.createSession({ name: 'gone', cwd: tmpDir, skipPermissions: false });
    const seen: unknown[] = [];
    m.on('session-exit', (id: string) => seen.push(m.getSession(id)));
    const last = (ev: string) => mockWorker.on.mock.calls.slice().reverse().find((c: any) => c[0] === ev)![1];
    if (route === 'exit message') last('message')({ type: 'exit', exitCode: 0 });
    else last('error')(new Error('spawn failed'));
    expect(seen).toEqual([undefined]);
    expect(m.getSession(info.id)).toBeUndefined();
  });
});

describe('provider launch paths', () => {
  it('makes an Antigravity session with no PTY worker, so it can never launch claude', () => {
    const manager = make();
    mockWorker.send.mockClear();
    const created: unknown[] = [];
    manager.on('session-created', (i) => created.push(i));
    const info = manager.createSession({ cwd: tmpDir, name: 'agy', skipPermissions: false, provider: 'antigravity' });
    expect(info).toMatchObject({ provider: 'antigravity', cwd: tmpDir, status: 'active' });
    expect(created).toEqual([info]);
    expect(mockWorker.send).not.toHaveBeenCalled();
    expect(manager.getSession(info.id)?.provider).toBe('antigravity');
  });

  it('resumes an Antigravity chat under its own id with no PTY worker', () => {
    const manager = make();
    mockWorker.send.mockClear();
    const info = manager.createSession({ cwd: tmpDir, name: 'agy', skipPermissions: false, provider: 'antigravity', resumeSessionId: 'old' });
    expect(info).toMatchObject({ id: 'old', provider: 'antigravity', status: 'active' });
    expect(mockWorker.send).not.toHaveBeenCalled();
  });

  it('refuses a provider string it has never heard of instead of launching claude for it', () => {
    const manager = make();
    mockWorker.send.mockClear();
    expect(() => manager.createSession({ cwd: tmpDir, name: 'x', skipPermissions: false, provider: '__test__' as never })).toThrow(/Unknown session provider/);
    expect(mockWorker.send).not.toHaveBeenCalled();
  });

  it('still treats an absent provider as Claude Code (legacy callers)', () => {
    const manager = make();
    try { expect(manager.createSession({ cwd: tmpDir, name: 'legacy', skipPermissions: false }).provider).toBe('claude'); }
    finally { manager.destroyAll(); }
  });
});

describe('a chat in a folder that is gone', () => {
  const gone = path.join(tmpDir, 'moved-away');

  it.each([
    ['a new Claude Code chat', {}],
    ['a resumed Claude Code chat', { resumeSessionId: 'abc' }],
    ['a new built-in chat', { provider: 'native' as const, binding: { providerId: 'p', modelId: 'm' } }],
    ['a new Antigravity chat', { provider: 'antigravity' as const }],
  ])('refuses %s, naming the folder, instead of running it in the home folder', (_label, extra) => {
    const manager = make();
    mockWorker.send.mockClear();
    try {
      expect(() => manager.createSession({ name: 'x', cwd: gone, skipPermissions: true, ...extra })).toThrow(`That folder is no longer there: ${gone}`);
      expect(manager.listSessions()).toHaveLength(0);
      expect(mockWorker.send).not.toHaveBeenCalled();
    } finally { manager.destroyAll(); }
  });

  it('still uses home when no folder was asked for, and lets a built-in resume find its own', () => {
    const manager = make();
    try {
      expect(manager.createSession({ name: 'x', cwd: '', skipPermissions: false }).cwd).toBe(os.homedir());
      expect(manager.createSession({ name: 'x', cwd: gone, skipPermissions: false, provider: 'native', resumeSessionId: 'n1' }).cwd).toBe(os.homedir());
      expect(manager.createSession({ name: 'x', cwd: gone, skipPermissions: false, provider: 'antigravity', resumeSessionId: 'a1' }).cwd).toBe(os.homedir());
    } finally { manager.destroyAll(); }
  });
});
