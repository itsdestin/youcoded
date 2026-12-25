import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import os from 'os';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { setMediaRelayAttachment } from '../src/main/media/claude-code-media-mcp';
import { SessionManager, resolveShellCommand, shellDisplayName, prepareRunInTerminal } from '../src/main/session-manager';
import * as sessionManagerModule from '../src/main/session-manager';
import { createTransferredExitGate } from '../src/main/conversations/handoff-exit';
import { createResumeAdmission } from '../src/main/conversations/resume-admission';
import { DOC_COMMENTS_MCP_SERVER_PREFIX, YOUCODED_PROJECT_ROOT_ENV, YOUCODED_MCP_TOKEN_ENV } from '../src/shared/doc-comments-mcp';

const tmpDir = os.tmpdir();

// One fake PTY worker whose message handlers we can fire by hand — the real one
// is a child process, and the whole point of these tests is the ORDER in which
// SessionManager talks to it.
const handlers: Record<string, (...args: any[]) => void> = {};
// Typed loose on purpose: the SessionManager section reads handlers back out of
// on.mock.calls, which a (event, cb) signature would type as possibly undefined.
const captureOn = (...[event, cb]: any[]) => { handlers[event] = cb; };
const mockWorker = {
  send: vi.fn(),
  on: vi.fn(captureOn),
  off: vi.fn(),
  disconnect: vi.fn(),
  kill: vi.fn(),
  stderr: { on: vi.fn() },
};

vi.mock('child_process', () => ({
  fork: vi.fn(() => mockWorker),
  spawn: vi.fn(() => mockWorker),
}));

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: vi.fn(() => tmpDir) },
}));

describe('queue worker transaction calls', () => {
  it('correlates exact acknowledgements without typing a body or treating IPC send as delivery', async () => {
    const manager = new SessionManager();
    try {
      const info = manager.createSession({ cwd: tmpDir, name: 'owned queue', skipPermissions: false });
      const command = { type: 'queue-acquire' as const, attemptId: 'attempt', incarnation: 'live', boundarySeq: 1, expiresAt: Date.now() + 10000 };
      const pending = manager.queueWorkerCommand(info.id, command);
      const sent = mockWorker.send.mock.lastCall![0]; expect(sent).toMatchObject(command); expect(sent.requestId).toBeTypeOf('string');
      const receive = mockWorker.on.mock.calls.slice().reverse().find(([event]) => event === 'message')![1];
      receive({ type: 'queue-worker-result', requestId: 'unrelated', attemptId: command.attemptId, status: 'owned' });
      receive({ type: 'queue-worker-result', requestId: sent.requestId, attemptId: command.attemptId, status: 'owned' });
      expect(await pending).toEqual({ status: 'owned' });
      expect(mockWorker.off).toHaveBeenCalled();
    } finally { manager.destroyAll(); }
  });
});

describe('launch gate (phone backend opens its door before its start-up chores finish)', () => {
  beforeEach(() => { vi.clearAllMocks(); mockWorker.on = vi.fn(captureOn); });

  it('holds the program and its input until the chores settle, then starts it with the pipe name the chores chose', async () => {
    const manager = new SessionManager();
    try {
      let finish!: () => void;
      manager.setPipeName('pipe-before-relay');
      manager.setLaunchGate(new Promise<void>((r) => { finish = r; }));
      const info = manager.createSession({ cwd: tmpDir, name: 'early', skipPermissions: false });
      await Promise.resolve();
      expect(mockWorker.send.mock.calls.some(([m]) => m.type === 'spawn')).toBe(false);
      expect(manager.sendInput(info.id, 'not yet')).toBe(false);
      manager.setPipeName('pipe-after-relay');
      finish();
      await vi.waitFor(() => expect(mockWorker.send.mock.calls.some(([m]) => m.type === 'spawn')).toBe(true));
      expect(mockWorker.send.mock.calls.find(([m]) => m.type === 'spawn')![0].pipeName).toBe('pipe-after-relay');
    } finally { manager.destroyAll(); }
  });

  it('still starts the program when the chores fail, and later sessions start at once', async () => {
    const manager = new SessionManager();
    try {
      const failed = Promise.reject(new Error('chore failed'));
      manager.setLaunchGate(failed);
      manager.createSession({ cwd: tmpDir, name: 'after failure', skipPermissions: false });
      await vi.waitFor(() => expect(mockWorker.send.mock.calls.filter(([m]) => m.type === 'spawn')).toHaveLength(1));
      manager.createSession({ cwd: tmpDir, name: 'later', skipPermissions: false });
      expect(mockWorker.send.mock.calls.filter(([m]) => m.type === 'spawn')).toHaveLength(2);
    } finally { manager.destroyAll(); }
  });
});

describe('the environment a session starts with', () => {
  afterEach(() => { vi.unstubAllEnvs(); });
  it('drops the identity and control token of the session the app was started from, and keeps the rest', () => {
    const inherited = ['CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_EFFORT', 'YOUCODED_CC_CONTROL_URL', 'YOUCODED_CC_CONTROL_TOKEN'];
    for (const name of inherited) vi.stubEnv(name, 'outer');
    vi.stubEnv('SSH_AUTH_SOCK', '/run/agent');
    const manager = new SessionManager();
    try {
      manager.createSession({ cwd: tmpDir, name: 'nested start', skipPermissions: false });
      const { env } = vi.mocked(spawn).mock.lastCall![2] as { env: NodeJS.ProcessEnv };
      expect(inherited.filter((name) => name in env)).toEqual([]);
      expect(env.SSH_AUTH_SOCK).toBe('/run/agent');
    } finally { manager.destroyAll(); }
  });
});

describe('Claude mod version floor', () => {
  it.each(['2.1.299 (Claude Code)', '2.0.999', '1.9.400', 'not installed'])('keeps unknown or too old %s on the legacy path', (version) => {
    expect(sessionManagerModule.supportsClaudeControlVersion?.(version)).toBe(false);
  });
  it.each(['2.1.300 (Claude Code)', '2.1.302 (Claude Code)', '2.2.0 (Claude Code)', '3.0.1'])('accepts %s', (version) => {
    expect(sessionManagerModule.supportsClaudeControlVersion?.(version)).toBe(true);
  });
});

describe('Claude direct-control startup', () => {
  const managers: SessionManager[] = [];
  const bridge = () => ({ prepare: vi.fn(), execute: vi.fn(async () => ({ status: 'accepted' as const, requestId: 'r' })), isReady: vi.fn(() => true), closeSession: vi.fn(), close: vi.fn(async () => {}), on: vi.fn() });
  beforeEach(() => { vi.clearAllMocks(); mockWorker.on = vi.fn(captureOn); });
  afterEach(() => { for (const manager of managers.splice(0)) manager.destroyAll(); });

  it('keeps input unreceived until asynchronous preparation and PTY spawn acknowledgment', async () => {
    let prepared!: (v: { args: string[]; env: Record<string, string> }) => void;
    const control = bridge();
    control.prepare.mockReturnValue(new Promise((resolve) => { prepared = resolve; }));
    const manager = new SessionManager({ claudeControls: control, detectClaudeMods: async () => true }); managers.push(manager);
    const info = manager.createSession({ name: 'direct', cwd: tmpDir, skipPermissions: false });
    await vi.waitFor(() => expect(control.prepare).toHaveBeenCalledWith(info.id));
    expect(mockWorker.send.mock.calls.some(([m]) => m.type === 'spawn')).toBe(false);
    expect(manager.sendInput(info.id, 'do not lose this')).toBe(false);
    expect(await manager.control(info.id, { kind: 'send-text', text: 'hello', sendId: 'send1' })).toMatchObject({ status: 'rejected' });
    prepared({ args: ['--plugin-dir', '/private/test-plugin'], env: { YOUCODED_CC_CONTROL_URL: 'http://127.0.0.1:1234', YOUCODED_CC_CONTROL_TOKEN: 'secret' } });
    await vi.waitFor(() => expect(mockWorker.send.mock.calls.some(([m]) => m.type === 'spawn')).toBe(true));
    const spawn = mockWorker.send.mock.calls.find(([m]) => m.type === 'spawn')![0];
    expect(spawn.args).toContain('/private/test-plugin');
    expect(spawn.controlEnv.YOUCODED_CC_CONTROL_TOKEN).toBe('secret');
    expect(manager.sendInput(info.id, 'still starting')).toBe(false);
    handlers.message({ type: 'spawned', pid: 1234 });
    expect(manager.sendInput(info.id, 'raw')).toBe(true);
    expect(await manager.control(info.id, { kind: 'send-text', text: 'hello', sendId: 'send1' })).toMatchObject({ status: 'accepted' });
  });

  it('never spawns a closed session after preparation completes', async () => {
    let prepared!: (v: { args: string[]; env: Record<string, string> }) => void;
    const control = bridge(); control.prepare.mockReturnValue(new Promise((resolve) => { prepared = resolve; }));
    const manager = new SessionManager({ claudeControls: control, detectClaudeMods: async () => true }); managers.push(manager);
    const info = manager.createSession({ name: 'closed', cwd: tmpDir, skipPermissions: false });
    await vi.waitFor(() => expect(control.prepare).toHaveBeenCalled());
    manager.destroySession(info.id);
    prepared({ args: ['--plugin-dir', '/private/test-plugin'], env: {} });
    await vi.waitFor(() => expect(control.closeSession).toHaveBeenCalledWith(info.id));
    expect(mockWorker.send.mock.calls.some(([m]) => m.type === 'spawn')).toBe(false);
  });

  it('does not launch a deferred writer once handoff stopping began', async () => {
    let prepared!: (v: { args: string[]; env: Record<string, string> }) => void;
    const control = bridge(); control.prepare.mockReturnValue(new Promise((resolve) => { prepared = resolve; }));
    const manager = new SessionManager({ claudeControls: control, detectClaudeMods: async () => true }); managers.push(manager);
    const info = manager.createSession({ name: 'handoff-before-spawn', cwd: tmpDir, skipPermissions: false });
    await vi.waitFor(() => expect(control.prepare).toHaveBeenCalled());
    // WHY: no spawn was sent yet, so no terminal exists and stop is provable at once instead of timing out.
    const stopped = manager.stopSessionForHandoff(info.id);
    expect(await stopped).toEqual({ status: 'stopped' });
    prepared({ args: ['--plugin-dir', '/private/test-plugin'], env: {} });
    await vi.waitFor(() => expect(control.closeSession).toHaveBeenCalledWith(info.id));
    expect(mockWorker.send.mock.calls.some(([m]) => m.type === 'spawn')).toBe(false);
    expect(manager.listSessions()).toHaveLength(0);
  });

  it('still waits for PTY exit proof once spawn was sent but spawned has not arrived', async () => {
    const control = bridge(); control.prepare.mockResolvedValue(null);
    const manager = new SessionManager({ claudeControls: control, detectClaudeMods: async () => true }); managers.push(manager);
    const info = manager.createSession({ name: 'spawn-in-flight', cwd: tmpDir, skipPermissions: false });
    await vi.waitFor(() => expect(mockWorker.send.mock.calls.some(([m]) => m.type === 'spawn')).toBe(true));
    const stopped = manager.stopSessionForHandoff(info.id);
    expect(mockWorker.send).toHaveBeenCalledWith({ type: 'stop-for-handoff' }, expect.any(Function));
    expect(manager.listSessions()).toHaveLength(1);
    handlers.message({ type: 'exit', exitCode: 0 });
    expect(await stopped).toEqual({ status: 'stopped' });
  });

  it('forwards addressed Stop capture before its receipt and drops both after session destruction', async () => {
    const control = bridge(); control.prepare.mockResolvedValue(null);
    const manager = new SessionManager({ claudeControls: control, detectClaudeMods: async () => true }); managers.push(manager);
    const info = manager.createSession({ name: 'stop', cwd: tmpDir, skipPermissions: false });
    const targeted = vi.fn(), settled = vi.fn();
    manager.on('claude-control-stop-targeted', targeted);
    manager.on('claude-control-settled', settled);
    const subscriptions = control.on.mock.calls as unknown as Array<[string, (...args: any[]) => void]>;
    const target = subscriptions.find(([event]) => event === 'stop-targeted')![1];
    const receipt = subscriptions.find(([event]) => event === 'settled')![1];
    target(info.id, 'request-one', 'user-one');
    receipt(info.id, { kind: 'stop' }, { status: 'accepted', requestId: 'request-one' });
    expect(targeted).toHaveBeenCalledExactlyOnceWith(info.id, 'request-one', 'user-one');
    expect(settled).toHaveBeenCalledExactlyOnceWith(info.id, { kind: 'stop' }, { status: 'accepted', requestId: 'request-one' });
    manager.destroySession(info.id);
    target(info.id, 'late');
    receipt(info.id, { kind: 'stop' }, { status: 'accepted', requestId: 'late' });
    expect(targeted).toHaveBeenCalledTimes(1);
    expect(settled).toHaveBeenCalledTimes(1);
  });

  it('asks again after a version check that failed, instead of remembering it for the whole run', async () => {
    const control = bridge(); control.prepare.mockResolvedValue(null);
    const detect = vi.fn<() => Promise<boolean>>().mockRejectedValueOnce(new Error('timed out')).mockResolvedValue(true);
    const manager = new SessionManager({ claudeControls: control, detectClaudeMods: detect }); managers.push(manager);
    manager.createSession({ name: 'busy boot', cwd: tmpDir, skipPermissions: false });
    await vi.waitFor(() => expect(mockWorker.send.mock.calls.some(([m]) => m.type === 'spawn')).toBe(true));
    const next = manager.createSession({ name: 'later', cwd: tmpDir, skipPermissions: false });
    await vi.waitFor(() => expect(control.prepare).toHaveBeenCalledWith(next.id));
  });

  it('leaves an unsupported CLI on the existing path', async () => {
    const control = bridge();
    const manager = new SessionManager({ claudeControls: control, detectClaudeMods: async () => false }); managers.push(manager);
    const info = manager.createSession({ name: 'old', cwd: tmpDir, skipPermissions: false });
    await vi.waitFor(() => expect(mockWorker.send.mock.calls.some(([m]) => m.type === 'spawn')).toBe(true));
    handlers.message({ type: 'spawned', pid: 1234 });
    expect(control.prepare).not.toHaveBeenCalled();
    expect(await manager.control(info.id, { kind: 'stop' })).toEqual({ status: 'unavailable' });
  });
});

describe('SessionManager', () => {
  let manager: SessionManager;

  beforeEach(() => {
    vi.clearAllMocks();
    // WHY captureOn and not a bare vi.fn(): this worker is shared with the shell
    // section below, whose tests fire handlers by hand. A bare vi.fn() would stay
    // installed after this section and leave `handlers` empty there.
    mockWorker.on = vi.fn(captureOn);
    mockWorker.send = vi.fn();
    mockWorker.disconnect = vi.fn();
    manager = new SessionManager();
  });

  afterEach(() => {
    manager.destroyAll();
  });

  it.each(['window close', 'remote destroy'])('fences a transferred lease on direct manager destroy (%s)', async () => {
    const info = manager.createSession({ name: 'transferred', cwd: tmpDir, skipPermissions: false });
    const release = vi.fn(async () => {});
    const admission = createResumeAdmission({ acquire: vi.fn(async () => ({ ok: true })), release, getLive: () => undefined });
    const pinRelease = vi.fn();
    let pinned = true;
    const gate = createTransferredExitGate(admission, (id: string) => id === info.id && pinned, () => {
      pinned = false; pinRelease();
    });
    manager.on('session-stopped', gate.onStopped);
    manager.on('session-exit', (id: string) => {
      if (!gate.onExit(id, 'conversation', Promise.resolve())) admission.markExit('conversation');
    });
    // Both routes call SessionManager directly, bypassing SESSION_DESTROY.
    manager.destroySession(info.id);
    await Promise.resolve();
    expect(release).not.toHaveBeenCalled();
    expect(pinRelease).not.toHaveBeenCalled();
    expect(admission.isUnsafe('conversation')).toBe(true);
    handlers.disconnect();
    handlers.message({ type: 'exit', exitCode: 0 });
    expect(release).not.toHaveBeenCalled();
    expect(pinRelease).not.toHaveBeenCalled();
  });

  it('releases a direct destroy only if its worker reports PTY exit before disconnect', async () => {
    const info = manager.createSession({ name: 'transferred', cwd: tmpDir, skipPermissions: false });
    const release = vi.fn(async () => {});
    const admission = createResumeAdmission({ acquire: vi.fn(async () => ({ ok: true })), release, getLive: () => undefined });
    const pinRelease = vi.fn();
    let pinned = true;
    const gate = createTransferredExitGate(admission, () => pinned, () => { pinned = false; pinRelease(); });
    manager.on('session-stopped', gate.onStopped);
    manager.on('session-exit', (id: string) => {
      if (!gate.onExit(id, 'conversation', Promise.resolve())) admission.markExit('conversation');
    });
    manager.destroySession(info.id);
    expect(release).not.toHaveBeenCalled();
    handlers.message({ type: 'exit', exitCode: 0 });
    await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1));
    expect(pinRelease).toHaveBeenCalledTimes(1);
    handlers.exit(0);
    gate.onStopped(info.id);
    gate.onExit(info.id, 'conversation', Promise.resolve());
    expect(release).toHaveBeenCalledTimes(1);
    expect(pinRelease).toHaveBeenCalledTimes(1);
  });

  it('retains a transferred lease when PTY proof arrives but teardown fails', async () => {
    const info = manager.createSession({ name: 'transferred', cwd: tmpDir, skipPermissions: false });
    const release = vi.fn(async () => {});
    const admission = createResumeAdmission({ acquire: vi.fn(async () => ({ ok: true })), release, getLive: () => undefined });
    let pinned = true;
    const gate = createTransferredExitGate(admission, () => pinned, () => { pinned = false; });
    manager.on('session-stopped', gate.onStopped);
    manager.on('session-exit', (id: string) => {
      if (!gate.onExit(id, 'conversation', Promise.reject(new Error('native teardown failed'))))
        admission.markExit('conversation');
    });
    manager.destroySession(info.id);
    handlers.message({ type: 'exit', exitCode: 0 });
    await vi.waitFor(() => expect(admission.isUnsafe('conversation')).toBe(true));
    expect(release).not.toHaveBeenCalled();
    expect(pinned).toBe(true);
  });

  it.each(['resolves', 'rejects'])('spontaneous PTY exit keeps the pin until teardown %s', async (outcome) => {
    const info = manager.createSession({ name: 'transferred', cwd: tmpDir, skipPermissions: false });
    const release = vi.fn(async () => {});
    const admission = createResumeAdmission({ acquire: vi.fn(async () => ({ ok: true })), release, getLive: () => undefined });
    const pinRelease = vi.fn();
    let pinned = true;
    let finish!: () => void;
    let fail!: (error: Error) => void;
    const teardown = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
    const gate = createTransferredExitGate(admission, () => pinned, () => { pinned = false; pinRelease(); });
    manager.on('session-stopped', gate.onStopped);
    manager.on('session-exit', (id: string) => {
      if (!gate.onExit(id, 'conversation', teardown)) admission.markExit('conversation', teardown);
    });
    handlers.message({ type: 'exit', exitCode: 0 });
    expect(pinRelease).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    expect(admission.isUnsafe('conversation')).toBe(true);
    gate.onStopped(info.id); // duplicate proof cannot settle twice
    gate.onExit(info.id, 'conversation', teardown); // duplicate exit cannot settle twice
    if (outcome === 'rejects') {
      fail(new Error('append chain failed'));
      await Promise.resolve(); await Promise.resolve();
      expect(pinRelease).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
      expect(admission.isUnsafe('conversation')).toBe(true);
    } else {
      finish();
      await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1));
      expect(pinRelease).toHaveBeenCalledTimes(1);
      gate.onStopped(info.id);
      gate.onExit(info.id, 'conversation', teardown);
      expect(release).toHaveBeenCalledTimes(1);
      expect(pinRelease).toHaveBeenCalledTimes(1);
    }
  });

  it('releases transferred lease and pin exactly once on the PTY exit frame', async () => {
    const info = manager.createSession({ name: 'transferred', cwd: tmpDir, skipPermissions: false });
    const release = vi.fn(async () => {});
    const admission = createResumeAdmission({ acquire: vi.fn(async () => ({ ok: true })), release, getLive: () => undefined });
    const pinRelease = vi.fn();
    let pinned = true;
    const gate = createTransferredExitGate(admission, (id: string) => id === info.id && pinned, () => {
      pinned = false; pinRelease();
    });
    manager.on('session-stopped', gate.onStopped);
    manager.on('session-exit', (id: string) => {
      if (!gate.onExit(id, 'conversation', Promise.resolve())) admission.markExit('conversation');
    });
    expect(release).not.toHaveBeenCalled();
    handlers.message({ type: 'exit', exitCode: 0 });
    await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1));
    expect(pinRelease).toHaveBeenCalledTimes(1);
    handlers.exit(0);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('does not report a transferred writer stopped on early destroy exit', () => {
    const info = manager.createSession({ name: 'transferred', cwd: tmpDir, skipPermissions: false });
    const events: string[] = [];
    manager.on('session-exit', () => events.push('exit'));
    manager.on('session-stopped', () => events.push('stopped'));
    manager.destroySession(info.id);
    expect(events).toEqual(['exit']);
    handlers.disconnect();
    handlers.message({ type: 'exit', exitCode: 0 });
    expect(events).toEqual(['exit']);
  });

  it('confirms handoff only from captured PTY exit, sharing concurrent requests and blocking input', async () => {
    const info = manager.createSession({ name: 'handoff', cwd: tmpDir, skipPermissions: false });
    const exits = vi.fn();
    const stopped = vi.fn();
    manager.on('session-stopped', stopped);
    manager.on('session-exit', exits);
    const first = manager.stopSessionForHandoff(info.id);
    const second = manager.stopSessionForHandoff(info.id);
    expect(second).toBe(first);
    expect(mockWorker.send).toHaveBeenCalledWith({ type: 'stop-for-handoff' }, expect.any(Function));
    expect(mockWorker.disconnect).not.toHaveBeenCalled();
    expect(manager.sendInput(info.id, 'late turn\r')).toBe(false);
    expect(manager.listSessions()).toHaveLength(1);
    // A killed PTY reports a signal code; a deliberate handoff stop is still a clean exit.
    handlers.message({ type: 'exit', exitCode: 129 });
    expect(exits).toHaveBeenCalledWith(info.id, 0, 'claude'); // the provider: the chat is already gone by now
    expect(mockWorker.send).toHaveBeenCalledWith({ type: 'handoff-exit-received' });
    expect(await first).toEqual({ status: 'stopped' });
    expect(stopped).toHaveBeenCalledOnce();
    expect(exits).toHaveBeenCalledTimes(1);
    handlers.exit(0);
    expect(exits).toHaveBeenCalledTimes(1);
    expect(await manager.stopSessionForHandoff(info.id)).toEqual({ status: 'unknown' });
  });

  it('does not infer handoff proof from a natural exit before the stop request or a native record', async () => {
    const info = manager.createSession({ name: 'natural', cwd: tmpDir, skipPermissions: false });
    handlers.message({ type: 'exit', exitCode: 0 });
    expect(await manager.stopSessionForHandoff(info.id)).toEqual({ status: 'unknown' });
    const native = manager.createSession({ name: 'native', cwd: tmpDir, skipPermissions: false,
      provider: 'native', binding: { providerId: 'openrouter', modelId: 'test' } });
    expect(await manager.stopSessionForHandoff(native.id)).toEqual({ status: 'unknown' });
  });

  it.each(['exit', 'disconnect', 'error', 'send-error', 'kill-error', 'destroy', 'timeout'])(
    'does not certify handoff from %s without PTY exit', async (failure) => {
      vi.useFakeTimers();
      try {
        const info = manager.createSession({ name: 'handoff', cwd: tmpDir, skipPermissions: false });
        if (failure === 'kill-error') mockWorker.send.mockImplementationOnce(() => { throw new Error('send failed'); });
        const stop = manager.stopSessionForHandoff(info.id);
        if (failure === 'exit') handlers.exit(0);
        if (failure === 'disconnect') handlers.disconnect();
        if (failure === 'error') handlers.error(new Error('crash'));
        if (failure === 'send-error') mockWorker.send.mock.lastCall?.[1](new Error('send failed'));
        if (failure === 'destroy') manager.destroySession(info.id);
        if (failure === 'timeout') await vi.runAllTimersAsync();
        expect(await stop).toEqual({ status: 'unknown' });
        if (failure === 'timeout' || failure === 'send-error' || failure === 'kill-error') {
          expect(manager.sendInput(info.id, 'late turn\r')).toBe(false);
          // asked again: the program is told to die outright, and there is still no proof until it says so
          const again = manager.stopSessionForHandoff(info.id);
          expect(mockWorker.send).toHaveBeenLastCalledWith({ type: 'stop-for-handoff', force: true }, expect.any(Function));
          await vi.runAllTimersAsync();
          expect(await again).toEqual({ status: 'unknown' });
        }
        handlers.message({ type: 'exit', exitCode: 0 });
        // A queued exit frame delivered after worker death cannot resurrect proof.
        if (failure === 'exit') expect(mockWorker.send).not.toHaveBeenCalledWith({ type: 'handoff-exit-received' });
        expect(await stop).toEqual({ status: 'unknown' });
      } finally { vi.useRealTimers(); }
    },
  );

  it('creates a session and returns session info', () => {
    const info = manager.createSession({
      name: 'test-session',
      cwd: tmpDir,
      skipPermissions: false,
    });

    expect(info.id).toBeDefined();
    expect(info.name).toBe('test-session');
    expect(info.cwd).toBe(tmpDir);
    expect(info.status).toBe('active');
  });

  it('includes model in session info when provided', () => {
    const info = manager.createSession({
      name: 'model-test',
      cwd: tmpDir,
      skipPermissions: false,
      model: 'claude-sonnet-4-6',
    });
    expect(info.model).toBe('claude-sonnet-4-6');
  });

  it('has undefined model in session info when not provided', () => {
    const info = manager.createSession({
      name: 'no-model-test',
      cwd: tmpDir,
      skipPermissions: false,
    });
    expect(info.model).toBeUndefined();
  });

  it('lists all active sessions', () => {
    manager.createSession({ name: 's1', cwd: tmpDir, skipPermissions: false });
    manager.createSession({ name: 's2', cwd: tmpDir, skipPermissions: false });

    const sessions = manager.listSessions();
    expect(sessions).toHaveLength(2);
  });

  it('destroys a session by id', () => {
    const info = manager.createSession({ name: 'test', cwd: tmpDir, skipPermissions: false });
    manager.destroySession(info.id);

    const sessions = manager.listSessions();
    expect(sessions).toHaveLength(0);
  });

  it('gives each Claude Code session its own messaging socket only when a folder is configured (the phone)', () => {
    manager.createSession({ name: 'plain', cwd: tmpDir, skipPermissions: false });
    expect(mockWorker.send.mock.calls[0][0].args).not.toContain('--messaging-socket-path');
    const phone = new SessionManager({ claudeMessagingSocketDir: '/data/app/tmp' });
    const info = phone.createSession({ name: 'phone', cwd: tmpDir, skipPermissions: false });
    const args: string[] = mockWorker.send.mock.calls.at(-1)![0].args;
    const at = args.indexOf('--messaging-socket-path');
    expect(at).toBeGreaterThan(-1);
    expect(args[at + 1]).toBe(path.join('/data/app/tmp', `ccmsg-${info.id.slice(0, 8)}.sock`));
    phone.destroySession(info.id);
  });

  it('sends spawn with --dangerously-skip-permissions when requested', () => {
    manager.createSession({ name: 'skip', cwd: tmpDir, skipPermissions: true });

    const spawnMsg = mockWorker.send.mock.calls[0][0];
    expect(spawnMsg.type).toBe('spawn');
    expect(spawnMsg.args).toContain('--dangerously-skip-permissions');
  });

  // Claude Code has no link deliverable, so the app attaches one per session (claude-code-mcp.ts). Losing
  // these two flags silently removes the link tile.
  // The files attached to this chat on another device (mesh side-files): read without a permission card, and nothing more.
  it('a start given folders to read passes Claude Code a read rule for exactly those, in the absolute form', () => {
    manager.createSession({ name: 'att', cwd: tmpDir, skipPermissions: false, readDirs: ['/home/u/.config/youcoded/mesh/side/files/ab/att', 'C:\\Users\\u\\att'] });
    const args: string[] = mockWorker.send.mock.calls[0][0].args;
    const allowed = args.slice(args.indexOf('--allowedTools') + 1);
    expect(allowed).toContain('Read(//home/u/.config/youcoded/mesh/side/files/ab/att/**)');
    expect(allowed).toContain('Read(//c/Users/u/att/**)');
    expect(args).not.toContain('--add-dir');
  });

  it('a folder whose path means something in a rule gets none: Claude Code then asks', () => {
    manager.createSession({ name: 'att', cwd: tmpDir, skipPermissions: false, readDirs: ['/home/u/(x)/att', '/home/u/[x]/att', '/home/u/a*/att', "/home/u/it's/att"] });
    const args: string[] = mockWorker.send.mock.calls[0][0].args;
    expect(args.filter((a) => a.startsWith('Read('))).toEqual([]);
  });

  it('attaches the SendUserLink MCP server to every Claude Code session', () => {
    manager.createSession({ name: 'mcp', cwd: tmpDir, skipPermissions: false });
    const args: string[] = mockWorker.send.mock.calls[0][0].args;

    const configIdx = args.indexOf('--mcp-config');
    expect(configIdx).toBeGreaterThanOrEqual(0);
    const configPath = args[configIdx + 1];
    // A FILE path (node-pty re-joins these into one command line on Windows,
    // where inline JSON would not survive), inside the app's OWN data dir —
    // never ~/.claude.json, which no code path can un-write.
    expect(configPath.startsWith(path.join(tmpDir, 'claude-code-mcp'))).toBe(true);
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(Object.keys(config.mcpServers)).toEqual(['youcoded']);
    expect(fs.existsSync(config.mcpServers.youcoded.args[0])).toBe(true);

    // Pre-approved, so handing the user a link never raises a permission prompt.
    expect(args).toContain('--allowedTools');
    expect(args[args.indexOf('--allowedTools') + 1]).toBe('mcp__youcoded__SendUserLink');
    expect(args).toContain('mcp__youcoded__NotifyUser');
    const told = args[args.indexOf('--append-system-prompt') + 1];
    expect(told).toContain('NotifyUser');
    expect(told).not.toMatch(/["'{}]/); // Windows re-joins the command line
  });

  // The doc-comments MCP server rides the SAME two flags, one occurrence each (both are variadic;
  // youcoded/docs/cc-dependencies.md). The `mcpServers` key is a fresh random id per deployment, so it is
  // read back from the config file.
  it('attaches the doc-comments MCP server to every Claude Code session, combined into the SAME flags as SendUserLink', () => {
    manager.createSession({ name: 'doc-comments', cwd: tmpDir, skipPermissions: false });
    const args: string[] = mockWorker.send.mock.calls[0][0].args;

    const configIdx = args.indexOf('--mcp-config');
    const docCommentsConfigPath = args[configIdx + 2]; // [0]=link config, [1]=doc-comments config
    expect(docCommentsConfigPath.startsWith(path.join(tmpDir, 'claude-code-doc-comments-mcp'))).toBe(true);
    const config = JSON.parse(fs.readFileSync(docCommentsConfigPath, 'utf8'));
    const serverIds = Object.keys(config.mcpServers);
    expect(serverIds).toHaveLength(1);
    const serverId = serverIds[0];
    expect(serverId.startsWith(`${DOC_COMMENTS_MCP_SERVER_PREFIX}-`)).toBe(true);
    expect(config.mcpServers[serverId].env[YOUCODED_PROJECT_ROOT_ENV]).toBe(tmpDir);
    // A real, unpredictable secret — never empty, never the literal env-var
    // name (a copy-paste bug that would defeat finding #1's whole point).
    expect(typeof config.mcpServers[serverId].env[YOUCODED_MCP_TOKEN_ENV]).toBe('string');
    expect(config.mcpServers[serverId].env[YOUCODED_MCP_TOKEN_ENV].length).toBeGreaterThan(16);
    expect(fs.existsSync(config.mcpServers[serverId].args[0])).toBe(true);

    // Only ONE occurrence of each flag exists in the whole args array — never
    // a second `--mcp-config`/`--allowedTools` pair for the second server.
    expect(args.filter((a) => a === '--mcp-config')).toHaveLength(1);
    expect(args.filter((a) => a === '--allowedTools')).toHaveLength(1);

    const allowedIdx = args.indexOf('--allowedTools');
    const allowedTools = args.slice(allowedIdx + 1);
    expect(allowedTools).toContain('mcp__youcoded__SendUserLink');
    // No comment tool is pre-approved: main answers each ask (cc-outside-comments.ts,
    // permission-auto-approve.ts), which lets a file outside the project ask first.
    for (const bare of ['ReadFileComments', 'ReplyToComment', 'ResolveComment', 'ReopenComment', 'AddComment', 'MoveComment']) {
      expect(allowedTools).not.toContain(`mcp__${serverId}__${bare}`);
    }
  });

  // Antigravity chats get the same tools through the same method, only worded differently (agy/app-tools.ts).
  it('attachAppTools sets up the same tools without a Claude Code command line, for a chat in the folder it is given', () => {
    const attached = vi.fn();
    manager.on('doc-comments-mcp-attached', attached);
    const tools = manager.attachAppTools('agy-1', tmpDir, 'node');
    expect(mockWorker.send).not.toHaveBeenCalled();
    expect(tools.allowedToolNames[0]).toBe('mcp__youcoded__SendUserLink');
    expect(attached.mock.calls[0].slice(0, 2)).toEqual(['agy-1', tmpDir]);
    expect(tools.docCommentsServerId).toBe(attached.mock.calls[0][3]);

    // What Antigravity is given directly is what Claude Code reads from the files.
    const inFiles = Object.assign({}, ...tools.mcpConfigPaths.map((f) => JSON.parse(fs.readFileSync(f, 'utf8')).mcpServers));
    expect(tools.servers).toEqual(inFiles);
    manager.createSession({ name: 'cc', cwd: tmpDir, skipPermissions: false });
    const args: string[] = mockWorker.send.mock.calls[0][0].args;
    const configs = args.slice(args.indexOf('--mcp-config') + 1, args.indexOf('--allowedTools'));
    expect(configs).toHaveLength(tools.mcpConfigPaths.length);
    expect(args.slice(args.indexOf('--allowedTools') + 1, args.indexOf('--allowedTools') + 1 + tools.allowedToolNames.length)).toEqual(tools.allowedToolNames);
  });

  // Card 267: media making is offered to Claude Code chats only. The shared set-up must not carry it, or Antigravity would be handed
  // a tool whose every call is refused.
  it('media making goes to a Claude Code chat and is not in the set-up Antigravity chats share', () => {
    setMediaRelayAttachment({ configPath: '/x/media.json', serverId: 'youcoded-media-1', allowedTools: ['mcp__youcoded-media-1__make_picture'], servers: { 'youcoded-media-1': { command: 'node', args: [] } } });
    try {
      const shared = manager.attachAppTools('agy-1', tmpDir, 'node');
      expect(JSON.stringify(shared)).not.toContain('youcoded-media');
      manager.createSession({ name: 'cc', cwd: tmpDir, skipPermissions: false });
      const args: string[] = mockWorker.send.mock.calls[0][0].args;
      expect(args).toContain('/x/media.json');
      expect(args).toContain('mcp__youcoded-media-1__make_picture');
    } finally { setMediaRelayAttachment(null); }
  });

  it('two sessions on the same host get DIFFERENT doc-comments server ids and tokens (finding #2)', () => {
    manager.createSession({ name: 'a', cwd: tmpDir, skipPermissions: false });
    manager.createSession({ name: 'b', cwd: tmpDir, skipPermissions: false });
    const readConfig = (call: number) => {
      const args: string[] = mockWorker.send.mock.calls[call][0].args;
      const configPath = args[args.indexOf('--mcp-config') + 2];
      return JSON.parse(fs.readFileSync(configPath, 'utf8'));
    };
    const configA = readConfig(0);
    const configB = readConfig(1);
    const serverIdA = Object.keys(configA.mcpServers)[0];
    const serverIdB = Object.keys(configB.mcpServers)[0];
    expect(serverIdA).not.toBe(serverIdB);
    expect(configA.mcpServers[serverIdA].env[YOUCODED_MCP_TOKEN_ENV])
      .not.toBe(configB.mcpServers[serverIdB].env[YOUCODED_MCP_TOKEN_ENV]);
  });

  // The token and server id must reach the queue and permission check WITHOUT riding the renderer-facing
  // `session-created` broadcast, where a renderer script could forge requests; hence a private event.
  it('emits a PRIVATE doc-comments-mcp-attached event carrying the token/server id, never inside session-created', () => {
    const attached = vi.fn();
    const created = vi.fn();
    manager.on('doc-comments-mcp-attached', attached);
    manager.on('session-created', created);
    manager.createSession({ name: 'private-event', cwd: tmpDir, skipPermissions: false });

    expect(attached).toHaveBeenCalledTimes(1);
    const [sessionId, cwd, token, serverId, deployDir] = attached.mock.calls[0];
    expect(cwd).toBe(tmpDir);
    expect(typeof token).toBe('string');
    expect(token.length).toBeGreaterThan(16);
    expect(serverId.startsWith(`${DOC_COMMENTS_MCP_SERVER_PREFIX}-`)).toBe(true);
    // The deploy directory (deleted on session exit) rides the same private event.
    expect(typeof deployDir).toBe('string');
    expect(deployDir.length).toBeGreaterThan(0);

    expect(created).toHaveBeenCalledTimes(1);
    const createdInfo = created.mock.calls[0][0];
    expect(createdInfo.id).toBe(sessionId);
    // The token/serverId must never appear anywhere on the object that gets
    // broadcast to the renderer.
    expect(JSON.stringify(createdInfo)).not.toContain(token);
    expect(JSON.stringify(createdInfo)).not.toContain(serverId);
  });

  it('emits pty-output when worker sends data', () => {
    manager.createSession({ name: 'test', cwd: tmpDir, skipPermissions: false });

    const messageHandler = mockWorker.on.mock.calls.find(
      (c: any) => c[0] === 'message'
    )?.[1];

    const received: string[] = [];
    manager.on('pty-output', (_id: string, data: string) => received.push(data));

    messageHandler({ type: 'data', data: 'hello world' });
    expect(received).toEqual(['hello world']);
  });

  it('publishes the spawn geometry before session-created observers build their terminal', () => {
    let initialSize: { cols: number; rows: number } | null = null;
    manager.on('session-created', info => { initialSize = manager.getPtySize(info.id); });
    manager.createSession({ name: 'wide', cwd: tmpDir, skipPermissions: false, cols: 100, rows: 35 });
    expect(initialSize).toEqual({ cols: 100, rows: 35 });
    expect(mockWorker.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'spawn', cols: 100, rows: 35 }));
  });

  // The PTY worker is the ONE authority on the terminal's size (it reports every change in stream order): a resize REQUEST changes
  // nothing the manager reports until the worker's 'size' message arrives, and that message reaches getPtySize() and 'pty-size'.
  it("takes the terminal's size from the worker's 'size' report, not from the resize request", () => {
    const info = manager.createSession({ name: 'test', cwd: tmpDir, skipPermissions: false, cols: 80, rows: 24 });
    const messageHandler = mockWorker.on.mock.calls.find((c: any) => c[0] === 'message')?.[1];
    const seen: string[] = [];
    manager.on('pty-size', (id: string, c: number, r: number) => seen.push(`${id === info.id ? 'S' : id} ${c}x${r}`));
    expect(manager.getPtySize(info.id)).toEqual({ cols: 80, rows: 24 });
    expect(manager.resizeSession(info.id, 100, 30)).toBe(true);
    expect(mockWorker.send).toHaveBeenCalledWith({ type: 'resize', cols: 100, rows: 30 });
    expect(manager.getPtySize(info.id)).toEqual({ cols: 80, rows: 24 });   // the request alone changes nothing
    expect(seen).toEqual([]);
    messageHandler({ type: 'size', cols: 79, rows: 24 });                   // a repaint nudge's narrow half, reported first
    messageHandler({ type: 'size', cols: 100, rows: 30 });                  // then the real size: the last report stands
    expect(seen).toEqual(['S 79x24', 'S 100x30']);
    expect(manager.getPtySize(info.id)).toEqual({ cols: 100, rows: 30 });
  });

  describe('a watching phone’s width', () => {
    /** A 120x30 session; `screen` prints what the program would, `sizes` is every resize since. */
    function lending(first = '\x1b[?1049h') {
      const info = manager.createSession({ name: 'test', cwd: tmpDir, skipPermissions: false, cols: 120, rows: 30 });
      const onMessage = mockWorker.on.mock.calls.filter((c: any) => c[0] === 'message').at(-1)![1];
      const screen = (data: string) => onMessage({ type: 'data', data });
      screen(first);
      mockWorker.send.mockClear();
      const sizes = () => mockWorker.send.mock.calls.map((c: any) => c[0]).filter((m: any) => m.type === 'resize').map((m: any) => `${m.cols}x${m.rows}`);
      return { id: info.id, screen, sizes, lend: (cols: number | null) => manager.lendWidth(info.id, cols) };
    }
    it('a visitor’s size is lent: ending the visit restores the window’s own', () => {
      const t = lending();
      manager.resizeSession(t.id, 138, 39);
      manager.resizeSession(t.id, 50, 47, true);
      manager.endVisit(t.id); manager.endVisit(t.id);
      expect(t.sizes()).toEqual(['138x39', '50x47', '138x39']);
      // no window ever sized it: back to what it was before the first visit
      const u = lending();
      manager.resizeSession(u.id, 50, 47, true); manager.resizeSession(u.id, 60, 40, true); manager.endVisit(u.id);
      expect(u.sizes()).toEqual(['50x47', '60x40', '120x30']);
    });
    it('outside full screen, sleeping and returning resizes nothing until somebody here looks, then once', () => {
      const t = lending('$ ');
      manager.resizeSession(t.id, 138, 39);
      manager.resizeSession(t.id, 50, 47, true);
      mockWorker.send.mockClear();
      for (let i = 0; i < 10; i++) { manager.endVisit(t.id); manager.resizeSession(t.id, 50, 47, true); }
      expect(t.sizes()).toEqual([]);
      manager.terminalLooked(1, t.id, true); manager.terminalLooked(1, t.id, false); // the visitor is still there
      manager.endVisit(t.id);
      expect(t.sizes()).toEqual([]);
      manager.terminalLooked(1, t.id, true); manager.terminalLooked(1, t.id, false); manager.terminalLooked(1, t.id, true);
      expect(t.sizes()).toEqual(['138x39']);
      // already being looked at when the visitor leaves: at once
      manager.resizeSession(t.id, 50, 47, true); manager.endVisit(t.id);
      expect(t.sizes()).toEqual(['138x39', '50x47', '138x39']);
    });
    it('a plain shell tab gets its size back without anybody looking', () => {
      const t = lending('$ ');
      manager.getSession(t.id)!.provider = 'shell'; // a real shell needs its private start token
      manager.resizeSession(t.id, 50, 47, true); manager.endVisit(t.id);
      expect(t.sizes()).toEqual(['50x47', '120x30']);
    });
    it('a watching phone’s width sits on top of a visit, and each gives back only its own', () => {
      const t = lending();
      manager.resizeSession(t.id, 100, 47, true);
      t.lend(50); t.lend(null);
      expect(t.sizes()).toEqual(['100x47', '50x47', '100x47']);
      mockWorker.send.mockClear();
      t.lend(50); manager.endVisit(t.id); t.lend(null);
      expect(t.sizes()).toEqual(['50x47', '50x30', '120x30']);
    });
    it('lends it in full screen and gives back what the window or visitor wants now', () => {
      const t = lending();
      t.lend(null); t.lend(39); t.lend(500);              // nothing lent; too narrow; wider than the window
      expect(t.sizes()).toEqual([]);
      t.lend(50); t.lend(null);
      expect(t.sizes()).toEqual(['50x30', '120x30']);
      // a size set while lent wins: giving back changes nothing, and going full screen again does not re-fit
      mockWorker.send.mockClear();
      t.lend(50); manager.resizeSession(t.id, 100, 40); t.screen('\x1b[?1049l\x1b[?1049h'); t.lend(null);
      expect(t.sizes()).toEqual(['50x30', '100x40']);
      mockWorker.send.mockClear();
      t.lend(60); t.lend(null);
      expect(t.sizes()).toEqual(['60x40', '100x40']);
    });
    it('in the older mode nothing is resized; a program that goes full screen while looked at is fitted then', () => {
      const t = lending('$ ');
      t.lend(50); t.lend(60); t.lend(null);
      expect(t.sizes()).toEqual([]);
      t.lend(50); t.screen('text\x1b[?10'); t.screen('49h');   // the code split between two chunks
      expect(t.sizes()).toEqual(['50x30']);
    });
    it('leaving full screen resizes nothing; the width is still given back once the looking stops', () => {
      const t = lending();
      t.lend(50); t.screen('\x1b[?1049l'); t.lend(90);      // an editor, or a switch to the older mode; the phone turns
      expect(t.sizes()).toEqual(['50x30']);
      t.screen('\x1b[?1049h');
      expect(t.sizes()).toEqual(['50x30', '90x30']);
      t.screen('\x1b[?1049l'); t.lend(null);
      expect(t.sizes()).toEqual(['50x30', '90x30', '120x30']);
    });
  });

  // Terminal flow control: the renderer's "parsed N characters" and "a terminal re-attached" reach the
  // PTY worker as 'ack' messages — that is the only thing that ever lifts its brake.
  it('relays terminal acknowledgements to the PTY worker', () => {
    const info = manager.createSession({ name: 'test', cwd: tmpDir, skipPermissions: false });
    mockWorker.send.mockClear();
    expect(manager.ackOutput(info.id, 1234)).toBe(true);
    expect(mockWorker.send).toHaveBeenCalledWith({ type: 'ack', n: 1234 });
    // The repaint nudge: the REAL manager must deliver 'bounce' to the worker (a missing method once made it a silent no-op).
    expect(manager.bounceSize(info.id)).toBe(true);
    expect(mockWorker.send).toHaveBeenCalledWith({ type: 'bounce' });
    // an unknown session is a quiet no-op, never a throw
    expect(manager.ackOutput('nope', 5)).toBe(false);
    expect(manager.bounceSize('nope')).toBe(false);
  });

  it('emits session-exit when worker reports exit', () => {
    manager.createSession({ name: 'test', cwd: tmpDir, skipPermissions: false });

    const messageHandler = mockWorker.on.mock.calls.find(
      (c: any) => c[0] === 'message'
    )?.[1];

    const exits: string[] = [];
    manager.on('session-exit', (id: string) => exits.push(id));

    messageHandler({ type: 'exit', exitCode: 0 });
    expect(exits).toHaveLength(1);
    expect(manager.listSessions()).toHaveLength(0);
  });

  // Review of the unexpected-exit fix: Node can deliver the process 'exit' event BEFORE the parent has read the worker's
  // {type:'exit'} message (~2% of clean exits). The decision must wait for the channel, and the real message must win.
  describe('a worker process exit', () => {
    const lastHandler = (ev: string) => mockWorker.on.mock.calls.slice().reverse().find((c: any) => c[0] === ev)?.[1];
    beforeEach(() => { vi.useFakeTimers(); (mockWorker as any).connected = true; });
    afterEach(() => { vi.useRealTimers(); delete (mockWorker as any).connected; });

    it('reports a clean exit as code 0 when the process exit event arrives BEFORE the exit message', () => {
      manager.createSession({ name: 'test', cwd: tmpDir, skipPermissions: false });
      const codes: number[] = [];
      manager.on('session-exit', (_id: string, code: number) => codes.push(code));
      lastHandler('exit')();                                   // process 'exit' first ...
      expect(codes).toEqual([]);                               // ... nothing decided yet
      lastHandler('message')({ type: 'exit', exitCode: 0 });   // ... the real message then arrives
      lastHandler('disconnect')();
      vi.advanceTimersByTime(1000);
      expect(codes).toEqual([0]);                              // exactly one answer, and it is the clean one
    });

    it('keeps a deliberate handoff stop clean (0) when the exit event comes first and the frame carries a signal code', () => {
      const info = manager.createSession({ name: 'handoff', cwd: tmpDir, skipPermissions: false });
      const codes: number[] = [];
      manager.on('session-exit', (_id: string, code: number) => codes.push(code));
      void manager.stopSessionForHandoff(info.id);
      lastHandler('exit')();                                       // process exit event first (handoff entry cleared here)
      lastHandler('message')({ type: 'exit', exitCode: 143 });     // then the frame, carrying SIGTERM's code
      lastHandler('disconnect')();
      vi.advanceTimersByTime(1000);
      expect(codes).toEqual([0]);
    });

    it('reports a worker that died without any exit message as an unexpected exit (1), once the channel has closed', () => {
      manager.createSession({ name: 'test', cwd: tmpDir, skipPermissions: false });
      const codes: number[] = [];
      manager.on('session-exit', (_id: string, code: number) => codes.push(code));
      lastHandler('exit')();
      lastHandler('disconnect')();
      expect(codes).toEqual([1]);
    });

    it('also decides after the settle time when the channel never reports closing', () => {
      manager.createSession({ name: 'test', cwd: tmpDir, skipPermissions: false });
      const codes: number[] = [];
      manager.on('session-exit', (_id: string, code: number) => codes.push(code));
      lastHandler('exit')();
      vi.advanceTimersByTime(1000);
      expect(codes).toEqual([1]);
    });
  });

  it.each(['exit message', 'worker error'])('has already dropped the session when session-exit is heard (%s)', (route) => {
    const info = manager.createSession({ name: 'gone', cwd: tmpDir, skipPermissions: false });
    const seen: unknown[] = [];
    manager.on('session-exit', (id: string) => seen.push(manager.getSession(id)));
    const last = (ev: string) => mockWorker.on.mock.calls.slice().reverse().find((c: any) => c[0] === ev)![1];
    if (route === 'exit message') last('message')({ type: 'exit', exitCode: 0 });
    else last('error')(new Error('spawn failed'));
    expect(seen).toEqual([undefined]);
    expect(manager.getSession(info.id)).toBeUndefined();
  });

  it('does not emit session-exit after explicit destroy', () => {
    manager.createSession({ name: 'test', cwd: tmpDir, skipPermissions: false });

    const exitHandler = mockWorker.on.mock.calls.find(
      (c: any) => c[0] === 'exit'
    )?.[1];

    manager.destroySession(manager.listSessions()[0].id);

    const exits: string[] = [];
    manager.on('session-exit', (id: string) => exits.push(id));

    exitHandler();
    expect(exits).toHaveLength(0);
  });

  // --- initialInput propagation (Task 10: dev:open-session-in) ---

  it('carries initialInput through to SessionInfo when provided', () => {
    const info = manager.createSession({
      name: 'prefill-test',
      cwd: tmpDir,
      skipPermissions: false,
      initialInput: 'hello from dev panel',
    });
    expect(info.initialInput).toBe('hello from dev panel');
  });

  it('leaves initialInput undefined when not provided', () => {
    const info = manager.createSession({
      name: 'no-prefill-test',
      cwd: tmpDir,
      skipPermissions: false,
    });
    // initialInput should be absent, not an empty string — keeps the object clean.
    expect(info.initialInput).toBeUndefined();
  });

  it('emits session-created event with initialInput in the info object', () => {
    const emitted: any[] = [];
    manager.on('session-created', (info) => emitted.push(info));
    manager.createSession({
      name: 'emit-prefill-test',
      cwd: tmpDir,
      skipPermissions: false,
      initialInput: 'prefill text',
    });
    expect(emitted).toHaveLength(1);
    expect(emitted[0].initialInput).toBe('prefill text');
  });

  // --- broadcastReloadPlugins gating ---
  // `/reload-plugins\r` typed into a live select menu presses Enter on the highlighted option, so it is
  // deferred per session while a permission request is pending.

  describe('broadcastReloadPlugins gating', () => {
    const reloadSends = () =>
      mockWorker.send.mock.calls.filter(
        (c: any) => c[0].type === 'input' && c[0].data === '/reload-plugins\r',
      );

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('sends /reload-plugins to active sessions after the delay', () => {
      manager.createSession({ name: 's1', cwd: tmpDir, skipPermissions: false });
      manager.broadcastReloadPlugins(100);
      expect(reloadSends()).toHaveLength(0);
      vi.advanceTimersByTime(100);
      expect(reloadSends()).toHaveLength(1);
    });

    it('defers the send while the gate reports the session blocked', () => {
      manager.createSession({ name: 's1', cwd: tmpDir, skipPermissions: false });
      let blocked = true;
      manager.setReloadPluginsGate(() => blocked);

      manager.broadcastReloadPlugins(100);
      vi.advanceTimersByTime(100);
      expect(reloadSends()).toHaveLength(0);

      // Still blocked across one retry tick…
      vi.advanceTimersByTime(5000);
      expect(reloadSends()).toHaveLength(0);

      // …then the permission resolves and the next retry delivers the reload.
      blocked = false;
      vi.advanceTimersByTime(5000);
      expect(reloadSends()).toHaveLength(1);
    });

    it('also defers while the renderer reports a pop-up holding the keyboard', () => {
      // The hook gate only knows reported asks; an unreported Claude Code
      // pop-up is read off the screen by the renderer (cc-input-focus.ts).
      const info = manager.createSession({ name: 's1', cwd: tmpDir, skipPermissions: false });
      manager.setReloadPluginsGate(() => false);
      manager.setInputBlocked(info.id, true);

      manager.broadcastReloadPlugins(100);
      vi.advanceTimersByTime(100);
      expect(reloadSends()).toHaveLength(0);

      manager.setInputBlocked(info.id, false);
      vi.advanceTimersByTime(5000);
      expect(reloadSends()).toHaveLength(1);
    });

    it('gives up after the retry cap instead of retrying forever', () => {
      manager.createSession({ name: 's1', cwd: tmpDir, skipPermissions: false });
      manager.setReloadPluginsGate(() => true);

      manager.broadcastReloadPlugins(0);
      // Far beyond the cap window — nothing should ever be sent.
      vi.advanceTimersByTime(10 * 60 * 1000);
      expect(reloadSends()).toHaveLength(0);
    });

    it('drops the retry when the session is destroyed in the meantime', () => {
      const info = manager.createSession({ name: 's1', cwd: tmpDir, skipPermissions: false });
      let blocked = true;
      manager.setReloadPluginsGate(() => blocked);

      manager.broadcastReloadPlugins(0);
      vi.advanceTimersByTime(0);
      manager.destroySession(info.id);
      blocked = false;
      vi.advanceTimersByTime(5000);
      expect(reloadSends()).toHaveLength(0);
    });
  });
});

// The plain-shell session provider: the user's own terminal, no AI, so "Run in terminal" can put a set-up
// command in front of them. Each pin is a silent failure: a command that never arrives or runs itself, a
// shell that looks like Claude Code, or "/reload-plugins" typed at their prompt.

/** The 'spawn' message SessionManager sent to the worker. */
function spawnMessage() {
  return mockWorker.send.mock.calls.map((c) => c[0]).find((m: any) => m?.type === 'spawn');
}
/** Every write to the PTY, in order — ordinary input AND the chunked channel the
 *  initial run-in-terminal command uses. */
function inputMessages() {
  return mockWorker.send.mock.calls.map((c) => c[0])
    .filter((m: any) => m?.type === 'input' || m?.type === 'input-chunked');
}

/** The token createSession demands for a shell session. Minting it through the
 *  real validator is the point: these tests take the same path the app does. */
function shellGate() {
  return { shellToken: prepareRunInTerminal('echo placeholder').shellToken };
}

describe('shell sessions', () => {
  let manager: SessionManager;

  beforeEach(() => {
    vi.clearAllMocks();
    for (const k of Object.keys(handlers)) delete handlers[k];
    manager = new SessionManager();
    manager.setPipeName('\\\\.\\pipe\\youcoded-test');
  });

  afterEach(() => { manager.destroyAll(); });

  describe('what gets spawned', () => {
    it('spawns the user\'s own shell with no arguments', () => {
      manager.createSession({ name: 'fish', cwd: tmpDir, skipPermissions: false, provider: 'shell', ...shellGate() });
      const msg = spawnMessage();
      expect(msg.command).toBe(resolveShellCommand());
      expect(msg.command).not.toBe('claude');
      expect(msg.args).toEqual([]);
    });

    it('passes NO hook pipe and NO session id, so nothing watches it', () => {
      // If these carried real values and the user started Claude Code inside the
      // terminal, its hooks would report against THIS session — attaching a
      // transcript, and a chat view, to a plain shell.
      manager.createSession({ name: 'fish', cwd: tmpDir, skipPermissions: false, provider: 'shell', ...shellGate() });
      const msg = spawnMessage();
      expect(msg.pipeName).toBe('');
      expect(msg.sessionId).toBe('');
    });

    it('still passes the pipe and id for a Claude session', () => {
      // Guards the guard: if the shell branch above were accidentally applied to
      // every session, Claude Code sessions would lose their hook relay and the
      // test above would still pass.
      const info = manager.createSession({ name: 'cc', cwd: tmpDir, skipPermissions: false });
      const msg = spawnMessage();
      expect(msg.command).toBe('claude');
      expect(msg.pipeName).toBe('\\\\.\\pipe\\youcoded-test');
      expect(msg.sessionId).toBe(info.id);
    });

    it('a chat started again with its own effort and Fast mode is launched with them, and nothing is typed', () => {
      manager.createSession({ name: 'cc', cwd: tmpDir, skipPermissions: false, resumeSessionId: 'abc', launchEffort: 'max', launchFastSettings: '/u/launch-fast-on.json' });
      const args = spawnMessage().args as string[];
      expect(args[args.indexOf('--effort') + 1]).toBe('max');
      expect(args[args.indexOf('--settings') + 1]).toBe('/u/launch-fast-on.json');
      expect(inputMessages()).toEqual([]);
    });
    it('a new chat another device asked for is launched under the id the app chose; a resumed chat never is', () => {
      manager.createSession({ name: 'cc', cwd: tmpDir, skipPermissions: false, conversationId: 'chosen-id' });
      const args = spawnMessage().args as string[];
      expect(args[args.indexOf('--session-id') + 1]).toBe('chosen-id');
      mockWorker.send.mockClear();
      manager.createSession({ name: 'cc', cwd: tmpDir, skipPermissions: false, resumeSessionId: 'abc', conversationId: 'chosen-id' });
      expect(spawnMessage().args).not.toContain('--session-id');
    });
    it('an Antigravity chat started new under a chosen id keeps it (an unused chat moving here)', () => {
      expect(manager.createSession({ name: 'a', cwd: tmpDir, skipPermissions: false, provider: 'antigravity', conversationId: 'chosen-id' }).id).toBe('chosen-id');
    });
    it('a chat with no values of its own gets neither flag, and a terminal never does', () => {
      manager.createSession({ name: 'cc', cwd: tmpDir, skipPermissions: false, resumeSessionId: 'abc' });
      expect(spawnMessage().args).not.toContain('--effort'); expect(spawnMessage().args).not.toContain('--settings');
    });

    it('takes none of the Claude CLI flags', () => {
      manager.createSession({
        name: 'fish', cwd: tmpDir, skipPermissions: true, provider: 'shell', ...shellGate(),
        model: 'claude-sonnet-4-6', resumeSessionId: 'abc',
      });
      expect(spawnMessage().args).toEqual([]);
    });

    it('carries no model and labels itself with the shell name', () => {
      const info = manager.createSession({
        name: 'fish', cwd: tmpDir, skipPermissions: false, provider: 'shell', ...shellGate(), model: 'claude-sonnet-4-6',
      });
      expect(info.provider).toBe('shell');
      expect(info.model).toBeUndefined();
      expect(info.shellName).toBe(shellDisplayName(resolveShellCommand()));
    });
  });

  describe('the command is typed, not run', () => {
    const COMMAND = 'sudo pacman -S rocm-hip-runtime';
    const COMMAND_FALLBACK_MS = 3000; // SessionManager's private backstop for a shell that never prints

    it('writes NOTHING before the PTY has produced output', () => {
      // The rule this pins: a command written at spawn time can be swallowed by
      // the shell before its line editor is ready, and the terminal then opens
      // empty with no sign of what the user was meant to run.
      manager.createSession({
        name: 'fish', cwd: tmpDir, skipPermissions: false, provider: 'shell', ...shellGate(), initialCommand: COMMAND,
      });
      expect(inputMessages()).toEqual([]);
    });

    it('writes it on the first output, with NO trailing carriage return', () => {
      manager.createSession({
        name: 'fish', cwd: tmpDir, skipPermissions: false, provider: 'shell', ...shellGate(), initialCommand: COMMAND,
      });
      handlers.message({ type: 'data', data: '$ ' });
      const inputs = inputMessages();
      expect(inputs).toHaveLength(1);
      expect(inputs[0].data).toBe(COMMAND);
      // The carriage return is the difference between "here is the command" and
      // "I ran a sudo command on your machine".
      expect(inputs[0].data.endsWith('\r')).toBe(false);
      expect(inputs[0].data).not.toContain('\n');
    });

    it('writes it exactly once, however much output follows', () => {
      manager.createSession({
        name: 'fish', cwd: tmpDir, skipPermissions: false, provider: 'shell', ...shellGate(), initialCommand: COMMAND,
      });
      handlers.message({ type: 'data', data: 'welcome\r\n' });
      handlers.message({ type: 'data', data: '$ ' });
      handlers.message({ type: 'data', data: 'more' });
      expect(inputMessages()).toHaveLength(1);
    });

    it('starts its backstop clock when the terminal launches, so a held launch cannot lose the command', async () => {
      vi.useFakeTimers();
      try {
        let open!: () => void;
        manager.setLaunchGate(new Promise<void>((r) => { open = r; }));
        manager.createSession({
          name: 'fish', cwd: tmpDir, skipPermissions: false, provider: 'shell', ...shellGate(), initialCommand: COMMAND,
        });
        await vi.advanceTimersByTimeAsync(COMMAND_FALLBACK_MS + 1000);
        expect(inputMessages()).toEqual([]);
        open();
        await vi.advanceTimersByTimeAsync(COMMAND_FALLBACK_MS + 1);
        expect(inputMessages().map((m: any) => m.data)).toEqual([COMMAND]);
      } finally { vi.useRealTimers(); }
    });

    it('writes nothing when no command was given', () => {
      manager.createSession({ name: 'fish', cwd: tmpDir, skipPermissions: false, provider: 'shell', ...shellGate() });
      handlers.message({ type: 'data', data: '$ ' });
      expect(inputMessages()).toEqual([]);
    });

    it('never types into a Claude session, which has its own input path', () => {
      manager.createSession({
        name: 'cc', cwd: tmpDir, skipPermissions: false, initialCommand: COMMAND,
      });
      handlers.message({ type: 'data', data: 'hello' });
      expect(inputMessages()).toEqual([]);
    });
  });

  describe('the app never types at a shell prompt on its own', () => {
    it('does not broadcast /reload-plugins to a shell session', async () => {
      vi.useFakeTimers();
      try {
        const shell = manager.createSession({
          name: 'fish', cwd: tmpDir, skipPermissions: false, provider: 'shell', ...shellGate(),
        });
        expect(shell.provider).toBe('shell');
        mockWorker.send.mockClear();
        manager.broadcastReloadPlugins(0);
        await vi.advanceTimersByTimeAsync(10);
        // A shell session HAS a PTY, so without the provider guard the literal
        // text "/reload-plugins" plus an Enter would be typed into — and run by
        // — the user's shell.
        expect(inputMessages()).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // The app appends no carriage return (pressing Enter is the user's call), but a \r ALREADY INSIDE the
  // command runs it on bash, zsh and fish, and the command can come from a remote browser. Both entry points
  // must validate; those source shapes are ast-grep rules (run-in-terminal-*, pty-worker-passthrough-*,
  // remote-session-create-refuses-shell-provider).
  describe('every way to open a shell goes through the validator', () => {
    it('and there is no third way to build one — the gate is the token, not a grep', () => {
      // createSession demands a Symbol only prepareRunInTerminal mints, so a site that skips the validator
      // throws rather than opening an unchecked shell.
      expect(() => manager.createSession({
        name: 'fish', cwd: tmpDir, skipPermissions: false, provider: 'shell',
        initialCommand: 'echo hi',
      })).toThrow(/must be created through prepareRunInTerminal/);

      // A Symbol cannot survive JSON, so a remote payload cannot carry one...
      expect(() => manager.createSession(JSON.parse(JSON.stringify({
        name: 'fish', cwd: tmpDir, skipPermissions: false, provider: 'shell',
        shellToken: 'run-in-terminal',
      })))).toThrow(/must be created through prepareRunInTerminal/);
      // ...and neither does a look-alike Symbol minted anywhere else.
      expect(() => manager.createSession({
        name: 'fish', cwd: tmpDir, skipPermissions: false, provider: 'shell',
        shellToken: Symbol('run-in-terminal'),
      })).toThrow(/must be created through prepareRunInTerminal/);

      // The real path still works.
      const ok = prepareRunInTerminal('echo hi');
      expect(manager.createSession({
        name: 'fish', cwd: tmpDir, skipPermissions: false, provider: 'shell',
        initialCommand: ok.command, shellToken: ok.shellToken,
      }).provider).toBe('shell');
    });
  });

  describe('refusing a command that would run itself', () => {
    it('refuses a carriage return, and says so', () => {
      expect(() => prepareRunInTerminal('echo a\recho b'))
        .toThrow(/carriage return at character 7/);
    });

    it('refuses a line feed, which submits the line just like a carriage return', () => {
      // GNU readline binds C-j to accept-line like C-m, so `\n` RUNS the line on bash and zsh.
      expect(() => prepareRunInTerminal('echo a\necho b')).toThrow(/line feed/);
    });

    it('refuses every other control character too', () => {
      expect(() => prepareRunInTerminal('echo a\techo b')).toThrow(/tab/);
      expect(() => prepareRunInTerminal('echo \x1b[31m')).toThrow(/control character \(U\+001B\)/);
      expect(() => prepareRunInTerminal('echo \x00')).toThrow(/control character \(U\+0000\)/);
      expect(() => prepareRunInTerminal('echo \x7f')).toThrow(/control character \(U\+007F\)/);
    });

    it('refuses nothing at all', () => {
      expect(() => prepareRunInTerminal('')).toThrow(/no command/);
      expect(() => prepareRunInTerminal('   ')).toThrow(/no command/);
      expect(() => prepareRunInTerminal(undefined)).toThrow(/no command/);
      expect(() => prepareRunInTerminal({ command: 'x' })).toThrow(/no command/);
    });

    it('accepts everything a real install command needs', () => {
      // None of these submits a line, and refusing them would make the feature
      // useless for the commands it exists to run.
      const commands = [
        'sudo pacman -S --needed rocm-hip-runtime hipblas; echo "done"',
        'sudo apt-get update && sudo apt-get install -y rocm-hip-runtime',
        'curl -fsSL https://example.com/key | sudo gpg --dearmor -o /etc/keyring.gpg',
        'echo "deb [arch=$(dpkg --print-architecture)] https://repo.example.com jammy main"',
        "sudo dnf install -y 'rocm-hip*'",
        'cd "/home/user/My Documents/setup" && ./install.sh',
        'echo naïve —  ✅',
      ];
      for (const cmd of commands) {
        expect(prepareRunInTerminal(cmd).command).toBe(cmd);
      }
      expect(prepareRunInTerminal(commands[0]).shell).toBe(resolveShellCommand());
    });

    it('refuses when the resolved shell is not installed, naming the path', () => {
      // Otherwise createSession returns before the spawn is confirmed, the IPC
      // call RESOLVES, and the user sees a pill flash and vanish with no error.
      if (process.platform === 'win32') return;   // Windows spawns a bare name
      const realShell = process.env.SHELL;
      process.env.SHELL = '/definitely/not/a/shell';
      try {
        expect(() => prepareRunInTerminal('echo hi')).toThrow(/\/definitely\/not\/a\/shell.*does not exist/);
      } finally {
        if (realShell === undefined) delete process.env.SHELL;
        else process.env.SHELL = realShell;
      }
    });
  });

  describe('a shell that never says anything', () => {
    it('types the command anyway after the fallback wait', async () => {
      // A $SHELL that reads input before it writes would otherwise leave the
      // command untyped and the terminal blank forever.
      vi.useFakeTimers();
      try {
        manager.createSession({
          name: 'fish', cwd: tmpDir, skipPermissions: false, provider: 'shell', ...shellGate(),
          initialCommand: 'echo hi',
        });
        expect(inputMessages()).toEqual([]);
        await vi.advanceTimersByTimeAsync(3100);
        expect(inputMessages()).toHaveLength(1);
        expect(inputMessages()[0].data).toBe('echo hi');
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not type it twice when output arrives after the fallback fired', async () => {
      vi.useFakeTimers();
      try {
        manager.createSession({
          name: 'fish', cwd: tmpDir, skipPermissions: false, provider: 'shell', ...shellGate(),
          initialCommand: 'echo hi',
        });
        await vi.advanceTimersByTimeAsync(3100);
        handlers.message({ type: 'data', data: '$ ' });
        expect(inputMessages()).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('resolving the shell', () => {
    const realShell = process.env.SHELL;
    afterEach(() => {
      if (realShell === undefined) delete process.env.SHELL;
      else process.env.SHELL = realShell;
    });

    it('prefers $SHELL on this platform', () => {
      if (process.platform === 'win32') return;   // Windows has no $SHELL
      process.env.SHELL = '/usr/bin/fish';
      expect(resolveShellCommand()).toBe('/usr/bin/fish');
    });

    it('falls back to /bin/sh when $SHELL is unset', () => {
      if (process.platform === 'win32') return;
      delete process.env.SHELL;
      expect(resolveShellCommand()).toBe('/bin/sh');
    });

    it('reads a display name off a path', () => {
      expect(shellDisplayName('/usr/bin/fish')).toBe('fish');
      expect(shellDisplayName('/bin/zsh')).toBe('zsh');
      // 'powershell.exe' is the bare name Windows actually spawns — there is no
      // Windows path to test here, and path.basename on POSIX would not split
      // one anyway (it is path.win32.basename that knows about backslashes).
      expect(shellDisplayName('powershell.exe')).toBe('powershell');
    });
  });
});

// A session created without a name gets "New Session", not `name: undefined`, which crashes the header.
describe('a session created without a name', () => {
  it('gets the normal default name, on both the terminal and the native branch', () => {
    const manager = new SessionManager();
    const pty = manager.createSession({ cwd: tmpDir, skipPermissions: false } as any);
    expect(pty.name).toBe('New Session');
    const native = manager.createSession({ cwd: tmpDir, skipPermissions: false,
      provider: 'native', binding: { providerId: 'openrouter', modelId: 'test' } } as any);
    expect(native.name).toBe('New Session');
    expect(manager.createSession({ name: '  ', cwd: tmpDir, skipPermissions: false } as any).name).toBe('New Session');
  });

  it('keeps a name it was given exactly as it was', () => {
    const manager = new SessionManager();
    expect(manager.createSession({ name: ' My chat ', cwd: tmpDir, skipPermissions: false }).name).toBe(' My chat ');
  });
});

describe('worker pipe errors while quitting', () => {
  beforeEach(() => { vi.clearAllMocks(); mockWorker.on = vi.fn(captureOn); });
  const epipe = () => Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
  const logged = async () => { const logger = await import('../src/main/logger'); return vi.spyOn(logger, 'log').mockImplementation(() => undefined); };

  it('EPIPE after the app started quitting is one quiet line, and the session is still cleaned up', async () => {
    const spy = await logged();
    const manager = new SessionManager();
    const info = manager.createSession({ cwd: tmpDir, name: 'quit', skipPermissions: false });
    const exits: string[] = []; manager.on('session-exit', (id: string) => exits.push(id));
    const onError = handlers.error;
    manager.destroyAll();
    expect(manager.isShuttingDown()).toBe(true);
    onError(epipe());
    expect(spy.mock.calls.some((c) => c[0] === 'ERROR')).toBe(false);
    expect(spy.mock.calls.some((c) => c[0] === 'INFO' && /expected/.test(String(c[2])))).toBe(true);
    expect(info.id).toBeTruthy();
    spy.mockRestore();
  });
  it('the same error while running, and any other error while quitting, is still an ERROR', async () => {
    const spy = await logged();
    const manager = new SessionManager();
    manager.createSession({ cwd: tmpDir, name: 'live', skipPermissions: false });
    handlers.error(epipe());
    expect(spy.mock.calls.filter((c) => c[0] === 'ERROR' && c[2] === 'Worker spawn failed').length).toBe(1);
    manager.createSession({ cwd: tmpDir, name: 'live2', skipPermissions: false });
    const onError = handlers.error;
    manager.destroyAll();
    onError(new Error('spawn node ENOENT'));
    expect(spy.mock.calls.filter((c) => c[0] === 'ERROR' && c[2] === 'Worker spawn failed').length).toBe(2);
    spy.mockRestore();
  });
});

describe('provider launch paths', () => {
  it('makes an Antigravity session with no PTY worker, so it can never launch claude', () => {
    const manager = new SessionManager();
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
    const manager = new SessionManager();
    mockWorker.send.mockClear();
    const info = manager.createSession({ cwd: tmpDir, name: 'agy', skipPermissions: false, provider: 'antigravity', resumeSessionId: 'old' });
    expect(info).toMatchObject({ id: 'old', provider: 'antigravity', status: 'active' });
    expect(mockWorker.send).not.toHaveBeenCalled();
  });

  it('refuses a provider string it has never heard of instead of launching claude for it', () => {
    const manager = new SessionManager();
    mockWorker.send.mockClear();
    expect(() => manager.createSession({ cwd: tmpDir, name: 'x', skipPermissions: false, provider: '__test__' as never })).toThrow(/Unknown session provider/);
    expect(mockWorker.send).not.toHaveBeenCalled();
  });

  it('still treats an absent provider as Claude Code (legacy callers)', () => {
    const manager = new SessionManager();
    try { expect(manager.createSession({ cwd: tmpDir, name: 'legacy', skipPermissions: false }).provider).toBe('claude'); }
    finally { manager.destroyAll(); }
  });
});
