// How a Claude sign-in on the setup screen ends: our own kill after success, one that never gave a link, and every
// later way in after a failed one.
import { rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Keep FirstRunManager's saved state out of the real ~/.claude.
vi.mock('os', async (importOriginal) => {
  const real = await importOriginal<typeof import('os')>();
  const pathMod = await import('path');
  const home = pathMod.join(real.tmpdir(), `first-run-endings-test-home-${process.pid}`);
  return { ...real, default: { ...real, homedir: () => home }, homedir: () => home };
});
vi.mock('../src/main/logger', () => ({ log: vi.fn() }));
vi.mock('../src/main/network-check', () => ({ checkInternet: vi.fn(async () => true) }));
vi.mock('../src/main/prerequisite-installer', () => ({
  detectNode: vi.fn(), detectGit: vi.fn(), detectClaude: vi.fn(), detectAuth: vi.fn(),
  installNode: vi.fn(), installGit: vi.fn(), installClaude: vi.fn(), ensureNode: vi.fn(),
  startOAuthLogin: vi.fn(), pollAuthStatus: vi.fn(),
  checkDiskSpace: vi.fn(),
}));

import * as prereq from '../src/main/prerequisite-installer';
import { FirstRunManager } from '../src/main/first-run';
import { NO_LOGIN_LINK_MESSAGE } from '../src/main/claude-sign-in';

const SCRATCH_HOME = join(tmpdir(), `first-run-endings-test-home-${process.pid}`);
const m = vi.mocked(prereq);
const row = (fr: FirstRunManager, name: string) => fr.getState().prerequisites.find((p) => p.name === name)!;

/** A `claude auth login` that printed `url` (or nothing) and can be told to exit. */
function login(url: string | null) {
  const exits: Array<(code: number | null) => void> = [];
  const l = { url, kill: vi.fn(), waitForUrl: async () => url, onExit: (cb: (c: number | null) => void) => { exits.push(cb); } };
  m.startOAuthLogin.mockReturnValue(l);
  return { exit: (code: number | null) => exits.forEach((cb) => cb(code)) };
}
function held<T>() {
  let done!: (v: T) => void;
  const promise = new Promise<T>((r) => { done = r; });
  return { promise, done };
}
function signInScreen() {
  const fr = new FirstRunManager();
  fr.forceStep('AUTHENTICATE');
  return fr;
}

beforeEach(() => {
  rmSync(SCRATCH_HOME, { recursive: true, force: true });
  vi.clearAllMocks();
  m.detectNode.mockResolvedValue({ installed: true });
  m.detectClaude.mockResolvedValue({ installed: true });
  m.detectAuth.mockResolvedValue({ installed: false });
});
afterEach(() => { rmSync(SCRATCH_HOME, { recursive: true, force: true }); });

describe('a Claude login that is over', () => {
  it('a clean exit, or the kill after a finished sign-in, is not a failure', async () => {
    const cli = login('https://claude.ai/oauth/x');
    const poll = held<boolean>();
    m.pollAuthStatus.mockReturnValue(poll.promise);
    const fr = signInScreen();
    await fr.handleOAuthLogin();

    cli.exit(0);
    expect(fr.getState().authMode).toBe('oauth');
    poll.done(true);
    await poll.promise;
    cli.exit(1); // the app's own kill
    expect(fr.getState()).toMatchObject({ authComplete: true, lastError: undefined });
  });

  it('that never gave a link puts the choices back instead of "Opening your browser"', async () => {
    const cli = login(null);
    const fr = signInScreen();
    await fr.handleOAuthLogin();
    cli.exit(1);

    expect(fr.getState()).toMatchObject({ authMode: 'none', lastError: NO_LOGIN_LINK_MESSAGE });
  });
});

describe('the next sign-in after a failed one', () => {
  it.each(['key', 'local app', 'ChatGPT', 'OpenRouter', 'Antigravity'])('%s starts with no failed step left over', async (way) => {
    login(null);
    const fr = signInScreen();
    await fr.handleOAuthLogin();
    expect(row(fr, 'auth').status).toBe('failed');

    const refused = { signIn: async () => {}, waitForSignIn: async () => 'cancelled' as const, cancelSignIn: async () => true };
    const providers = { list: async () => [], upsert: async () => 'p1', remove: async () => {}, setKey: async () => {}, testConnection: async () => ({ ok: false, verdict: 'rejected' as const, message: 'That key was refused.' }) };
    if (way === 'key') await fr.handleNativeApiKey('sk-or-x', 'openrouter', { providers } as never);
    if (way === 'local app') await fr.handleConnectLocalApp('http://localhost:1', 'Ollama', { providers } as never);
    if (way === 'ChatGPT') await fr.handleChatGptLogin({ ...refused, waitForSignIn: async () => ({ error: 'x' }) } as never).catch(() => {});
    if (way === 'OpenRouter') await fr.handleOpenRouterLogin(refused as never);
    if (way === 'Antigravity') await fr.handleAntigravityLogin({ ...refused, status: async () => ({ state: 'signed-out' }) } as never);

    expect(fr.getState().prerequisites.filter((p) => p.status === 'failed' && !(way === 'ChatGPT' && p.name === 'auth'))).toEqual([]);
  });
});

describe('leaving a failed sign-in for another way in', () => {
  it('drops its notice and its failed row', async () => {
    const fr = signInScreen();
    (fr as any).updateState({ authMode: 'none', lastError: 'Sign-in timed out. Try again?' });
    (fr as any).updatePrereq('auth', { status: 'failed', error: 'Timed out' });

    await fr.cancelAuth();

    expect(fr.getState().lastError).toBeUndefined();
    expect(row(fr, 'auth').status).toBe('waiting');
  });
});
