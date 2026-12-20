// @vitest-environment jsdom
//
// First-run setup around the ChatGPT / OpenRouter sign-ins: what the wizard's manager does with each outcome, what the
// launch check and the saved setup state do, what FirstRunView draws and seeds when it finishes, and Settings' Claude
// Code card reading the live sign-in. Wording that a person reads is judged on screen, not pinned here.
import React from 'react';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll } from 'vitest';
import { render, screen, cleanup, waitFor, act, fireEvent } from '@testing-library/react';
import type { FirstRunState } from '../src/shared/first-run-types';
import { INITIAL_PREREQUISITES } from '../src/shared/first-run-types';

// Point homedir at a scratch directory so the test never reads or writes the real wizard state.
vi.mock('os', async (importOriginal) => {
  const real = await importOriginal<typeof import('os')>();
  const pathMod = await import('path');
  const home = pathMod.join(real.tmpdir(), `first-run-chatgpt-test-home-${process.pid}`);
  return { ...real, default: { ...real, homedir: () => home }, homedir: () => home };
});
vi.mock('../src/main/logger', () => ({ log: vi.fn() }));
const noteMilestone = vi.hoisted(() => vi.fn());
vi.mock('../src/main/analytics-service', () => ({ noteMilestone }));
// Every sign-in asks the app's own online check first; this file tests what happens AFTER it says yes (and when it says no).
vi.mock('../src/main/network-check', () => ({ checkInternet: vi.fn(async () => true) }));
vi.mock('../src/main/prerequisite-installer', () => ({
  detectNode: vi.fn(), detectGit: vi.fn(), detectClaude: vi.fn(), detectAuth: vi.fn(),
  installNode: vi.fn(), installGit: vi.fn(), installClaude: vi.fn(),
  startOAuthLogin: vi.fn(), pollAuthStatus: vi.fn(), submitApiKey: vi.fn(), checkDiskSpace: vi.fn(),
}));

import { FirstRunManager, CHATGPT_FIRST_RUN_TIMEOUT_MS, markSetupCompleted, setupIsUsable } from '../src/main/first-run';
import type { ChatGptSignInAuth } from '../src/main/first-run';
import FirstRunView from '../src/renderer/components/FirstRunView';
import { ClaudeCodeBlock } from '../src/renderer/components/ModelProvidersPopup';

const SCRATCH_HOME = join(tmpdir(), `first-run-chatgpt-test-home-${process.pid}`);
type Outcome = Awaited<ReturnType<ChatGptSignInAuth['waitForSignIn']>>;

/** A stand-in for the sign-in account object: `signIn` resolves true unless told to throw; `waitForSignIn` answers the scripted outcome. */
function fakeAuth(outcome: Outcome, throwOnSignIn?: string) {
  return {
    signIn: vi.fn(async (_o?: { timeoutMs?: number }) => { if (throwOnSignIn) throw new Error(throwOnSignIn); return true; }),
    waitForSignIn: vi.fn(async () => outcome),
    // A token-shaped method the wizard must never reach for.
    accessToken: vi.fn(async () => 'sk-' + 'secret-never-read'),
    cancelSignIn: vi.fn(async () => true),
  };
}
/** A sign-in that stays waiting until `answer` is called (or Cancel answers 'cancelled', as the real account object does). */
function pendingAuth() {
  let answer!: (o: Outcome) => void;
  const waitForSignIn = vi.fn(() => new Promise<Outcome>((r) => { answer = r; }));
  return { signIn: vi.fn(async () => true), waitForSignIn, cancelSignIn: vi.fn(async () => { answer('cancelled'); return true; }), answer: (o: Outcome) => answer(o) };
}
const managerAtAuth = () => { const m = new FirstRunManager(); m.forceStep('AUTHENTICATE'); return m; };
const authPrereq = (m: FirstRunManager) => m.getState().prerequisites.find((p) => p.name === 'auth')!;
const sent = () => noteMilestone.mock.calls.map((c) => c[0] as string).filter((n) => n.startsWith('setup_failed_'));

beforeEach(() => { rmSync(SCRATCH_HOME, { recursive: true, force: true }); noteMilestone.mockClear(); });
afterEach(() => { rmSync(SCRATCH_HOME, { recursive: true, force: true }); });

describe('signing in during setup (manager)', () => {
  it('ChatGPT: the waiting screen is up before the browser opens, a good sign-in finishes setup, and no token is ever asked for', async () => {
    const m = managerAtAuth();
    const launched = vi.fn();
    m.on('launch-wizard', launched);
    let seen: FirstRunState | null = null;
    const auth = fakeAuth('signed-in');
    // Deep copy: getState() is shallow and the outcome that follows mutates the live prerequisites array.
    auth.signIn.mockImplementation(async () => { seen = JSON.parse(JSON.stringify(m.getState())); return true; });
    // A failed first attempt leaves an error line; the sign-in that then works must clear it.
    await m.handleOpenRouterLogin(fakeAuth('timed-out'));
    expect(m.getState().lastError).toBeTruthy();

    await m.handleChatGptLogin(auth);

    expect(seen!.authMode).toBe('chatgpt');
    expect(seen!.prerequisites.find((p) => p.name === 'auth')!.status).toBe('installing');
    expect(auth.signIn).toHaveBeenCalledWith({ timeoutMs: CHATGPT_FIRST_RUN_TIMEOUT_MS });
    expect(CHATGPT_FIRST_RUN_TIMEOUT_MS).toBe(300_000);
    const s = m.getState();
    expect(s).toMatchObject({ authComplete: true, currentStep: 'COMPLETE', authMode: 'chatgpt', lastError: undefined });
    expect(authPrereq(m).status).toBe('installed');
    expect(launched).toHaveBeenCalledTimes(1);
    expect(auth.accessToken).not.toHaveBeenCalled();
    expect(JSON.stringify(s)).not.toContain('sk-' + 'secret');
    // The scratch home really is where state went — not the real ~/.claude.
    expect(existsSync(join(SCRATCH_HOME, '.claude', 'toolkit-state', 'first-run-state.json'))).toBe(true);
  });

  it.each([
    ['timed-out', undefined], ['cancelled', undefined], [{ error: 'the keychain vanished mid-flow' }, 'the keychain vanished mid-flow'],
  ] as const)('ChatGPT %j puts the sign-in choices back with one line and a failed row', async (outcome, verbatim) => {
    const m = managerAtAuth();
    await m.handleChatGptLogin(fakeAuth(outcome as Outcome));
    const s = m.getState();
    expect(s).toMatchObject({ authMode: 'none', authComplete: false, currentStep: 'AUTHENTICATE' });
    expect(s.lastError).toBeTruthy();
    // The account object's own sentence is shown as-is; the fixed ones just have to exist.
    if (verbatim) expect(s.lastError).toBe(verbatim);
    expect(authPrereq(m).status).toBe('failed');
  });

  it('the fixed lines for timing out and cancelling are different from each other', async () => {
    const lines: string[] = [];
    for (const outcome of ['timed-out', 'cancelled'] as const) {
      const m = managerAtAuth();
      await m.handleChatGptLogin(fakeAuth(outcome));
      lines.push(m.getState().lastError!);
    }
    expect(new Set(lines).size).toBe(2);
  });

  // A key error left from an earlier try must not sit on screen once a ChatGPT sign-in starts.
  it('a stale key error is cleared as soon as ChatGPT sign-in starts', async () => {
    const m = managerAtAuth();
    (m as any).updateState({ lastError: "Couldn't verify the key: The API key was rejected - check it and try again." });
    let during: string | undefined = 'unset';
    const auth = fakeAuth('signed-in');
    auth.signIn.mockImplementation(async () => { during = m.getState().lastError; return true; });
    await m.handleChatGptLogin(auth);
    expect(during).toBeUndefined();
  });

  // Both IPC handlers swallow throws, so without folding the thrown sentence into lastError the button would silently do nothing.
  it.each(['Port 1455 is already in use on this computer.', 'Secure key storage is not available on this system.'])('a throw from signIn() ("%s") becomes the line and the wait never starts', async (sentence) => {
    const m = managerAtAuth();
    const auth = fakeAuth('signed-in', sentence);
    await expect(m.handleChatGptLogin(auth)).resolves.toBeUndefined();
    expect(m.getState()).toMatchObject({ authMode: 'none', lastError: sentence, authComplete: false });
    expect(authPrereq(m).status).toBe('failed');
    expect(auth.waitForSignIn).not.toHaveBeenCalled();
  });

  it('OpenRouter: success finishes setup on OpenRouter; every other outcome puts the choices back with one line and NO failed row', async () => {
    const ok = fakeAuth('signed-in');
    let m = managerAtAuth();
    await m.handleOpenRouterLogin(ok);
    expect(ok.signIn).toHaveBeenCalledWith({ timeoutMs: CHATGPT_FIRST_RUN_TIMEOUT_MS });
    expect(m.getState()).toMatchObject({ currentStep: 'COMPLETE', authMode: 'openrouter', setupProvider: 'openrouter' });

    for (const [outcome, verbatim] of [['timed-out', undefined], ['cancelled', undefined], [{ error: 'refused by the other side' }, 'refused by the other side']] as const) {
      m = managerAtAuth();
      await m.handleOpenRouterLogin(fakeAuth(outcome as Outcome));
      const s = m.getState();
      expect(s).toMatchObject({ authMode: 'none', currentStep: 'AUTHENTICATE' });
      expect(s.lastError).toBeTruthy();
      if (verbatim) expect(s.lastError).toBe(verbatim);
      expect(authPrereq(m).status).not.toBe('failed');
    }
    m = managerAtAuth();
    await m.handleOpenRouterLogin(fakeAuth('cancelled', "couldn't open your browser"));
    expect(m.getState().lastError).toBe("couldn't open your browser");
  });

  it('with no internet all three sign-ins stop before opening anything, and the offline flag lasts only until the line changes', async () => {
    for (const run of [
      (m: FirstRunManager, a: ReturnType<typeof fakeAuth>) => m.handleChatGptLogin(a),
      (m: FirstRunManager, a: ReturnType<typeof fakeAuth>) => m.handleOpenRouterLogin(a),
      (m: FirstRunManager) => m.handleOAuthLogin(),
    ]) {
      const m = managerAtAuth();
      m.checkInternet = async () => false;
      const auth = fakeAuth('signed-in');
      await run(m, auth);
      expect(m.getState()).toMatchObject({ lastErrorOffline: true, authMode: 'none' });
      expect(m.getState().lastError).toBeTruthy();
      expect(authPrereq(m).status).toBe('waiting');
      expect(auth.signIn).not.toHaveBeenCalled(); // no browser, no port
    }
    const m = managerAtAuth();
    m.checkInternet = async () => false;
    await m.handleChatGptLogin(fakeAuth('signed-in'));
    m.checkInternet = async () => true;
    await m.handleChatGptLogin(fakeAuth('timed-out'));
    expect(m.getState().lastErrorOffline).toBeUndefined();
    expect(m.getState().lastError).toBeTruthy();
  });

  it('a Cancel pressed while the slow online check runs wins over its later "offline" answer', async () => {
    const m = managerAtAuth();
    let answer: (online: boolean) => void = () => {};
    let during: FirstRunState | null = null;
    m.checkInternet = () => new Promise<boolean>((r) => { during = JSON.parse(JSON.stringify(m.getState())); answer = r; });
    const auth = fakeAuth('signed-in');
    const run = m.handleChatGptLogin(auth);
    await vi.waitFor(() => expect(during).not.toBeNull());
    expect(during!.authMode).toBe('chatgpt'); // not a blank screen
    await m.cancelAuth();
    answer(false);
    await run;
    expect(m.getState()).toMatchObject({ authMode: 'none', lastError: undefined });
    expect(auth.signIn).not.toHaveBeenCalled();
  });

  it.each(['openrouter', 'chatgpt'] as const)('%s: Cancel stops the browser round and puts the choices back with no error; a late answer changes nothing', async (mode) => {
    const m = managerAtAuth();
    const a = pendingAuth();
    const run = mode === 'openrouter' ? m.handleOpenRouterLogin(a) : m.handleChatGptLogin(a);
    await vi.waitFor(() => expect(a.waitForSignIn).toHaveBeenCalled());
    expect(m.getState().authMode).toBe(mode);
    await m.cancelAuth();
    await run;
    expect(a.cancelSignIn).toHaveBeenCalledTimes(1);
    expect(m.getState()).toMatchObject({ authMode: 'none', lastError: undefined, currentStep: 'AUTHENTICATE' });
    expect(authPrereq(m).status).toBe('waiting');

    // The browser answers anyway after the cancel: setup must not finish.
    const m2 = managerAtAuth();
    const b = pendingAuth();
    b.cancelSignIn.mockImplementation(async () => true);
    const run2 = m2.handleOpenRouterLogin(b);
    await vi.waitFor(() => expect(b.waitForSignIn).toHaveBeenCalled());
    await m2.cancelAuth();
    b.answer('signed-in');
    await run2;
    expect(m2.getState()).toMatchObject({ currentStep: 'AUTHENTICATE', authMode: 'none' });

    // Nothing waiting: Cancel does nothing.
    const idle = managerAtAuth();
    noteMilestone.mockClear();
    await idle.cancelAuth();
    expect(idle.getState().authMode).toBe('none');
    expect(sent()).toEqual([]); // nothing was cancelled, so nothing is reported
  });

  it('every way setup goes wrong reports ONE fixed word and never the error text', async () => {
    const SECRET = 'sk-or-v1-' + 'SECRET /home/someone';
    const deps = (check: { ok: boolean; verdict?: string; message: string }) => ({
      providers: { list: vi.fn(async () => []), upsert: vi.fn(async () => 'p1'), setKey: vi.fn(async () => {}), remove: vi.fn(async () => {}), testConnection: vi.fn(async () => check) },
    }) as any;
    let m = managerAtAuth(); m.checkInternet = async () => false;
    await m.handleOpenRouterLogin(fakeAuth('signed-in'));
    m = managerAtAuth();
    await m.handleNativeApiKey(SECRET, 'openrouter', deps({ ok: false, verdict: 'rejected', message: `refused ${SECRET}` }));
    m = managerAtAuth();
    await m.handleOpenRouterLogin(fakeAuth({ error: SECRET }));
    await m.handleOpenRouterLogin(fakeAuth('cancelled'));
    m = managerAtAuth();
    const a = pendingAuth();
    const run = m.handleChatGptLogin(a);
    await vi.waitFor(() => expect(a.waitForSignIn).toHaveBeenCalled());
    await m.cancelAuth(); await run;
    await managerAtAuth().handleConnectLocalApp('http://127.0.0.1:1234', 'LM Studio', deps({ ok: false, message: 'no answer' }));
    const { checkDiskSpace } = await import('../src/main/prerequisite-installer');
    vi.mocked(checkDiskSpace).mockReturnValueOnce({ sufficient: false, availableMB: 120 } as any);
    await new FirstRunManager().run();
    expect(sent()).toEqual(['setup_failed_internet', 'setup_failed_key', 'setup_failed_openrouter', 'setup_failed_cancelled', 'setup_failed_cancelled', 'setup_failed_local', 'setup_failed_disk']);
  });

  it('an OpenRouter key is checked BEFORE it is saved: refused stays on the key page, verified or unchecked is saved and setup finishes', async () => {
    const deps = (verdict: 'verified' | 'rejected' | 'unchecked') => {
      const setKey = vi.fn(async () => {});
      const testConnection = vi.fn(async (_id: string, _candidate?: string) => ({ ok: verdict === 'verified', verdict, message: 'x' }));
      return { setKey, testConnection, d: { providers: { list: vi.fn(async () => []), upsert: vi.fn(), setKey, remove: vi.fn(), testConnection }, engine: { installed: () => false, install: vi.fn() }, models: { curatedList: vi.fn(async () => []), on: vi.fn() } } as any };
    };
    const key = (s: string) => 'sk-or-v1-' + s;
    let m = managerAtAuth();
    let t = deps('rejected');
    await m.handleNativeApiKey(key('fake'), 'openrouter', t.d);
    expect(t.testConnection).toHaveBeenCalledWith('openrouter', key('fake'));
    expect(t.setKey).not.toHaveBeenCalled();
    expect(m.getState().lastError).toBeTruthy();
    expect(m.getState().currentStep).not.toBe('COMPLETE');
    for (const verdict of ['verified', 'unchecked'] as const) {
      m = managerAtAuth();
      t = deps(verdict);
      await m.handleNativeApiKey(key(verdict), 'openrouter', t.d);
      expect(t.setKey).toHaveBeenCalledWith('openrouter', key(verdict));
      expect(m.getState().currentStep).toBe('COMPLETE');
    }
  });
});

describe('launch checks and the saved setup state', () => {
  // [inputs, usable, subprocess spend]: a signed-in ChatGPT account must never pay for `claude auth status` on launch.
  it.each([
    ['a ChatGPT-only install (Claude not logged in)', { signedIn: true }, true, { hasUsableProvider: 0, detectAuth: 0 }],
    ['an install on another provider', { ready: true }, true, { hasUsableProvider: 1, detectAuth: 0 }],
    ['a Claude install with nothing else', { claude: true }, true, { hasUsableProvider: 1, detectAuth: 1 }],
    ['nothing signed in anywhere', {}, false, { hasUsableProvider: 1, detectAuth: 1 }],
  ] as const)('setup counts as usable for %s', async (_n, over: { signedIn?: boolean; ready?: boolean; claude?: boolean }, usable, calls) => {
    const deps = {
      isSignedIn: vi.fn(() => over.signedIn === true),
      hasUsableProvider: vi.fn(async () => over.ready === true),
      detectAuth: vi.fn(async () => ({ installed: over.claude === true })),
    };
    expect(await setupIsUsable(deps)).toBe(usable);
    expect(deps.isSignedIn).toHaveBeenCalledTimes(1);
    expect(deps.hasUsableProvider).toHaveBeenCalledTimes(calls.hasUsableProvider);
    expect(deps.detectAuth).toHaveBeenCalledTimes(calls.detectAuth);
  });

  it('forcing the sign-in step alone demotes a finished install to first-run; marking setup completed first prevents it and keeps other config', () => {
    const m = new FirstRunManager();
    m.skip(); // reaches COMPLETE, which is what a finished setup looks like
    expect(FirstRunManager.isFirstRun()).toBe(false);
    m.forceStep('AUTHENTICATE');
    expect(FirstRunManager.isFirstRun()).toBe(true);

    const configPath = join(SCRATCH_HOME, '.claude', 'toolkit-state', 'config.json');
    mkdirSync(join(SCRATCH_HOME, '.claude', 'toolkit-state'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ something_else: 'kept' }));
    m.skip();
    markSetupCompleted();
    m.forceStep('AUTHENTICATE');
    expect(FirstRunManager.isFirstRun()).toBe(false);
    expect(JSON.parse(readFileSync(configPath, 'utf8'))).toEqual({ something_else: 'kept', setup_completed: true });
  });

  // run-dev.sh shifts userData but not HOME, so without this override a dev wizard overwrites the INSTALLED app's setup state.
  it('YOUCODED_TOOLKIT_STATE_DIR redirects all setup state away from ~/.claude; unset, it stays where existing installs keep it', async () => {
    const ENV_DIR = join(tmpdir(), `first-run-state-dir-${process.pid}`);
    try {
      process.env.YOUCODED_TOOLKIT_STATE_DIR = ENV_DIR;
      vi.resetModules();
      let mod = await import('../src/main/first-run');
      new mod.FirstRunManager().forceStep('AUTHENTICATE');
      mod.markSetupCompleted();
      expect(existsSync(join(ENV_DIR, 'first-run-state.json'))).toBe(true);
      expect(existsSync(join(ENV_DIR, 'config.json'))).toBe(true);
      expect(existsSync(join(SCRATCH_HOME, '.claude', 'toolkit-state'))).toBe(false);

      delete process.env.YOUCODED_TOOLKIT_STATE_DIR;
      rmSync(ENV_DIR, { recursive: true, force: true });
      vi.resetModules();
      mod = await import('../src/main/first-run');
      new mod.FirstRunManager().forceStep('AUTHENTICATE');
      expect(existsSync(join(SCRATCH_HOME, '.claude', 'toolkit-state', 'first-run-state.json'))).toBe(true);
      expect(existsSync(join(ENV_DIR, 'first-run-state.json'))).toBe(false);
    } finally {
      delete process.env.YOUCODED_TOOLKIT_STATE_DIR;
      rmSync(ENV_DIR, { recursive: true, force: true });
      vi.resetModules();
    }
  });
});

// jsdom exposes no usable `localStorage` here, and RuntimeBinding writes the bare global, so stand up a Map-backed one.
beforeAll(() => {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true, writable: true,
    value: {
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null), setItem: (k: string, v: string) => { store.set(k, String(v)); },
      removeItem: (k: string) => { store.delete(k); }, clear: () => { store.clear(); },
    },
  });
});

const viewState = (overrides: Partial<FirstRunState>): FirstRunState => ({
  currentStep: 'AUTHENTICATE', prerequisites: INITIAL_PREREQUISITES.map((p) => ({ ...p })), overallProgress: 72,
  statusMessage: 'Sign in to continue', authMode: 'none', authComplete: false, ...overrides,
});
/** A window.claude with just what FirstRunView touches. */
function stubClaude(opts: { state: FirstRunState; catalog?: () => Promise<unknown>; chatgptSupported?: boolean; openExternal?: boolean }) {
  const firstRun = { getState: vi.fn(async () => opts.state), onStateChanged: vi.fn(() => () => {}), startAuth: vi.fn(), submitApiKey: vi.fn(), retry: vi.fn(), cancelAuth: vi.fn() };
  const catalog = vi.fn(opts.catalog ?? (async () => []));
  (window as any).claude = {
    capabilities: { openExternal: opts.openExternal ?? true }, firstRun, off: vi.fn(), providers: { catalog },
    ...(opts.chatgptSupported === undefined ? {} : { chatgpt: { supported: opts.chatgptSupported } }),
  };
  return { firstRun, catalog };
}
const mountView = (onComplete = vi.fn()) => render(React.createElement(FirstRunView, { onComplete }));

describe('FirstRunView', () => {
  beforeEach(() => { localStorage.clear(); });
  afterEach(() => { cleanup(); localStorage.clear(); delete (window as any).claude; });
  const done = (authMode: FirstRunState['authMode']) => viewState({ currentStep: 'COMPLETE', authMode, authComplete: true });
  const gpt = (id: string) => ({ id, providerId: 'chatgpt', label: `Label of ${id}` });

  it('finishing through ChatGPT makes the next session default to the plan: the first chatgpt row, or just the engine when the catalog has none yet', async () => {
    const { catalog } = stubClaude({ state: done('chatgpt'), catalog: async () => [{ id: 'claude-x', providerId: 'anthropic', label: 'C' }, gpt('gpt-5-codex'), gpt('gpt-5-mini')] });
    mountView();
    await waitFor(() => expect(localStorage.getItem('youcoded-last-binding')).not.toBeNull());
    expect(localStorage.getItem('youcoded-runtime-default')).toBe('native');
    expect(JSON.parse(localStorage.getItem('youcoded-last-binding')!)).toEqual({ providerId: 'chatgpt', modelId: 'gpt-5-codex' });
    expect(catalog).toHaveBeenCalledTimes(1);
    cleanup(); localStorage.clear();

    const none = stubClaude({ state: done('chatgpt'), catalog: async () => [{ id: 'claude-x', providerId: 'anthropic', label: 'C' }] });
    mountView();
    await waitFor(() => expect(none.catalog).toHaveBeenCalledTimes(1));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(localStorage.getItem('youcoded-runtime-default')).toBe('native');
    expect(localStorage.getItem('youcoded-last-binding')).toBeNull();
  });

  it('a failing catalog never blocks the hand-off to the app; finishing through Claude, or a ChatGPT sign-in still waiting, seeds nothing and never asks for the catalog', async () => {
    const onComplete = vi.fn();
    stubClaude({ state: done('chatgpt'), catalog: async () => { throw new Error('provider registry not ready'); } });
    mountView(onComplete);
    await waitFor(() => expect(localStorage.getItem('youcoded-runtime-default')).toBe('native'));
    expect(localStorage.getItem('youcoded-last-binding')).toBeNull();
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1), { timeout: 4000 });
    cleanup(); localStorage.clear();

    // authMode flips to 'chatgpt' minutes before the outcome is known; seeding then would put a Claude sign-in on the wrong engine.
    for (const state of [done('oauth'), viewState({ currentStep: 'AUTHENTICATE', authMode: 'chatgpt' })]) {
      const { catalog } = stubClaude({ state, catalog: async () => [gpt('gpt-5-codex')], chatgptSupported: true });
      mountView();
      await waitFor(() => expect(firstRunAsked()).toBe(true));
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(localStorage.getItem('youcoded-runtime-default')).toBeNull();
      expect(localStorage.getItem('youcoded-last-binding')).toBeNull();
      expect(catalog).not.toHaveBeenCalled();
      cleanup();
    }
  });

  it('the wait screen offers Cancel, which asks main to stop the sign-in', async () => {
    const { firstRun } = stubClaude({ state: viewState({ authMode: 'openrouter' }) });
    mountView();
    fireEvent.click(await screen.findByRole('button', { name: /cancel/i }));
    expect(firstRun.cancelAuth).toHaveBeenCalledTimes(1);
  });

  // Sign-in asks for a kind first: the plan buttons live behind the "a plan you already pay for" row.
  const openPlans = async () => fireEvent.click(await screen.findByText(/already pay for/i));

  it.each<[string, { chatgptSupported?: boolean; openExternal?: boolean }, boolean]>([
    ['supported', { chatgptSupported: true }, true],
    ['switched off (chatgpt.supported false)', { chatgptSupported: false }, false],
    ['the chatgpt namespace is missing (old preload, remote shim)', {}, false],
    ['the client is a visiting remote one (no openExternal)', { chatgptSupported: true, openExternal: false }, false],
  ])('the ChatGPT button is %s', async (_n, extra, shown) => {
    const { firstRun } = stubClaude({ state: viewState({}), ...extra });
    mountView();
    await openPlans();
    if (shown) {
      fireEvent.click(screen.getByText(/log in with chatgpt/i));
      expect(firstRun.startAuth).toHaveBeenCalledWith('chatgpt');
      return;
    }
    expect(screen.queryByText(/log in with chatgpt/i)).toBeNull();
    // Claude stays offered on a normal client, and OpenRouter stays offered behind "pay as you go".
    if (extra.openExternal !== false) {
      expect(screen.getByText(/log in with claude/i)).toBeTruthy();
      fireEvent.click(screen.getByText(/all options/i));
      fireEvent.click(await screen.findByText(/pay as you go/i));
      expect(screen.getByText(/log in with openrouter/i)).toBeTruthy();
    }
  });

  it('Retry is offered only when re-running the install is the right answer', async () => {
    const failed = (name: string, error: string) => INITIAL_PREREQUISITES.map((p) => (p.name === name ? { ...p, status: 'failed' as const, error } : { ...p, status: 'installed' as const }));
    const tryAgain = () => screen.queryByRole('button', { name: /try again/i });
    // A refused key (nothing broke): the message, no Retry, the sign-in choices still there.
    stubClaude({ state: viewState({ lastError: 'KEY-REFUSED-MESSAGE' }) });
    mountView();
    await waitFor(() => expect(screen.getByText('KEY-REFUSED-MESSAGE')).toBeTruthy());
    expect(tryAgain()).toBeNull();
    expect(screen.getByText(/already pay for/i)).toBeTruthy();
    cleanup();

    // A ChatGPT sign-in that timed out marks 'auth' failed: stopped, with Retry and the raw text behind Show details.
    stubClaude({ state: viewState({ prerequisites: failed('auth', 'Timed out'), lastError: 'RAW-TIMEOUT-TEXT' }) });
    mountView();
    await waitFor(() => expect(tryAgain()).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /show details/i }));
    expect(screen.getByText('RAW-TIMEOUT-TEXT')).toBeTruthy();
    cleanup();

    // No failed row and no other control (no disk space) keeps Retry — removing it would strand the person.
    stubClaude({ state: viewState({ currentStep: 'INSTALL_PREREQUISITES', lastError: 'Insufficient disk space' }) });
    mountView();
    await waitFor(() => expect(tryAgain()).toBeTruthy());
    cleanup();

    // A failed install names the tool, keeps Retry, and the progress bar steps aside.
    stubClaude({ state: viewState({ currentStep: 'INSTALL_PREREQUISITES', prerequisites: failed('node', 'network'), lastError: 'Could not download' }) });
    mountView();
    await waitFor(() => expect(tryAgain()).toBeTruthy());
    expect(screen.getByText(/node\.js/i)).toBeTruthy();
    expect(screen.queryByRole('progressbar')).toBeNull();
  });
});

// The card once read the wizard's saved notes (a bare {currentStep:'COMPLETE'} after the first launch) and said "Not set up yet"
// on a signed-in install; it now asks Claude Code itself.
describe('Settings: the Claude Code card reads the live sign-in', () => {
  afterEach(() => { cleanup(); delete (window as any).claude; });
  function stubSettings(status: unknown, firstRunReads?: { n: number }) {
    (window as any).claude = {
      native: { supported: true }, chatgpt: { supported: false }, // keeps the ChatGPT card (and its IPC) out of this test
      providers: { list: async () => [], catalog: async () => [], test: async () => ({ ok: true, message: '' }) },
      models: { installed: async () => [], curated: async () => [], onDownloadProgress: () => () => {} },
      engine: { status: async () => null, onInstallProgress: () => () => {}, onStatusChanged: () => () => {} },
      on: { statusData: () => () => {} }, off: () => {}, claudeCode: { status: async () => status },
      search: { list: async () => [] }, shell: { openExternal: () => {} },
    };
    if (firstRunReads) Object.defineProperty((window as any).claude, 'firstRun', { configurable: true, get() { firstRunReads.n++; return { getState: async () => ({ currentStep: 'COMPLETE' }) }; } });
  }
  /** What the card says for a given answer from Claude Code, once it has loaded. */
  async function cardText(status: unknown, reads?: { n: number }) {
    stubSettings(status, reads);
    const { container } = render(React.createElement(ClaudeCodeBlock, { onCloseParent: vi.fn() }));
    await waitFor(() => expect(container.textContent).not.toMatch(/checking/i));
    const text = container.textContent ?? '';
    cleanup();
    return text;
  }

  it('names the account for a signed-in plan, says "per token" for an API key, and gives every other answer its own line without claiming an account', async () => {
    const reads = { n: 0 };
    const signedIn = await cardText({ state: 'signed-in', email: 'destin@example.com', plan: 'max', apiKey: false }, reads);
    expect(signedIn).toContain('destin@example.com');
    expect(signedIn).toMatch(/max/i);
    expect(reads.n).toBe(0); // never reads the setup wizard's notes
    expect(await cardText({ state: 'signed-in', apiKey: true })).toMatch(/per token/i);

    const signedOut = await cardText({ state: 'signed-out' });
    const missing = await cardText({ state: 'not-installed' });
    const unknown = await cardText({ state: 'unknown' });
    // A surface that cannot answer the channel reads as unknown, never signed out (it would grey out every Claude model).
    expect(await cardText({ ok: false })).toBe(unknown);
    expect(new Set([signedOut, missing, unknown, signedIn]).size).toBe(4);
    for (const t of [signedOut, missing, unknown]) expect(t).not.toContain('destin@example.com');
  });
});

/** True once the stubbed first-run state has been asked for, so a "nothing seeded" check does not run before the view mounted. */
function firstRunAsked(): boolean {
  const fr = (window as any).claude?.firstRun;
  return !!fr && fr.getState.mock.calls.length > 0;
}
