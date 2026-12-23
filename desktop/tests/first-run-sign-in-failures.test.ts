// What setup does after a way in fails: Try again repeats it, a crashed Claude login is reported at once,
// and the next way in is not blamed for the last one.
import { rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('os', async (importOriginal) => {
  const real = await importOriginal<typeof import('os')>();
  const pathMod = await import('path');
  const home = pathMod.join(real.tmpdir(), `first-run-signin-test-home-${process.pid}`);
  return { ...real, default: { ...real, homedir: () => home }, homedir: () => home };
});
vi.mock('../src/main/logger', () => ({ log: vi.fn() }));
vi.mock('../src/main/network-check', () => ({ checkInternet: vi.fn(async () => true) }));
vi.mock('../src/main/prerequisite-installer', () => ({
  detectNode: vi.fn(), detectGit: vi.fn(), detectClaude: vi.fn(), detectAuth: vi.fn(),
  installNode: vi.fn(), installGit: vi.fn(), installClaude: vi.fn(), ensureNode: vi.fn(),
  startOAuthLogin: vi.fn(), pollAuthStatus: vi.fn(), checkDiskSpace: vi.fn(),
}));

import * as prereq from '../src/main/prerequisite-installer';
import { FirstRunManager, flushFirstRunWrites } from '../src/main/first-run';
import { SIGN_IN_ENDED_MESSAGE } from '../src/main/claude-sign-in';
import { stoppedSentence } from '../src/renderer/components/first-run/describe-step';

const HOME = join(tmpdir(), `first-run-signin-test-home-${process.pid}`);
const m = vi.mocked(prereq);
const row = (fr: FirstRunManager, name: string) => fr.getState().prerequisites.find((p) => p.name === name)!;

let exit: (code: number | null) => void;
beforeEach(() => {
  rmSync(HOME, { recursive: true, force: true });
  vi.clearAllMocks();
  m.checkDiskSpace.mockReturnValue({ sufficient: true, availableMB: 10_000 });
  m.detectNode.mockResolvedValue({ installed: true });
  m.detectGit.mockResolvedValue({ installed: true });
  m.detectClaude.mockResolvedValue({ installed: true });
  m.detectAuth.mockResolvedValue({ installed: false });
  m.startOAuthLogin.mockImplementation(() => ({
    url: 'https://claude.ai/oauth', waitForUrl: async () => 'https://claude.ai/oauth',
    onExit: (cb: (code: number | null) => void) => { exit = cb; }, kill: vi.fn(),
  } as any));
  m.pollAuthStatus.mockImplementation(() => new Promise(() => {}));
});
afterEach(() => { rmSync(HOME, { recursive: true, force: true }); });

async function atSignIn() {
  const fr = new FirstRunManager();
  await fr.run();
  return fr;
}

describe('Try again repeats the way that failed', () => {
  it('after Claude Code could not be installed', async () => {
    m.detectClaude.mockResolvedValue({ installed: false });
    m.installClaude.mockResolvedValue({ success: false, error: 'offline' });
    const fr = await atSignIn();
    await fr.handleOAuthLogin();
    expect(row(fr, 'claude').status).toBe('failed');
    await fr.retry();
    expect(m.installClaude).toHaveBeenCalledTimes(2);
  });

  it('after ChatGPT sign-in could not start', async () => {
    const auth = { signIn: vi.fn(async () => { throw new Error('port in use'); }), waitForSignIn: vi.fn(), cancelSignIn: vi.fn() };
    const fr = await atSignIn();
    await fr.handleChatGptLogin(auth as any);
    await fr.retry();
    expect(auth.signIn).toHaveBeenCalledTimes(2);
  });
});

describe('a Claude login that ends with an error', () => {
  it('is reported at once and stops the status checks', async () => {
    const fr = await atSignIn();
    await fr.handleOAuthLogin();
    const stopped = m.pollAuthStatus.mock.calls[0][2]!;
    expect(stopped()).toBe(false);
    exit(1);
    expect(fr.getState()).toMatchObject({ authMode: 'none', lastError: SIGN_IN_ENDED_MESSAGE });
    expect(row(fr, 'auth').status).toBe('failed');
    expect(stopped()).toBe(true);
  });

  it('a clean exit is left to the status check', async () => {
    const fr = await atSignIn();
    await fr.handleOAuthLogin();
    exit(0);
    expect(fr.getState().authMode).toBe('oauth');
  });

  it('Cancel stops the status checks', async () => {
    const fr = await atSignIn();
    await fr.handleOAuthLogin();
    await fr.cancelAuth();
    expect(m.pollAuthStatus.mock.calls[0][2]!()).toBe(true);
  });
});

describe('the next way in', () => {
  it('is not headlined as the sign-in that failed before it', async () => {
    const fr = await atSignIn();
    await fr.handleOAuthLogin();
    exit(1);
    const providers = { list: async () => [], upsert: async () => 'a', setKey: vi.fn(), remove: vi.fn(), testConnection: async () => ({ ok: false, message: 'The API key was rejected.', verdict: 'rejected' }) };
    await fr.handleNativeApiKey('sk-or-x', 'openrouter', { providers } as any);
    expect(row(fr, 'auth').status).not.toBe('failed');
    expect(stoppedSentence(fr.getState())).not.toContain("Signing in didn't finish");
  });
});

describe('a direct API key is checked before it is saved', () => {
  function providers(check: { ok: boolean; message: string; verdict?: string }) {
    return {
      list: vi.fn(async () => []), upsert: vi.fn(async () => 'new-id'), setKey: vi.fn(async () => {}),
      remove: vi.fn(async () => {}), testConnection: vi.fn(async () => check),
    };
  }

  it('a refused key is never saved and leaves no provider behind', async () => {
    const p = providers({ ok: false, verdict: 'rejected', message: 'The API key was rejected.' });
    const fr = await atSignIn();
    await fr.handleNativeApiKey('sk-ant-typo', 'anthropic', { providers: p } as any);
    expect(p.testConnection).toHaveBeenCalledWith('new-id', 'sk-ant-typo');
    expect(p.setKey).not.toHaveBeenCalled();
    expect(p.remove).toHaveBeenCalledWith('new-id');
    expect(fr.getState().currentStep).toBe('AUTHENTICATE');
  });

  it('offline, it is saved and setup finishes', async () => {
    const p = providers({ ok: false, verdict: 'unchecked', message: 'nothing answered' });
    const fr = await atSignIn();
    await fr.handleNativeApiKey('sk-ant-x', 'anthropic', { providers: p } as any);
    expect(p.setKey).toHaveBeenCalledWith('new-id', 'sk-ant-x');
    expect(fr.getState().currentStep).toBe('COMPLETE');
  });

  it('Back while it is being checked: nothing is saved, and Back clears an earlier refusal', async () => {
    let answer!: (v: any) => void;
    const p = providers({ ok: true, message: '' });
    p.testConnection = vi.fn(() => new Promise((r) => { answer = r; })) as any;
    const fr = await atSignIn();
    const run = fr.handleNativeApiKey('sk-ant-x', 'anthropic', { providers: p } as any);
    await vi.waitFor(() => expect(p.testConnection).toHaveBeenCalled());
    await fr.cancelAuth();
    answer({ ok: true, message: '', verdict: 'verified' });
    await run;
    expect(p.setKey).not.toHaveBeenCalled();
    expect(p.remove).toHaveBeenCalledWith('new-id');
    expect(fr.getState()).toMatchObject({ currentStep: 'AUTHENTICATE', authMode: 'none' });
    expect(fr.getState().lastError).toBeUndefined();
  });
});

describe('a slow check does not undo a later choice', () => {
  it('Cancel during the internet check after a failed install leaves no failure card', async () => {
    const fr = await atSignIn();
    m.detectClaude.mockResolvedValue({ installed: false });
    m.installClaude.mockResolvedValue({ success: false, error: 'Download stalled' });
    let online!: (v: boolean) => void;
    let asked = 0;
    fr.checkInternet = () => (++asked === 1 ? Promise.resolve(true) : new Promise((r) => { online = r; }));
    const run = fr.handleOAuthLogin();
    await vi.waitFor(() => expect(asked).toBe(2));
    await fr.cancelAuth();
    online(true);
    await run;
    expect(fr.getState().lastError).toBeUndefined();
    expect(row(fr, 'claude').status).not.toBe('failed');
  });

  it('a key submitted again after Back keeps the provider it is using', async () => {
    const rows: { id: string; type: string }[] = [];
    const answers: ((v: any) => void)[] = [];
    const p = {
      list: vi.fn(async () => [...rows]),
      upsert: vi.fn(async (v: any) => { rows.push({ id: 'new-id', type: v.type }); return 'new-id'; }),
      setKey: vi.fn(async (id: string) => { if (!rows.some((r) => r.id === id)) throw new Error('no such provider'); }),
      remove: vi.fn(async (id: string) => { rows.splice(rows.findIndex((r) => r.id === id), 1); }),
      testConnection: vi.fn(() => new Promise((r) => { answers.push(r); })),
    };
    const fr = await atSignIn();
    const first = fr.handleNativeApiKey('sk-ant-x', 'anthropic', { providers: p } as any);
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    await fr.cancelAuth();
    const second = fr.handleNativeApiKey('sk-ant-x', 'anthropic', { providers: p } as any);
    await new Promise((r) => setTimeout(r, 0));
    answers[0]({ ok: true, message: '', verdict: 'verified' });
    await first;
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[1]({ ok: true, message: '', verdict: 'verified' });
    await second;
    expect(fr.getState().lastError).toBeUndefined();
    expect(fr.getState().currentStep).toBe('COMPLETE');
  });
});

describe('the stopped card says what is wrong', () => {
  it('no internet when an install fails offline', async () => {
    m.detectGit.mockResolvedValue({ installed: false });
    m.installGit.mockResolvedValue({ success: false, error: 'Download stalled' });
    const fr = new FirstRunManager();
    fr.checkInternet = async () => false;
    await fr.run();
    expect(stoppedSentence(fr.getState())).toBe('No internet connection. Connect, then try again.');
    fr.checkInternet = async () => true;
    await fr.retry();
    expect(stoppedSentence(fr.getState())).toBe("Git couldn't be installed.");
  });

  it('a disk that fills during a download asks for space', async () => {
    m.detectGit.mockResolvedValue({ installed: false });
    m.installGit.mockResolvedValue({ success: false, error: 'ENOSPC: no space left on device, write' });
    const fr = new FirstRunManager();
    await fr.run();
    expect(stoppedSentence(fr.getState())).toBe('Not enough free space. Free up about 500 MB, then try again.');
  });

  it('a full disk asks for space', async () => {
    m.checkDiskSpace.mockReturnValue({ sufficient: false, availableMB: 20 });
    m.detectGit.mockResolvedValue({ installed: false });
    const fr = new FirstRunManager();
    await fr.run();
    expect(stoppedSentence(fr.getState())).toBe('Not enough free space. Free up about 500 MB, then try again.');
    expect(m.installGit).not.toHaveBeenCalled();
  });

  it('a full disk with nothing to install still offers the ways to sign in', async () => {
    m.checkDiskSpace.mockReturnValue({ sufficient: false, availableMB: 20 });
    const fr = await atSignIn();
    expect(fr.getState().currentStep).toBe('AUTHENTICATE');
    expect(fr.getState().lastError).toBeUndefined();
  });

  it('a full disk stops the Claude Code download that signing in with Claude needs, and Try again repeats it', async () => {
    m.checkDiskSpace.mockReturnValue({ sufficient: false, availableMB: 20 });
    m.detectClaude.mockResolvedValue({ installed: false });
    const fr = await atSignIn();
    await fr.handleOAuthLogin();
    expect(m.installClaude).not.toHaveBeenCalled();
    expect(stoppedSentence(fr.getState())).toBe('Not enough free space. Free up about 500 MB, then try again.');
    m.checkDiskSpace.mockReturnValue({ sufficient: true, availableMB: 10_000 });
    m.installClaude.mockResolvedValue({ success: true });
    await fr.retry();
    expect(m.installClaude).toHaveBeenCalledTimes(1);
  });

  it('cancelling while Claude Code installs leaves no failure card if the install then fails', async () => {
    m.detectClaude.mockResolvedValue({ installed: false });
    let finish!: (r: { success: boolean; error?: string }) => void;
    m.installClaude.mockImplementation(() => new Promise((r) => { finish = r; }));
    const fr = await atSignIn();
    const run = fr.handleOAuthLogin();
    await vi.waitFor(() => expect(m.installClaude).toHaveBeenCalled());
    await fr.cancelAuth();
    finish({ success: false, error: 'stalled' });
    await run;
    expect(fr.getState().lastError).toBeUndefined();
    expect(row(fr, 'claude').status).toBe('skipped');
  });

  it('cancelling while Node.js installs does not go on to install Claude Code', async () => {
    m.detectNode.mockResolvedValue({ installed: false });
    m.detectClaude.mockResolvedValue({ installed: false });
    let finish!: (r: { success: boolean }) => void;
    m.ensureNode.mockImplementation(() => new Promise((r) => { finish = r; }));
    const fr = await atSignIn();
    const run = fr.handleOAuthLogin();
    await vi.waitFor(() => expect(m.ensureNode).toHaveBeenCalled());
    await fr.cancelAuth();
    finish({ success: true });
    await run;
    expect(m.installClaude).not.toHaveBeenCalled();
    expect(row(fr, 'claude').status).not.toBe('installing');
  });
});

it('a reopened setup says so, and keeps saying so after a relaunch', async () => {
  const fr = new FirstRunManager();
  fr.forceStep('AUTHENTICATE', { reopened: true });
  await flushFirstRunWrites();
  expect(new FirstRunManager().getState().reopened).toBe(true);
});

describe('Download pressed for a model already on the computer', () => {
  it('finishes setup on the lone "done" the downloader sends', async () => {
    const fr = await atSignIn();
    const deps = { models: { curatedList: async () => [] }, engine: { installed: () => true, install: vi.fn() } };
    await fr.handleSetupDownloadProgress({ downloadId: 'd', repo: 'org/model', quant: 'Q4', state: 'done', receivedBytes: 1, totalBytes: 1 } as any, deps as any);
    expect(fr.getState()).toMatchObject({ currentStep: 'COMPLETE', setupProvider: 'local' });
  });
});
