// @vitest-environment jsdom
//
// Someone whose only plan is Antigravity: the launch check lets them in, the welcome screen offers Antigravity beside the other ways in
// (in the settings card's own states), and their new-chat forms open on it. The computer half of "what we last knew" is in agy-account.test.ts.
import React from 'react';
import { rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { FirstRunState } from '../src/shared/first-run-types';
import type { AgyAccountStatus } from '../src/shared/agy-account-types';

// WHY: the wizard saves its state under the home folder; never this machine's real one (same as first-run-chatgpt.test.ts).
vi.mock('os', async (importOriginal) => {
  const real = await importOriginal<typeof import('os')>();
  const home = (await import('path')).join(real.tmpdir(), `agy-welcome-home-${process.pid}`);
  return { ...real, default: { ...real, homedir: () => home }, homedir: () => home };
});
vi.mock('../src/main/logger', () => ({ log: vi.fn() }));
vi.mock('../src/main/analytics-service', () => ({ noteMilestone: vi.fn() }));
const online = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../src/main/network-check', () => ({ checkInternet: online }));
vi.mock('../src/main/prerequisite-installer', () => ({
  detectNode: vi.fn(), detectGit: vi.fn(), detectClaude: vi.fn(), detectAuth: vi.fn(), installNode: vi.fn(), installGit: vi.fn(), installClaude: vi.fn(),
  startOAuthLogin: vi.fn(), pollAuthStatus: vi.fn(), submitApiKey: vi.fn(), checkDiskSpace: vi.fn(),
}));

import { FirstRunManager, setupIsUsable, type AntigravitySignInAuth } from '../src/main/first-run';
import { findChannel } from '../src/main/ipc/channel-table';
import { bindFirstRunManager } from '../src/main/ipc/first-run';
import FirstRunView from '../src/renderer/components/FirstRunView';
import { BuddyNewSessionForm } from '../src/renderer/components/buddy/BuddyNewSessionForm';
import { PageCreateDialog, THEME_NEW_CHAT } from '../src/renderer/components/pages/PageCreateDialog';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';
import { formatAgyError } from '../src/shared/agy-errors';
import { defaultRuntime } from '../src/renderer/components/RuntimeBinding';
import { resetSignIn } from '../src/renderer/state/provider-sign-in-store';

vi.mock('../src/renderer/components/FolderSwitcher', () => ({
  default: ({ onChange }: { onChange: (path: string) => void }) => React.createElement('button', { onClick: () => onChange('/tmp/other') }, 'Other folder'),
}));

const HOME = join(tmpdir(), `agy-welcome-home-${process.pid}`);
const wipe = () => rmSync(HOME, { recursive: true, force: true });
// jsdom exposes no usable `localStorage` here (same as first-run-chatgpt.test.ts).
beforeAll(() => {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: {
    getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, removeItem: (k: string) => { store.delete(k); }, clear: () => { store.clear(); },
  } });
});
beforeEach(() => { wipe(); localStorage.clear(); online.mockResolvedValue(true); });
afterEach(() => { cleanup(); wipe(); delete (window as any).claude; });

describe('the launch check', () => {
  const io = (agy: boolean, claude = false) => ({
    isSignedIn: vi.fn(() => false), hasUsableProvider: vi.fn(async () => false),
    antigravitySignedInLastTime: vi.fn(async () => agy), detectAuth: vi.fn(async () => ({ installed: claude })),
  });
  it('signed in to Antigravity last time is enough, and no program is started to decide it', async () => {
    const deps = io(true);
    expect(await setupIsUsable(deps)).toBe(true);
    expect(deps.detectAuth).not.toHaveBeenCalled();
  });
  it('without it the other ways in still decide', async () => {
    expect(await setupIsUsable(io(false, true))).toBe(true);
    expect(await setupIsUsable(io(false, false))).toBe(false);
  });
});

describe('choosing Antigravity on the welcome screen (computer half)', () => {
  type End = Awaited<ReturnType<AntigravitySignInAuth['waitForSignIn']>>;
  const account = (state: AgyAccountStatus['state'], end: End = 'signed-in') => ({
    status: vi.fn(async (_refresh?: boolean): Promise<AgyAccountStatus> => ({ state })),
    signIn: vi.fn(async () => true), waitForSignIn: vi.fn(async () => end), cancelSignIn: vi.fn(async () => true),
  });
  const atAuth = () => { const m = new FirstRunManager(); m.forceStep('AUTHENTICATE'); return m; };

  it('already signed in: setup finishes and no browser opens', async () => {
    const m = atAuth(); const a = account('signed-in');
    await m.handleAntigravityLogin(a);
    expect(a.signIn).not.toHaveBeenCalled();
    expect(m.getState()).toMatchObject({ currentStep: 'COMPLETE', authMode: 'antigravity', authComplete: true });
  });
  it('not signed in: Google\'s page opens, and finishing there finishes setup', async () => {
    const m = atAuth(); const a = account('signed-out');
    await m.handleAntigravityLogin(a);
    expect(a.signIn).toHaveBeenCalledTimes(1);
    expect(m.getState()).toMatchObject({ currentStep: 'COMPLETE', authMode: 'antigravity' });
  });
  it.each([['cancelled', 'Sign-in was cancelled.'], [{ error: 'The sign-in timed out.' }, 'The sign-in timed out.']] as const)('%j puts the choices back with one line', async (end, line) => {
    const m = atAuth();
    await m.handleAntigravityLogin(account('signed-out', end as End));
    expect(m.getState()).toMatchObject({ currentStep: 'AUTHENTICATE', authMode: 'none', lastError: line });
  });
  it('a sign-in that could not start says Antigravity\'s own reason', async () => {
    const m = atAuth(); const a = account('not-installed');
    a.signIn.mockRejectedValue(new Error("Antigravity isn't installed on this computer, or can't be run."));
    await m.handleAntigravityLogin(a);
    expect(m.getState()).toMatchObject({ authMode: 'none', lastError: "Antigravity isn't installed on this computer, or can't be run." });
  });
  it('no internet: the browser stays closed and the screen says so', async () => {
    online.mockResolvedValue(false);
    const m = atAuth(); const a = account('signed-out');
    await m.handleAntigravityLogin(a);
    expect(a.signIn).not.toHaveBeenCalled();
    expect(m.getState()).toMatchObject({ authMode: 'none', lastErrorOffline: true });
  });
  it('Cancel goes back to the choices and ends the sign-in', async () => {
    const m = atAuth(); const a = account('signed-out');
    let answer!: (e: End) => void;
    a.waitForSignIn.mockImplementation(() => new Promise<End>((r) => { answer = r; }));
    const run = m.handleAntigravityLogin(a);
    await vi.waitFor(() => expect(a.waitForSignIn).toHaveBeenCalled());
    await m.cancelAuth();
    expect(a.cancelSignIn).toHaveBeenCalledTimes(1);
    answer('signed-in');
    await run;
    expect(m.getState()).toMatchObject({ currentStep: 'AUTHENTICATE', authMode: 'none' });
    expect(m.getState().lastError).toBeUndefined();
  });
  it('the button reaches this computer\'s own Antigravity account', async () => {
    const m = atAuth(); const a = account('signed-in');
    bindFirstRunManager({ getManager: () => m, getState: () => m.getState(), chatgptAuth: null });
    await findChannel('first-run:start-auth')!.handler({ mode: 'antigravity' }, { door: 'desktop', runtime: { agy: { account: a } } } as any);
    expect(m.getState().currentStep).toBe('COMPLETE');
  });
});

describe('the welcome screen', () => {
  function open(status: AgyAccountStatus | null, over: Partial<FirstRunState> = {}, install?: (o?: { noticeAccepted?: boolean }) => Promise<{ success: boolean; error?: string; notice?: 'required'; plugin?: boolean }>) {
    const firstRun = {
      getState: vi.fn(async () => ({ currentStep: 'AUTHENTICATE', prerequisites: [], overallProgress: 100, statusMessage: '', authMode: 'none', authComplete: false, ...over })),
      onStateChanged: vi.fn(() => () => {}), startAuth: vi.fn(), submitApiKey: vi.fn(), retry: vi.fn(), cancelAuth: vi.fn(),
    };
    const antigravity = { status: vi.fn(async () => status as AgyAccountStatus), install: vi.fn(install ?? (async () => ({ success: true }))) };
    const openExternal = vi.fn();
    (window as any).claude = { capabilities: { openExternal: true }, firstRun, off: vi.fn(), providers: { catalog: async () => [] }, shell: { openExternal }, ...(status ? { antigravity } : {}) };
    render(React.createElement(FirstRunView, { onComplete: vi.fn() }));
    return { firstRun, antigravity, openExternal };
  }
  const plans = async () => fireEvent.click((await screen.findByText('A plan you already pay for')).closest('button')!);

  it('not signed in: "Log in with Google Antigravity", beside the others', async () => {
    const { firstRun } = open({ state: 'signed-out' });
    await plans();
    expect(screen.getByText('Log in with Claude')).toBeTruthy();
    fireEvent.click(await screen.findByText('Log in with Google Antigravity'));
    expect(firstRun.startAuth).toHaveBeenCalledWith('antigravity');
  });
  it('already signed in: one press goes on', async () => {
    const { firstRun, antigravity } = open({ state: 'signed-in' });
    await plans();
    fireEvent.click(await screen.findByText('Use Antigravity'));
    expect(screen.getByText('Signed in with your Google account')).toBeTruthy();
    expect(firstRun.startAuth).toHaveBeenCalledWith('antigravity');
    expect(antigravity.status).toHaveBeenCalledWith({ refresh: true }); // what the launch check used may be old
  });
  it('not installed: one "Log in with Google Antigravity" button installs it here, says so meanwhile, then signs in, with no web page to visit', async () => {
    let finish!: (r: { success: boolean }) => void;
    const { firstRun, openExternal, antigravity } = open({ state: 'not-installed', installHere: true }, {}, () => new Promise((r) => { finish = r; }));
    await plans();
    fireEvent.click(await screen.findByText('Log in with Google Antigravity'));
    expect(screen.queryByText('YouCoded installs it from Google first, then you log in.')).toBeNull();
    expect(screen.queryByText('Install Antigravity')).toBeNull();
    expect(await screen.findByText('Installing Antigravity…')).toBeTruthy();
    expect(openExternal).not.toHaveBeenCalled();
    expect(firstRun.startAuth).not.toHaveBeenCalled();
    antigravity.status.mockResolvedValue({ state: 'signed-out', installHere: true });
    await act(async () => { finish({ success: true }); });
    await waitFor(() => expect(firstRun.startAuth).toHaveBeenCalledWith('antigravity'));
  });
  it("an install that failed keeps the choices, with the installer's own words", async () => {
    const { firstRun } = open({ state: 'not-installed', installHere: true }, {}, async () => ({ success: false, error: 'Fatal: Could not connect to the release server.' }));
    await plans();
    fireEvent.click(await screen.findByText('Log in with Google Antigravity'));
    expect(await screen.findByText("Antigravity couldn't be installed. Fatal: Could not connect to the release server.")).toBeTruthy();
    expect(firstRun.startAuth).not.toHaveBeenCalled();
  });
  it("where Google has no installer YouCoded can run, it opens Google's install page instead", async () => {
    const { firstRun, openExternal, antigravity } = open({ state: 'not-installed' });
    await plans();
    expect(await screen.findByText("Antigravity isn't installed, or can't be run. Install it from Google, then log in here.")).toBeTruthy();
    fireEvent.click(screen.getByText('Install Antigravity'));
    expect(openExternal).toHaveBeenCalledWith('https://antigravity.google/docs/getting-started#setup');
    expect(antigravity.install).not.toHaveBeenCalled();
    expect(firstRun.startAuth).not.toHaveBeenCalled();
  });
  it('still looks again when the window comes back (installed in a terminal meanwhile)', async () => {
    const { antigravity } = open({ state: 'not-installed' });
    await plans();
    await screen.findByText('Install Antigravity');
    antigravity.status.mockResolvedValue({ state: 'signed-out' });
    // WHY repeated until heard: the button is drawn a moment before the screen starts listening for the window coming back, and on a busy machine
    // a single early signal was lost (2026-12-21). It listens only while Antigravity is missing, so the repeats stop by themselves.
    const before = antigravity.status.mock.calls.length;
    await waitFor(() => { act(() => { window.dispatchEvent(new Event('focus')); }); expect(antigravity.status.mock.calls.length).toBeGreaterThan(before); });
    expect(await screen.findByText('Log in with Google Antigravity')).toBeTruthy();
  });
  it('is not offered where the app cannot run it', async () => {
    open(null);
    await plans();
    expect(screen.queryByText(/Antigravity/)).toBeNull();
  });
  it('waiting for the browser names Antigravity and can be cancelled', async () => {
    const { firstRun } = open({ state: 'signed-out', signingIn: true }, { authMode: 'antigravity' });
    expect(await screen.findByText(/please sign in to Antigravity\./)).toBeTruthy();
    fireEvent.click(screen.getByText('Cancel'));
    expect(firstRun.cancelAuth).toHaveBeenCalled();
  });
  it('setup finished through Antigravity: new chats open on it, with no other provider\'s model remembered', async () => {
    expect(defaultRuntime()).toBe('claude');
    open({ state: 'signed-in' }, { currentStep: 'COMPLETE', authMode: 'antigravity', authComplete: true });
    await waitFor(() => expect(defaultRuntime()).toBe('antigravity'));
    expect(localStorage.getItem('youcoded-last-binding')).toBeNull();
  });
});

describe('the shared new-chat form (the floating window, Create a page, Build a theme, Ask Your Assistant)', () => {
  const ROWS = [{ id: 'gemini-4-neon', providerId: 'antigravity', label: 'Gemini 4 Neon', agy: { status: 'ready', levels: [] } }];
  const bridge = (create = vi.fn(async (_args: unknown): Promise<unknown> => ({ id: 'new' }))) => {
    (window as any).claude = {
      capabilities: DESKTOP_WINDOW_CAPABILITIES, native: { supported: true }, session: { create }, defaults: { get: async () => ({ projectFolder: '/tmp/p' }) },
      providers: { catalog: async () => ROWS, list: async () => [] }, models: { onDownloadProgress: () => () => {} }, on: vi.fn(), off: vi.fn(),
    };
    return create;
  };
  const pressCreate = async () => { await act(async () => {}); fireEvent.click(screen.getByRole('button', { name: 'Create session' })); };

  it('opens on Antigravity where setup ended on it, and starts that chat, never a Claude Code one', async () => {
    localStorage.setItem('youcoded-runtime-default', 'antigravity');
    const create = bridge(); const onCreated = vi.fn();
    render(React.createElement(BuddyNewSessionForm, { onCreated, onCancel: vi.fn() }));
    expect(screen.queryByLabelText('Skip permissions')).toBeNull(); // Claude Code's own switch
    await pressCreate();
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('new', { id: 'new' }));
    expect(create.mock.calls[0]![0]).toMatchObject({ provider: 'antigravity', cwd: '/tmp/p', skipPermissions: false });
    expect((create.mock.calls[0]![0] as any).model).toBeUndefined(); // Antigravity's own default, not the Claude alias behind the form
  });

  it('offers its models beside the other choices on any install, and starts the one picked', async () => {
    const create = bridge();
    render(React.createElement(BuddyNewSessionForm, { onCreated: vi.fn(), onCancel: vi.fn() }));
    fireEvent.click(await screen.findByRole('button', { name: 'Model' }));
    fireEvent.click(await screen.findByRole('button', { name: /^Gemini 4 Neon/ }));
    await pressCreate();
    await waitFor(() => expect(create.mock.calls[0]?.[0]).toMatchObject({ provider: 'antigravity', model: 'gemini-4-neon' }));
  });

  it.each([
    ['Create a page', { title: 'Create a page', initialInput: '/page-builder ' }, '/tmp/p'],
    ['Build a new theme', THEME_NEW_CHAT, '/tmp/p'],
    ['Ask your assistant', { title: 'Ask your assistant', initialInput: 'Work through these comments', cwd: '/tmp/project' }, '/tmp/project'],
  ])('%s hands its waiting message and folder to the Antigravity chat', async (_name, request, cwd) => {
    localStorage.setItem('youcoded-runtime-default', 'antigravity');
    const create = bridge();
    render(React.createElement(PageCreateDialog, { request, onCreated: vi.fn(), onCancel: vi.fn(), onManageProjects: vi.fn() }));
    await pressCreate();
    await waitFor(() => expect(create.mock.calls[0]?.[0]).toMatchObject({ provider: 'antigravity', cwd, initialInput: request.initialInput }));
  });

  it('a start that fails says why in the same words as everywhere else, and can be tried again', async () => {
    localStorage.setItem('youcoded-runtime-default', 'antigravity');
    const create = bridge(vi.fn(async () => { throw new Error(formatAgyError('not-installed', 'x')); }));
    render(React.createElement(BuddyNewSessionForm, { onCreated: vi.fn(), onCancel: vi.fn() }));
    await pressCreate();
    expect(await screen.findByText(/Antigravity isn't installed on this computer/)).toBeTruthy();
    create.mockImplementation(async () => ({ id: 'second' }));
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
  });

  describe('nobody was signed in, and the sign-in is finished from the form', () => {
    const tick = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const press = async (name: string | RegExp) => { fireEvent.click(screen.getByRole('button', { name })); await tick(); };
    afterEach(() => { cleanup(); resetSignIn('antigravity'); vi.useRealTimers(); });

    /** Create is refused, the browser page opens, `meanwhile` happens, the sign-in finishes; answers with every chat asked for. */
    const signInAfter = async (meanwhile: () => Promise<void>) => {
      localStorage.setItem('youcoded-runtime-default', 'antigravity');
      const create = bridge(vi.fn(async () => { throw new Error(formatAgyError('auth-required', 'x')); }));
      let status: AgyAccountStatus = { state: 'signed-out', signingIn: true };
      Object.assign((window as any).claude, { network: { check: async () => ({ online: true }) }, antigravity: { status: async () => status, signIn: async () => true } });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      render(React.createElement(BuddyNewSessionForm, { onCreated: vi.fn(), onCancel: vi.fn() }));
      await tick();
      await press('Create session');
      create.mockImplementation(async () => ({ id: 'second' }));
      await press('Sign in with Google');
      await meanwhile();
      status = { state: 'signed-in' };
      await tick(1600);
      return create.mock.calls.map(([args]) => args as any);
    };

    it('starts the chat that was asked for', async () => {
      const asked = await signInAfter(async () => {});
      expect(asked).toHaveLength(2);
      expect(asked[1]).toEqual(asked[0]);
    });

    it.each([
      ['a Claude model', async () => { await press('Model'); await press(/^Sonnet/); }, { provider: 'claude', model: 'sonnet' }],
      ['another Antigravity model', async () => { await press('Model'); await press(/^Gemini 4 Neon/); }, { provider: 'antigravity', model: 'gemini-4-neon' }],
      ['another folder', async () => { await press('Other folder'); }, { provider: 'antigravity', cwd: '/tmp/other' }],
    ])('%s was picked meanwhile: it starts nothing, and the form is ready for Create', async (_what, change, now) => {
      expect(await signInAfter(change)).toHaveLength(1);
      expect(screen.queryByText(/Browser opened|needs you to sign in/)).toBeNull();
      await press('Create session');
      expect((window.claude.session.create as any).mock.calls[1][0]).toMatchObject(now);
    });
  });
});
