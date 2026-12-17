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
import { defaultRuntime } from '../src/renderer/components/RuntimeBinding';
import { AGY_INSTALL_PAGE } from '../src/renderer/utils/agy-error-copy';

vi.mock('../src/renderer/components/FolderSwitcher', () => ({ default: () => null }));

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
  function open(status: AgyAccountStatus | null, over: Partial<FirstRunState> = {}) {
    const firstRun = {
      getState: vi.fn(async () => ({ currentStep: 'AUTHENTICATE', prerequisites: [], overallProgress: 100, statusMessage: '', authMode: 'none', authComplete: false, ...over })),
      onStateChanged: vi.fn(() => () => {}), startAuth: vi.fn(), submitApiKey: vi.fn(), retry: vi.fn(), cancelAuth: vi.fn(),
    };
    const antigravity = { status: vi.fn(async () => status as AgyAccountStatus) };
    const openExternal = vi.fn();
    (window as any).claude = { capabilities: { openExternal: true }, firstRun, off: vi.fn(), providers: { catalog: async () => [] }, shell: { openExternal }, ...(status ? { antigravity } : {}) };
    render(React.createElement(FirstRunView, { onComplete: vi.fn() }));
    return { firstRun, antigravity, openExternal };
  }
  const plans = async () => fireEvent.click((await screen.findByText('A plan you already pay for')).closest('button')!);

  it('not signed in: "Log in with Antigravity", beside the others', async () => {
    const { firstRun } = open({ state: 'signed-out' });
    await plans();
    expect(screen.getByText('Log in with Claude')).toBeTruthy();
    fireEvent.click(await screen.findByText('Log in with Antigravity'));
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
  it('not installed: says so and opens Google\'s install page, then looks again when the window comes back', async () => {
    const { firstRun, openExternal, antigravity } = open({ state: 'not-installed' });
    await plans();
    expect(await screen.findByText("Antigravity isn't installed, or can't be run. Install it from Google, then log in here.")).toBeTruthy();
    fireEvent.click(screen.getByText('Install Antigravity'));
    expect(openExternal).toHaveBeenCalledWith(AGY_INSTALL_PAGE);
    expect(firstRun.startAuth).not.toHaveBeenCalled();
    antigravity.status.mockResolvedValue({ state: 'signed-out' });
    act(() => { window.dispatchEvent(new Event('focus')); });
    expect(await screen.findByText('Log in with Antigravity')).toBeTruthy();
  });
  it('is not offered where the app cannot run it', async () => {
    open(null);
    await plans();
    expect(screen.queryByText(/Antigravity/)).toBeNull();
  });
  it('waiting for the browser names Antigravity and can be cancelled', async () => {
    const { firstRun } = open({ state: 'signed-out', signingIn: true }, { authMode: 'antigravity' });
    expect(await screen.findByText(/Finish signing in to Antigravity there/)).toBeTruthy();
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

describe('the small floating window on an install set up on Antigravity', () => {
  it('never starts a Claude Code chat nobody chose: Create waits for a pick', async () => {
    localStorage.setItem('youcoded-runtime-default', 'antigravity');
    const create = vi.fn();
    (window as any).claude = {
      native: { supported: true }, session: { create }, defaults: { get: async () => ({ projectFolder: '/tmp/p' }) },
      providers: { catalog: async () => [], list: async () => [] }, on: vi.fn(), off: vi.fn(),
    };
    await act(async () => { render(React.createElement(BuddyNewSessionForm, { onCreated: vi.fn(), onCancel: vi.fn() })); });
    const button = screen.getByRole('button', { name: /^Create/ }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(create).not.toHaveBeenCalled();
  });
});
