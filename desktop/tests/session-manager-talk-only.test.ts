// Talk-only start (Mesh, design 5.4), the Claude Code side: what the program is started WITH. Pins that a chat without its project gets no built-in tool, none of the app's file or browser tools,
// and none of the person's own tool servers; that the note rides the assistant's instructions; and that a start the Mesh makes can never fall back to the home folder.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import os from 'os';
import fs from 'fs';
import path from 'path';
import { SessionManager } from '../src/main/session-manager';

const tmpDir = os.tmpdir();
const mockWorker = { send: vi.fn(), on: vi.fn(), off: vi.fn(), disconnect: vi.fn(), kill: vi.fn(), stderr: { on: vi.fn() } };
vi.mock('child_process', () => ({ fork: vi.fn(() => mockWorker), spawn: vi.fn(() => mockWorker) }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: vi.fn(() => tmpDir) } }));

const argsOfLast = (): string[] => mockWorker.send.mock.calls.at(-1)![0].args;
const ID = '3b1f0c52-6a7d-4e2c-9d11-5f0a8e7c2b64';
let manager: SessionManager;
beforeEach(() => { vi.clearAllMocks(); manager = new SessionManager(); });

describe('a talk-only start of a Claude Code chat', () => {
  it('starts with no built-in tool, only the people-facing link tool, the chat\'s own id and the note in the instructions', () => {
    manager.createSession({ name: 'p', cwd: tmpDir, skipPermissions: false, provider: 'claude', resumeSessionId: ID, meshStart: true, talkOnly: { transcriptCwd: '/gone/project' }, contextNote: 'NOTE-TEXT' });
    const a = argsOfLast();
    // `--tools ""`: an EMPTY list of built-in tools (no file read or write, no commands, no web)
    expect(a[a.indexOf('--tools') + 1]).toBe('');
    expect(a).toContain('--strict-mcp-config');            // the person's own tool servers are ignored
    expect(a[a.indexOf('--resume') + 1]).toBe(ID);          // the SAME conversation id (never a new conversation)
    expect(a[a.indexOf('--append-system-prompt') + 1]).toBe('NOTE-TEXT');
    // exactly one app tool server stays (SendUserLink: shows the person a link); the document-comment, page and browser servers are not attached
    const config = JSON.parse(fs.readFileSync(a[a.indexOf('--mcp-config') + 1], 'utf8'));
    expect(Object.keys(config.mcpServers)).toEqual(['youcoded']);
    expect(a.slice(a.indexOf('--allowedTools') + 1).filter((x) => !x.startsWith('--'))).toEqual(['mcp__youcoded__SendUserLink']);
  });
  it('an ordinary start has none of those flags, and a note alone (files are back) adds only the instructions', () => {
    manager.createSession({ name: 'p', cwd: tmpDir, skipPermissions: false, provider: 'claude', resumeSessionId: ID });
    const plain = argsOfLast();
    for (const f of ['--tools', '--strict-mcp-config', '--append-system-prompt']) expect(plain).not.toContain(f);
    manager.createSession({ name: 'p', cwd: tmpDir, skipPermissions: false, provider: 'claude', resumeSessionId: ID, meshStart: true, contextNote: 'BACK' });
    const back = argsOfLast();
    expect(back[back.indexOf('--append-system-prompt') + 1]).toBe('BACK');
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
