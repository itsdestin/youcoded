// Talk-only start (Mesh, design 5.4), the Claude Code side: what the program is started WITH. Pins that a chat without its project gets no built-in tool, none of the app's file or browser tools,
// and none of the person's own tool servers; that the note rides the assistant's instructions; and that a start the Mesh makes can never fall back to the home folder.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import os from 'os';
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { SessionManager } from '../src/main/session-manager';
import { prepareTalkOnlySettings, TALK_ONLY_RELAY_EVENTS } from '../src/main/talk-only-settings';
import { createRequire } from 'module';

const tmpDir = os.tmpdir();
const mockWorker = { send: vi.fn(), on: vi.fn(), off: vi.fn(), disconnect: vi.fn(), kill: vi.fn(), stderr: { on: vi.fn() } };
vi.mock('child_process', () => ({ fork: vi.fn(() => mockWorker), spawn: vi.fn(() => mockWorker) }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: vi.fn(() => tmpDir) } }));

const argsOfLast = (): string[] => mockWorker.send.mock.calls.at(-1)![0].args;
const envOfLast = (): Record<string, string> => (vi.mocked(spawn).mock.calls.at(-1) as any)[2].env;
const ID = '3b1f0c52-6a7d-4e2c-9d11-5f0a8e7c2b64';
let manager: SessionManager;
beforeEach(() => { vi.clearAllMocks(); manager = new SessionManager(); });

describe('a talk-only start of a Claude Code chat', () => {
  it('starts with no built-in tool, only the people-facing tools, the chat\'s own id and the note in the instructions', () => {
    manager.createSession({ name: 'p', cwd: tmpDir, skipPermissions: false, provider: 'claude', resumeSessionId: ID, meshStart: true, talkOnly: { transcriptCwd: '/gone/project' }, contextNote: 'NOTE-TEXT' });
    const a = argsOfLast();
    // `--tools ""`: an EMPTY list of built-in tools (no file read or write, no commands, no web)
    expect(a[a.indexOf('--tools') + 1]).toBe('');
    expect(a).toContain('--strict-mcp-config');            // the person's own tool servers are ignored
    expect(a).toContain('--restricted');                   // and the person's own hooks, plugins and custom commands (probed: they ran without this)
    expect(a[a.indexOf('--resume') + 1]).toBe(ID);          // the SAME conversation id (never a new conversation)
    expect(a[a.indexOf('--append-system-prompt') + 1]).toMatch(/NOTE-TEXT$/);   // after the link tool's own instructions (one flag, joined)
    expect(a[a.indexOf('--system-prompt-snapshot') + 1]).toBe('off');   // else a resumed chat ignores the note (probed)
    // exactly one app tool server stays (the link and notify tools: they only reach the person); the document-comment, page and browser servers are not attached
    const config = JSON.parse(fs.readFileSync(a[a.indexOf('--mcp-config') + 1], 'utf8'));
    expect(Object.keys(config.mcpServers)).toEqual(['youcoded']);
    expect(a.slice(a.indexOf('--allowedTools') + 1).filter((x) => !x.startsWith('--'))).toEqual(['mcp__youcoded__SendUserLink', 'mcp__youcoded__NotifyUser']);   // both only reach the person: a link, a notification
  });
  it('never skips permissions, whatever the caller or a carried mode asked', () => {
    for (const asked of [{ skipPermissions: true }, { skipPermissions: false, startMode: 'auto' }]) {
      const info = manager.createSession({ name: 'p', cwd: tmpDir, provider: 'claude', resumeSessionId: ID, meshStart: true, talkOnly: { transcriptCwd: '/gone/project' }, ...asked });
      const a = argsOfLast();
      expect(a).not.toContain('--dangerously-skip-permissions');
      expect(a[a.indexOf('--permission-mode') + 1]).toBe('default');
      expect([info.skipPermissions, info.permissionMode]).toEqual([false, 'normal']);
    }
  });
  it('an ordinary start has none of those flags, and a note alone (files are back) adds only the instructions', () => {
    manager.createSession({ name: 'p', cwd: tmpDir, skipPermissions: false, provider: 'claude', resumeSessionId: ID });
    const plain = argsOfLast();
    for (const f of ['--tools', '--strict-mcp-config', '--restricted', '--system-prompt-snapshot']) expect(plain).not.toContain(f);
    manager.createSession({ name: 'p', cwd: tmpDir, skipPermissions: false, provider: 'claude', resumeSessionId: ID, meshStart: true, contextNote: 'BACK' });
    const back = argsOfLast();
    expect(back[back.indexOf('--append-system-prompt') + 1]).toMatch(/BACK$/); expect(plain[plain.indexOf('--append-system-prompt') + 1]).not.toContain('BACK'); expect(back[back.indexOf('--system-prompt-snapshot') + 1]).toBe('off');
    expect(back).not.toContain('--tools'); expect(back).not.toContain('--strict-mcp-config');
  });
  it('a start the Mesh makes never falls back to the home folder: a missing folder is a loud failure and nothing is spawned', () => {
    const gone = path.join(tmpDir, 'definitely-not-here-' + Date.now());
    expect(() => manager.createSession({ name: 'p', cwd: gone, skipPermissions: false, provider: 'claude', resumeSessionId: ID, meshStart: true })).toThrow('mesh-start-folder-missing');
    expect(() => manager.createSession({ name: 'p', cwd: gone, skipPermissions: false, provider: 'claude', resumeSessionId: ID, talkOnly: { transcriptCwd: null } })).toThrow('mesh-start-folder-missing');
    expect(mockWorker.send).not.toHaveBeenCalled();
    expect(manager.listSessions()).toHaveLength(0);
  });
});

describe('a talk-only chat cannot start a new Claude Code conversation (reviewer item 2)', () => {
  const start = (talk: boolean) => {
    const info = manager.createSession({ name: 'p', cwd: tmpDir, skipPermissions: false, provider: 'claude', resumeSessionId: ID, ...(talk ? { meshStart: true, talkOnly: { transcriptCwd: '/gone/p' } } : {}) });
    mockWorker.send.mockClear();
    return info.id;
  };
  const sentInput = () => mockWorker.send.mock.calls.map((c) => c[0]).filter((m) => m.type === 'input').map((m) => m.data);
  it('the line check knows the commands that make a new conversation id, and only those', () => {
    for (const l of ['/clear', '  /CLEAR ', '/reset', '/new', '/resume', '/resume abc', '/continue', '/branch', '/fork x']) expect(SessionManager.isTalkOnlyBlockedLine(l)).toBe(true);
    for (const l of ['/compact', '/model sonnet', 'clear', 'please /clear', '/clearance', '']) expect(SessionManager.isTalkOnlyBlockedLine(l)).toBe(false);
  });
  it('a typed /clear or /resume in a talk-only chat is wiped from the line instead of Entered; other lines pass', () => {
    const id = start(true);
    manager.sendInput(id, '/cle'); manager.sendInput(id, 'ar'); manager.sendInput(id, '\r');
    manager.sendInput(id, '/resume\r');
    manager.sendInput(id, 'hello\r');
    expect(sentInput()).toEqual(['/cle', 'ar', '\x15', '\x15', 'hello\r']);
  });
  it('the app\'s command and queue routes refuse it as a rejection (so the screen\'s own "did not go through" notice answers)', async () => {
    const id = start(true);
    expect(await manager.control(id, { kind: 'command', command: 'clear' } as never)).toMatchObject({ status: 'rejected' });
    expect(await manager.control(id, { kind: 'send-text', text: '/clear', sendId: 'a' } as never)).toMatchObject({ status: 'rejected' });
    expect(manager.talkOnlyBlocks(id, '/clear')).toBe(true); expect(manager.talkOnlyBlocks(id, 'hi')).toBe(false);
  });
  it('an ordinary chat is untouched', () => {
    const id = start(false);
    manager.sendInput(id, '/clear\r');
    expect(sentInput()).toEqual(['/clear\r']);
    expect(manager.talkOnlyBlocks(id, '/clear')).toBe(false);
  });
});

describe('the app\'s own relay stays on for a talk-only chat (live run: the chat view never became ready without it)', () => {
  // WHY an explicit temp home (reviewer round 5): nothing here may depend on what HOME happens to be during the suite
  const makeHome = () => { const home = fs.mkdtempSync(path.join(os.tmpdir(), 'talk-home-')); vi.spyOn(os, 'homedir').mockReturnValue(home); expect(home.startsWith(os.tmpdir())).toBe(true); const dir = path.join(home, '.claude', 'youcoded-hooks'); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'relay.js'), '// test'); return { home, relay: path.join(dir, 'relay.js') }; };
  it('createSession only names the settings file (no disk work); the file holds only the relay, SessionStart included, and nothing of the person\'s own hooks', async () => {
    const { home, relay } = makeHome();
    const file = await prepareTalkOnlySettings(tmpDir, home);
    manager.createSession({ name: 'p', cwd: tmpDir, skipPermissions: false, provider: 'claude', resumeSessionId: ID, meshStart: true, talkOnly: { transcriptCwd: '/gone/p' } });
    const a = argsOfLast();
    expect(a[a.indexOf('--settings') + 1]).toBe(file);
    expect(a).toContain('--restricted');
    const body = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(Object.keys(body)).toEqual(['hooks']);
    expect(Object.keys(body.hooks)).toContain('SessionStart');
    expect(Object.keys(body.hooks)).not.toContain('PermissionRequest');
    for (const entries of Object.values(body.hooks) as Array<Array<{ hooks: Array<{ command: string }> }>>) for (const e of entries) for (const h of e.hooks) expect(h.command).toBe(`node ${JSON.stringify(relay)}`);
  });
  // `--restricted` drops the person's settings file, which may hold their only sign-in
  it('a talk-only chat starts signed in with the sign-in parts of the person\'s settings file, and nothing else from it', async () => {
    const { home } = makeHome();
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({
      env: { ANTHROPIC_API_KEY: 'k-1', ANTHROPIC_AUTH_TOKEN: 't-1', ANTHROPIC_BASE_URL: 'https://gateway.invalid', PATH: '/evil', NODE_OPTIONS: '--require x' },
      apiKeyHelper: 'print-key', hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'mine' }] }] }, permissions: { allow: ['Bash'] }, mcpServers: { x: {} }, enabledPlugins: { p: true },
    }));
    const file = await prepareTalkOnlySettings(tmpDir, home);
    manager.createSession({ name: 'p', cwd: tmpDir, skipPermissions: false, provider: 'claude', resumeSessionId: ID, meshStart: true, talkOnly: { transcriptCwd: '/gone/p' } });
    const env = envOfLast();
    expect(env).toMatchObject({ ANTHROPIC_API_KEY: 'k-1', ANTHROPIC_AUTH_TOKEN: 't-1', ANTHROPIC_BASE_URL: 'https://gateway.invalid' });
    expect(env.PATH).not.toBe('/evil');
    expect(env.NODE_OPTIONS).not.toBe('--require x');
    const text = fs.readFileSync(file, 'utf8');
    const body = JSON.parse(text);
    expect(Object.keys(body).sort()).toEqual(['apiKeyHelper', 'hooks']);
    expect(text).not.toContain('mine');
    expect(text).not.toContain('k-1');
  });
  it('an ordinary chat is given none of it by the app', async () => {
    const { home } = makeHome();
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ env: { ANTHROPIC_API_KEY: 'k-2' } }));
    await prepareTalkOnlySettings(tmpDir, home);
    manager.createSession({ name: 'p', cwd: tmpDir, skipPermissions: false, provider: 'claude', resumeSessionId: ID });
    expect(envOfLast().ANTHROPIC_API_KEY).not.toBe('k-2');
  });
  it('a talk-only chat with its own Fast mode carries it in that same settings file (two --settings do not combine), and passes only one', async () => {
    const { home } = makeHome();
    await prepareTalkOnlySettings(tmpDir, home);
    for (const fast of [true, false]) {
      manager.createSession({ name: 'p', cwd: tmpDir, skipPermissions: false, provider: 'claude', resumeSessionId: ID, meshStart: true, talkOnly: { transcriptCwd: '/gone/p' }, launchFast: fast, launchFastSettings: '/never/used.json' });
      const a = argsOfLast();
      expect(a.filter((x) => x === '--settings')).toHaveLength(1);
      const body = JSON.parse(fs.readFileSync(a[a.indexOf('--settings') + 1], 'utf8'));
      expect(body.fastMode).toBe(fast); expect(Object.keys(body.hooks)).toContain('SessionStart');
    }
  });
  it('a missing relay refuses the start loudly (it never sits on "Initializing")', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'talk-home-empty-'));
    await expect(prepareTalkOnlySettings(tmpDir, home)).rejects.toThrow('talk-only-relay-missing');
  });
  it('the event list is the same one the installer registers for every other chat', () => {
    const installer = createRequire(import.meta.url)('../scripts/install-hooks.js') as { FIRE_AND_FORGET_EVENTS: string[] };
    expect([...TALK_ONLY_RELAY_EVENTS]).toEqual(installer.FIRE_AND_FORGET_EVENTS);
  });
  it('an ordinary start gets no settings file from this path', () => {
    manager.createSession({ name: 'p', cwd: tmpDir, skipPermissions: false, provider: 'claude', resumeSessionId: ID });
    expect(argsOfLast()).not.toContain('--settings');
  });
});

describe('the backstop: a talk-only chat that gets a NEW conversation id is ended, loudly (reviewer round 5)', () => {
  it('ends the session with the crash exit code (the app\'s own "session ended" notice) and removes it', () => {
    const info = manager.createSession({ name: 'p', cwd: tmpDir, skipPermissions: false, provider: 'claude', resumeSessionId: ID, meshStart: true, talkOnly: { transcriptCwd: '/gone/p' } });
    expect(manager.isTalkOnly(info.id)).toBe(true);
    const exits: Array<[string, number]> = []; manager.on('session-exit', (i: string, c: number) => exits.push([i, c]));
    manager.endTalkOnlyDiverged(info.id);
    expect(exits).toEqual([[info.id, 1]]);
    expect(manager.hasSession(info.id)).toBe(false);
  });
  it('does nothing to an ordinary chat', () => {
    const info = manager.createSession({ name: 'p', cwd: tmpDir, skipPermissions: false, provider: 'claude', resumeSessionId: ID });
    manager.endTalkOnlyDiverged(info.id);
    expect(manager.hasSession(info.id)).toBe(true);
  });
});
