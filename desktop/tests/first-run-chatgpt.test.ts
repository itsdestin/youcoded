// @vitest-environment jsdom
//
// Pins the first-run wizard's "Log in with ChatGPT" half (design
// docs/archive/specs/2026-09-05-chatgpt-signin-backend-design.md §5, §8):
//
//   - FirstRunManager.handleChatGptLogin: the waiting line, then every outcome
//     of the browser round-trip — signed-in finishes setup exactly like the
//     Claude path; timed-out / cancelled / { error } put the buttons back with
//     one accurate line; a THROW from signIn() (port 1455 held, no keychain) is
//     folded into lastError verbatim (review R3-3 — both IPC handlers swallow
//     throws, so without this the button would silently do nothing).
//   - handleOpenRouterLogin: the OpenRouter button signs in through the browser
//     and finishes setup on OpenRouter; every other outcome puts the buttons back.
//   - FirstRunView's completion path: a ChatGPT-only install remembers 'native'
//     as its runtime default and seeds the model picker with the plan's first
//     model only when the catalog already has one (review R2-12) — and never
//     blocks the hand-off to the app on the catalog.
//   - The ChatGPT button vanishes under the kill switch (chatgpt.supported).
//   - setupIsUsable: the launch-time "can this install start a session?" test
//     that main.ts asks on every launch after setup. It used to live inline in
//     main.ts where nothing could reach it; reverting it to the Claude-only
//     question would lock a ChatGPT-only install out of its own app on EVERY
//     launch, and this branch removed the Skip link, so there is no way out.
//   - markSetupCompleted: forcing the wizard back to AUTHENTICATE must not
//     demote an established install to "brand new machine" on the next launch.
//   - The wizard's state folder honours YOUCODED_TOOLKIT_STATE_DIR, so a dev
//     instance cannot overwrite the installed app's setup state.
//   - Settings' Claude Code row does not claim a Claude account after a
//     ChatGPT-only first run.
import React from 'react';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll } from 'vitest';
import { render, screen, cleanup, waitFor, act, fireEvent } from '@testing-library/react';
import type { FirstRunState } from '../src/shared/first-run-types';
import { INITIAL_PREREQUISITES } from '../src/shared/first-run-types';

// FirstRunManager persists its state under ~/.claude/toolkit-state at every
// transition. Point homedir at a scratch directory so the test never reads or
// writes the real wizard state on this machine. The path is computed inside
// the factory (vi.mock is hoisted above every top-level const).
vi.mock('os', async (importOriginal) => {
  const real = await importOriginal<typeof import('os')>();
  const pathMod = await import('path');
  const home = pathMod.join(real.tmpdir(), `first-run-chatgpt-test-home-${process.pid}`);
  return { ...real, default: { ...real, homedir: () => home }, homedir: () => home };
});
vi.mock('../src/main/logger', () => ({ log: vi.fn() }));
// The setup staircase's one-time reports: captured so the "fixed word only" block below can read them.
const noteMilestone = vi.hoisted(() => vi.fn());
vi.mock('../src/main/analytics-service', () => ({ noteMilestone }));
// Card #236: every sign-in asks the app's own online check first; these files test what happens AFTER it says yes.
vi.mock('../src/main/network-check', () => ({ checkInternet: vi.fn(async () => true) }));
// prerequisite-installer imports 'electron'; nothing in it is exercised here.
vi.mock('../src/main/prerequisite-installer', () => ({
  detectNode: vi.fn(), detectGit: vi.fn(), detectClaude: vi.fn(), detectAuth: vi.fn(),
  installNode: vi.fn(), installGit: vi.fn(), installClaude: vi.fn(),
  startOAuthLogin: vi.fn(), pollAuthStatus: vi.fn(), submitApiKey: vi.fn(),
  checkDiskSpace: vi.fn(),
}));

import {
  FirstRunManager, CHATGPT_FIRST_RUN_TIMEOUT_MS, markSetupCompleted, setupIsUsable, flushFirstRunWrites,
} from '../src/main/first-run';
import type { ChatGptSignInAuth } from '../src/main/first-run';
import FirstRunView from '../src/renderer/components/FirstRunView';
import { ClaudeCodeBlock } from '../src/renderer/components/ModelProvidersPopup';

const SCRATCH_HOME = join(tmpdir(), `first-run-chatgpt-test-home-${process.pid}`);

// The two sentences ChatGptAuth.signIn() throws (chatgpt-auth.ts), copied so
// this file need not load the account machine (it imports 'electron').
const PORT_HELD =
  'Port 1455 is already in use on this computer, so YouCoded cannot receive the sign-in. ' +
  'Close the other program using it (often the Codex CLI) and try again.';
const NO_KEYCHAIN =
  'Secure key storage is not available on this system, so YouCoded cannot save API keys. (Your OS keychain/libsecret is required.)';

type Outcome = Awaited<ReturnType<ChatGptSignInAuth['waitForSignIn']>>;

/** A two-method stand-in for ChatGptAuth. `signIn` resolves true unless told
 *  to throw; `waitForSignIn` answers the scripted outcome. */
function fakeAuth(outcome: Outcome, opts: { throwOnSignIn?: string } = {}) {
  const signIn = vi.fn(async (_o?: { timeoutMs?: number }) => {
    if (opts.throwOnSignIn) throw new Error(opts.throwOnSignIn);
    return true;
  });
  const waitForSignIn = vi.fn(async () => outcome);
  // A token-shaped method the wizard must never reach for.
  const accessToken = vi.fn(async () => 'sk-secret-never-read');
  const cancelSignIn = vi.fn(async () => true);
  return { signIn, waitForSignIn, accessToken, cancelSignIn };
}

function managerAtAuth(): FirstRunManager {
  const m = new FirstRunManager();
  m.forceStep('AUTHENTICATE');
  return m;
}

function authPrereq(m: FirstRunManager) {
  return m.getState().prerequisites.find((p) => p.name === 'auth')!;
}

beforeEach(() => { rmSync(SCRATCH_HOME, { recursive: true, force: true }); });
afterEach(() => { rmSync(SCRATCH_HOME, { recursive: true, force: true }); });

describe('FirstRunManager — a stale key error', () => {
  it('does not stay on screen once ChatGPT sign-in starts', async () => {
    const m = managerAtAuth();
    (m as any).updateState({ lastError: "Couldn't verify the key: The API key was rejected - check it and try again." });
    let during: string | undefined = 'unset';
    const auth = fakeAuth('signed-in');
    auth.signIn.mockImplementation(async () => { during = m.getState().lastError; return true; });
    await m.handleChatGptLogin(auth);
    expect(during).toBeUndefined();
  });
});

describe('FirstRunManager — sign-in with no internet', () => {
  const OFFLINE = 'No internet connection. Connect, then try again.';

  it('all three sign-ins stop before opening anything and put the buttons back with the amber no-internet line', async () => {
    for (const run of [
      (m: FirstRunManager, auth: ReturnType<typeof fakeAuth>) => m.handleChatGptLogin(auth),
      (m: FirstRunManager, auth: ReturnType<typeof fakeAuth>) => m.handleOpenRouterLogin(auth as any),
      (m: FirstRunManager) => m.handleOAuthLogin(),
    ]) {
      const m = managerAtAuth();
      m.checkInternet = async () => false;
      const auth = fakeAuth('signed-in');
      await run(m, auth);
      const s = m.getState();
      expect(s.lastError).toBe(OFFLINE);
      expect(s.lastErrorOffline).toBe(true);
      expect(s.authMode).toBe('none');
      expect(authPrereq(m).status).toBe('waiting');
      expect(auth.signIn).not.toHaveBeenCalled(); // no browser, no port
    }
  });

  it('shows the waiting screen while the check runs, and a Cancel pressed meanwhile wins over the slow answer', async () => {
    const m = managerAtAuth();
    let answer: (online: boolean) => void = () => {};
    let during: FirstRunState | null = null;
    m.checkInternet = () => new Promise<boolean>((r) => { during = JSON.parse(JSON.stringify(m.getState())); answer = r; });
    const auth = fakeAuth('signed-in');
    const run = m.handleChatGptLogin(auth);
    await vi.waitFor(() => expect(during).not.toBeNull());
    expect(during!.authMode).toBe('chatgpt'); // not a blank screen
    await m.cancelAuth();
    answer(false); // the slow check finally says offline
    await run;
    expect(m.getState()).toMatchObject({ authMode: 'none', lastError: undefined }); // the buttons Cancel put back, no amber line
    expect(auth.signIn).not.toHaveBeenCalled();
  });

  it('the amber flag goes away as soon as anything else sets or clears the error', async () => {
    const m = managerAtAuth();
    m.checkInternet = async () => false;
    await m.handleChatGptLogin(fakeAuth('signed-in'));
    expect(m.getState().lastErrorOffline).toBe(true);
    m.checkInternet = async () => true;
    await m.handleChatGptLogin(fakeAuth('timed-out')); // a different failure replaces the line
    expect(m.getState()).toMatchObject({ lastError: 'Sign-in timed out. Try again?', lastErrorOffline: undefined });
  });
});

describe('FirstRunManager.handleChatGptLogin', () => {
  it('shows the waiting line and marks auth in progress before the browser opens, with the 5-minute window', async () => {
    const m = managerAtAuth();
    let seen: FirstRunState | null = null;
    const auth = fakeAuth('cancelled');
    // Deep copy: getState() is a shallow copy whose prerequisites array is the
    // live one, and the outcome that follows mutates it.
    auth.signIn.mockImplementation(async () => { seen = JSON.parse(JSON.stringify(m.getState())); return true; });

    await m.handleChatGptLogin(auth);

    expect(seen).not.toBeNull();
    expect(seen!.authMode).toBe('chatgpt');
    expect(seen!.statusMessage).toBe('Waiting for you to sign in…');
    expect(seen!.prerequisites.find((p) => p.name === 'auth')!.status).toBe('installing');
    expect(auth.signIn).toHaveBeenCalledWith({ timeoutMs: 300_000 });
    expect(CHATGPT_FIRST_RUN_TIMEOUT_MS).toBe(300_000);
    // The scratch home really is where state went — not Destin's ~/.claude.
    await flushFirstRunWrites();
    expect(existsSync(join(SCRATCH_HOME, '.claude', 'toolkit-state', 'first-run-state.json'))).toBe(true);
  });

  it("signed-in → auth installed, launch-wizard emitted, COMPLETE, and authMode stays 'chatgpt' for the renderer", async () => {
    const m = managerAtAuth();
    const launched = vi.fn();
    m.on('launch-wizard', launched);
    const auth = fakeAuth('signed-in');
    // A failed first attempt leaves a red line on screen; the sign-in that
    // then works must take it away with it (fix 7).
    await m.handleOpenRouterLogin({ signIn: async () => true, waitForSignIn: async () => 'timed-out', cancelSignIn: async () => true });
    expect(m.getState().lastError).toBe('Sign-in timed out. Try again?');

    await m.handleChatGptLogin(auth);

    const s = m.getState();
    expect(s.authComplete).toBe(true);
    expect(authPrereq(m).status).toBe('installed');
    expect(s.currentStep).toBe('COMPLETE');
    expect(s.authMode).toBe('chatgpt');
    expect(s.lastError).toBeUndefined();
    expect(launched).toHaveBeenCalledTimes(1);
    expect(auth.waitForSignIn).toHaveBeenCalledTimes(1);
    // Never a token: the wizard neither asks for one nor stores one.
    expect(auth.accessToken).not.toHaveBeenCalled();
    expect(JSON.stringify(s)).not.toContain('sk-secret');
  });

  it("timed-out → authMode 'none', 'Sign-in timed out. Try again?', auth failed, still on AUTHENTICATE", async () => {
    const m = managerAtAuth();
    await m.handleChatGptLogin(fakeAuth('timed-out'));
    const s = m.getState();
    expect(s.authMode).toBe('none');
    expect(s.lastError).toBe('Sign-in timed out. Try again?');
    expect(s.authComplete).toBe(false);
    expect(s.currentStep).toBe('AUTHENTICATE');
    expect(authPrereq(m).status).toBe('failed');
  });

  it("cancelled → 'Sign-in was cancelled.'", async () => {
    const m = managerAtAuth();
    await m.handleChatGptLogin(fakeAuth('cancelled'));
    const s = m.getState();
    expect(s.authMode).toBe('none');
    expect(s.lastError).toBe('Sign-in was cancelled.');
    expect(authPrereq(m).status).toBe('failed');
  });

  it('{ error } → that text, verbatim', async () => {
    const m = managerAtAuth();
    const text = 'YouCoded could not save the sign-in: the keychain vanished mid-flow';
    await m.handleChatGptLogin(fakeAuth({ error: text }));
    const s = m.getState();
    expect(s.authMode).toBe('none');
    expect(s.lastError).toBe(text);
    expect(authPrereq(m).status).toBe('failed');
    expect(authPrereq(m).error).toBe(text);
  });

  it('a throw from signIn() (port 1455 held) → lastError is the thrown sentence verbatim and the wait never starts', async () => {
    const m = managerAtAuth();
    const auth = fakeAuth('signed-in', { throwOnSignIn: PORT_HELD });
    await expect(m.handleChatGptLogin(auth)).resolves.toBeUndefined();
    const s = m.getState();
    expect(s.authMode).toBe('none');
    expect(s.lastError).toBe(PORT_HELD);
    expect(s.authComplete).toBe(false);
    expect(authPrereq(m).status).toBe('failed');
    expect(auth.waitForSignIn).not.toHaveBeenCalled();
  });

  it('a throw from signIn() (no keychain) → the store\'s own sentence, verbatim', async () => {
    const m = managerAtAuth();
    await m.handleChatGptLogin(fakeAuth('signed-in', { throwOnSignIn: NO_KEYCHAIN }));
    expect(m.getState().lastError).toBe(NO_KEYCHAIN);
    expect(m.getState().authMode).toBe('none');
  });
});

// Sign in with OpenRouter (2026-09-18) — replaced the "coming in a later
// update" line the button used to answer with.
describe('FirstRunManager.handleOpenRouterLogin', () => {
  const auth = (outcome: Awaited<ReturnType<Parameters<FirstRunManager['handleOpenRouterLogin']>[0]['waitForSignIn']>>, throwOnSignIn?: string) => ({
    signIn: vi.fn(async (_o?: { timeoutMs?: number }) => { if (throwOnSignIn) throw new Error(throwOnSignIn); return true; }),
    waitForSignIn: vi.fn(async () => outcome),
    cancelSignIn: vi.fn(async () => true),
  });

  it('signed-in finishes setup on OpenRouter, with the 5-minute window', async () => {
    const m = managerAtAuth();
    const a = auth('signed-in');
    await m.handleOpenRouterLogin(a);
    expect(a.signIn).toHaveBeenCalledWith({ timeoutMs: 300_000 });
    const s = m.getState();
    expect(s.currentStep).toBe('COMPLETE');
    expect(s.authMode).toBe('openrouter');
    expect(s.setupProvider).toBe('openrouter');
  });

  it.each([
    ['timed-out', 'Sign-in timed out. Try again?'],
    ['cancelled', 'Sign-in was cancelled.'],
    [{ error: "OpenRouter didn't accept the sign-in. Try again." }, "OpenRouter didn't accept the sign-in. Try again."],
  ] as const)('%s puts the buttons back with one line and no failed row', async (outcome, line) => {
    const m = managerAtAuth();
    await m.handleOpenRouterLogin(auth(outcome as any));
    const s = m.getState();
    expect(s.lastError).toBe(line);
    expect(s.authMode).toBe('none');
    expect(s.currentStep).toBe('AUTHENTICATE');
    expect(authPrereq(m).status).not.toBe('failed');
  });

  it("a sign-in that can't start shows its own sentence", async () => {
    const m = managerAtAuth();
    await m.handleOpenRouterLogin(auth('cancelled', "YouCoded couldn't open your browser for the sign-in."));
    expect(m.getState().lastError).toBe("YouCoded couldn't open your browser for the sign-in.");
  });
});

// Every way setup can go wrong or be abandoned reports ONE fixed word, never the error text (which can hold a key,
// a path or a user name). Before 2026-11-25 these left an install looking like it had simply stopped.
describe('FirstRunManager — setup problems are reported by a fixed word only', () => {
  const sent = () => noteMilestone.mock.calls.map((c) => c[0] as string).filter((n) => n.startsWith('setup_failed_'));
  const SECRET = 'sk-or-v1-SECRET /home/someone';
  const deps = (check: { ok: boolean; verdict?: string; message: string }) => ({
    providers: {
      list: vi.fn(async () => []), upsert: vi.fn(async () => 'p1'), setKey: vi.fn(async () => {}),
      remove: vi.fn(async () => {}), testConnection: vi.fn(async () => check),
    },
  }) as any;
  beforeEach(() => noteMilestone.mockClear());

  it('no internet at sign-in → internet', async () => {
    const m = managerAtAuth(); m.checkInternet = async () => false;
    await m.handleOpenRouterLogin(fakeAuth('signed-in') as any);
    expect(sent()).toEqual(['setup_failed_internet']);
  });
  it('a refused key → keyrejected, and the key itself is never sent', async () => {
    const m = managerAtAuth();
    await m.handleNativeApiKey(SECRET, 'openrouter', deps({ ok: false, verdict: 'rejected', message: `refused ${SECRET}` }));
    expect(sent()).toEqual(['setup_failed_keyrejected']);
  });
  it('an OpenRouter sign-in that errors → openroutererror; one the person cancels → cancelled', async () => {
    const m = managerAtAuth();
    await m.handleOpenRouterLogin(fakeAuth({ error: SECRET }) as any);
    await m.handleOpenRouterLogin(fakeAuth('cancelled') as any);
    expect(sent()).toEqual(['setup_failed_openroutererror', 'setup_failed_cancelled']);
  });
  it("the wait screen's Cancel → cancelled", async () => {
    const m = managerAtAuth();
    let answer!: (o: Outcome) => void;
    const a = { signIn: vi.fn(async () => true), waitForSignIn: vi.fn(() => new Promise<Outcome>((r) => (answer = r))), cancelSignIn: vi.fn(async () => { answer('cancelled'); return true; }) };
    const run = m.handleChatGptLogin(a);
    await vi.waitFor(() => expect(a.waitForSignIn).toHaveBeenCalled());
    await m.cancelAuth(); await run;
    expect(sent()).toEqual(['setup_failed_cancelled']);
  });
  it('a local app that does not answer → localnoanswer', async () => {
    const m = managerAtAuth();
    await m.handleConnectLocalApp('http://127.0.0.1:1234', 'LM Studio', deps({ ok: false, message: 'no answer' }));
    expect(sent()).toEqual(['setup_failed_localnoanswer']);
  });
  // Card #374: which sign-in went wrong, and how — still fixed words only.
  it('a key that cannot be checked → keycheckfailed; a sign-in that times out names its service', async () => {
    const m = managerAtAuth();
    await m.handleNativeApiKey(SECRET, 'openrouter', deps({ ok: false, verdict: 'error', message: SECRET }));
    await m.handleOpenRouterLogin(fakeAuth('timed-out') as any);
    await m.handleChatGptLogin(fakeAuth('timed-out') as any);
    expect(sent()).toEqual(['setup_failed_keycheckfailed', 'setup_failed_openroutertimeout', 'setup_failed_chatgpttimeout', 'setup_failed_auth']);
  });
  it('the way in the person picks is noted by a fixed word', async () => {
    const m = managerAtAuth();
    await m.handleOpenRouterLogin(fakeAuth('signed-in') as any);
    const chose = noteMilestone.mock.calls.map((c) => c[0] as string).filter((n) => n.startsWith('setup_chose_'));
    expect(chose).toEqual(['setup_chose_openrouter']);
  });
  // The four Antigravity words (card #374): a rename of the step name or the word template would change or drop them silently.
  it('Antigravity: its way in is setup_chose_antigravity, and its failures name it (start, timeout, error)', async () => {
    const agy = (outcome: Outcome, opts: { throwOnSignIn?: string } = {}) => ({ ...fakeAuth(outcome, opts), status: vi.fn(async () => ({ state: 'signed-out' as const })) });
    const m = managerAtAuth();
    await m.handleAntigravityLogin(agy('signed-in', { throwOnSignIn: 'could not open the page' }) as any);
    await m.handleAntigravityLogin(agy('timed-out') as any);
    await m.handleAntigravityLogin(agy({ error: 'agy exited' } as any) as any);
    const chose = noteMilestone.mock.calls.map((c) => c[0] as string).filter((n) => n.startsWith('setup_chose_'));
    expect([...new Set(chose)]).toEqual(['setup_chose_antigravity']);
    expect(sent()).toEqual(['setup_failed_antigravitystart', 'setup_failed_antigravitytimeout', 'setup_failed_antigravityerror']);
  });
  it('too little free space → disk', async () => {
    const { checkDiskSpace } = await import('../src/main/prerequisite-installer');
    vi.mocked(checkDiskSpace).mockReturnValueOnce({ sufficient: false, availableMB: 120 } as any);
    await new FirstRunManager().run();
    expect(sent()).toEqual(['setup_failed_disk']);
  });
});

// ---------------------------------------------------------------------------
// setupIsUsable — the launch-time lock-out test (main.ts calls this on every
// launch after setup). Answering `false` puts the user back on the sign-in
// screen, and this branch removed the Skip link, so `false` means locked out.
// ---------------------------------------------------------------------------

// The wait screen's Cancel (Destin, 2026-10-03 VM test: "no way to go back/cancel once i click
// log in with openrouter"). Cancelling returns to the choices with no error, stops the browser
// round, and a late answer from the cancelled round changes nothing.
describe('FirstRunManager.cancelAuth', () => {
  function pending() {
    let answer!: (o: Outcome) => void;
    const waitForSignIn = vi.fn(() => new Promise<Outcome>((r) => (answer = r)));
    const cancelSignIn = vi.fn(async () => { answer('cancelled'); return true; });
    return { signIn: vi.fn(async () => true), waitForSignIn, cancelSignIn, answer: (o: Outcome) => answer(o) };
  }

  it.each(['openrouter', 'chatgpt'] as const)('%s: Cancel puts the sign-in choices back with no error line', async (mode) => {
    const m = managerAtAuth();
    const a = pending();
    const run = mode === 'openrouter' ? m.handleOpenRouterLogin(a) : m.handleChatGptLogin(a);
    await vi.waitFor(() => expect(a.waitForSignIn).toHaveBeenCalled());
    expect(m.getState().authMode).toBe(mode);
    await m.cancelAuth();
    await run;
    expect(a.cancelSignIn).toHaveBeenCalledTimes(1);
    const s = m.getState();
    expect(s.authMode).toBe('none');
    expect(s.lastError).toBeUndefined();
    expect(s.currentStep).toBe('AUTHENTICATE');
    expect(authPrereq(m).status).toBe('waiting');
  });

  it('a sign-in that completes after Cancel does not finish setup', async () => {
    const m = managerAtAuth();
    const a = pending();
    a.cancelSignIn.mockImplementation(async () => true); // the browser answers anyway
    const run = m.handleOpenRouterLogin(a);
    await vi.waitFor(() => expect(a.waitForSignIn).toHaveBeenCalled());
    await m.cancelAuth();
    a.answer('signed-in');
    await run;
    expect(m.getState().currentStep).toBe('AUTHENTICATE');
    expect(m.getState().authMode).toBe('none');
  });

  it('does nothing when no sign-in is waiting', async () => {
    const m = managerAtAuth();
    await m.cancelAuth();
    expect(m.getState().authMode).toBe('none');
  });
});

describe('setupIsUsable', () => {
  /** The three inputs, each defaulting to "no". */
  function io(over: Partial<{ signedIn: boolean; ready: boolean; claude: boolean }> = {}) {
    return {
      isSignedIn: vi.fn(() => over.signedIn === true),
      hasUsableProvider: vi.fn(async () => over.ready === true),
      antigravitySignedInLastTime: vi.fn(async () => false),
      detectAuth: vi.fn(async () => ({ installed: over.claude === true })),
    };
  }

  it('a ChatGPT-only install is usable — even with the Claude CLI not logged in, and without spawning it', async () => {
    const deps = io({ signedIn: true });
    expect(await setupIsUsable(deps)).toBe(true);
    // The `claude auth status` subprocess is the expensive one; a signed-in
    // ChatGPT account must never pay for it on launch.
    expect(deps.hasUsableProvider).not.toHaveBeenCalled();
    expect(deps.detectAuth).not.toHaveBeenCalled();
  });

  it('an install running on another provider (an OpenRouter key, a local model) is usable', async () => {
    const deps = io({ ready: true });
    expect(await setupIsUsable(deps)).toBe(true);
    expect(deps.detectAuth).not.toHaveBeenCalled();
  });

  it('a Claude install with no ChatGPT and no other provider is usable', async () => {
    const deps = io({ claude: true });
    expect(await setupIsUsable(deps)).toBe(true);
    expect(deps.detectAuth).toHaveBeenCalledTimes(1);
  });

  it('nothing signed in anywhere → not usable, which is what sends the user to the sign-in screen', async () => {
    const deps = io();
    expect(await setupIsUsable(deps)).toBe(false);
    expect(deps.isSignedIn).toHaveBeenCalledTimes(1);
    expect(deps.hasUsableProvider).toHaveBeenCalledTimes(1);
    expect(deps.detectAuth).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// markSetupCompleted — forcing the wizard back to AUTHENTICATE must not turn
// an install that has worked for months into a "brand new machine".
// ---------------------------------------------------------------------------

describe('markSetupCompleted and isFirstRun', () => {
  // WHY changed (backup fixes 2026-11-18): reaching COMPLETE now records setup_completed itself, so the
  // launch-time "sign in again" nudge can no longer demote a finished install back into the wizard
  // (this used to rely on one caller remembering to call markSetupCompleted first).
  it('reaching COMPLETE keeps the next launch out of the wizard even after forceStep', async () => {
    const m = new FirstRunManager();
    m.skip(); // reaches COMPLETE, which is what a finished setup looks like
    await flushFirstRunWrites();
    expect(FirstRunManager.isFirstRun()).toBe(false);

    m.forceStep('AUTHENTICATE'); // the launch-time "sign in again" nudge
    await flushFirstRunWrites();
    expect(FirstRunManager.isFirstRun()).toBe(false);
  });

  it('marking setup completed first keeps the next launch out of the wizard', async () => {
    const m = new FirstRunManager();
    m.skip();
    await markSetupCompleted();
    m.forceStep('AUTHENTICATE');
    await flushFirstRunWrites();
    expect(FirstRunManager.isFirstRun()).toBe(false);
  });

  it('merges into an existing config rather than replacing it', async () => {
    const configPath = join(SCRATCH_HOME, '.claude', 'toolkit-state', 'config.json');
    mkdirSync(join(SCRATCH_HOME, '.claude', 'toolkit-state'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ something_else: 'kept' }));
    await markSetupCompleted();
    expect(JSON.parse(readFileSync(configPath, 'utf8'))).toEqual({
      something_else: 'kept', setup_completed: true,
    });
  });
});

// ---------------------------------------------------------------------------
// Where the wizard's state file lives. `scripts/run-dev.sh` shifts Electron's
// userData but cannot shift HOME, so without this override a dev instance
// walking the setup wizard overwrites the INSTALLED app's setup state — and
// Destin's real app opens on the setup wizard at its next launch.
// ---------------------------------------------------------------------------

describe('YOUCODED_TOOLKIT_STATE_DIR', () => {
  const ENV_DIR = join(tmpdir(), `first-run-state-dir-${process.pid}`);
  afterEach(() => {
    delete process.env.YOUCODED_TOOLKIT_STATE_DIR;
    rmSync(ENV_DIR, { recursive: true, force: true });
    vi.resetModules();
  });

  it('writes to the folder the env var names, and nothing under ~/.claude', async () => {
    process.env.YOUCODED_TOOLKIT_STATE_DIR = ENV_DIR;
    vi.resetModules();
    const mod = await import('../src/main/first-run');
    const m = new mod.FirstRunManager();
    m.forceStep('AUTHENTICATE');
    await mod.markSetupCompleted();
    await mod.flushFirstRunWrites();

    expect(existsSync(join(ENV_DIR, 'first-run-state.json'))).toBe(true);
    expect(existsSync(join(ENV_DIR, 'config.json'))).toBe(true);
    expect(existsSync(join(SCRATCH_HOME, '.claude', 'toolkit-state'))).toBe(false);
  });

  it('defaults to ~/.claude/toolkit-state when the env var is unset — existing installs move nothing', async () => {
    delete process.env.YOUCODED_TOOLKIT_STATE_DIR;
    vi.resetModules();
    const mod = await import('../src/main/first-run');
    const m = new mod.FirstRunManager();
    m.forceStep('AUTHENTICATE');
    await mod.flushFirstRunWrites();

    expect(existsSync(join(SCRATCH_HOME, '.claude', 'toolkit-state', 'first-run-state.json'))).toBe(true);
    expect(existsSync(join(ENV_DIR, 'first-run-state.json'))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// FirstRunView — completion path and the kill-switch gate
// ---------------------------------------------------------------------------

// jsdom exposes no usable `localStorage` here (same as runtime-default.test.tsx),
// and RuntimeBinding writes the bare global, so stand up a Map-backed one.
beforeAll(() => {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true, writable: true,
    value: {
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      setItem: (k: string, v: string) => { store.set(k, String(v)); },
      removeItem: (k: string) => { store.delete(k); },
      clear: () => { store.clear(); },
    },
  });
});

function viewState(overrides: Partial<FirstRunState>): FirstRunState {
  return {
    currentStep: 'AUTHENTICATE',
    prerequisites: INITIAL_PREREQUISITES.map((p) => ({ ...p })),
    overallProgress: 72,
    statusMessage: 'Sign in to continue',
    authMode: 'none',
    authComplete: false,
    ...overrides,
  };
}

/** Installs a window.claude with just what FirstRunView touches. */
function stubClaude(opts: {
  state: FirstRunState;
  catalog?: () => Promise<unknown>;
  chatgptSupported?: boolean;
}) {
  const firstRun = {
    getState: vi.fn(async () => opts.state),
    onStateChanged: vi.fn(() => () => {}),
    startAuth: vi.fn(), submitApiKey: vi.fn(), retry: vi.fn(), cancelAuth: vi.fn(),
  };
  const catalog = vi.fn(opts.catalog ?? (async () => []));
  (window as any).claude = {
    capabilities: { openExternal: true },
    firstRun,
    off: vi.fn(),
    providers: { catalog },
    ...(opts.chatgptSupported === undefined ? {} : { chatgpt: { supported: opts.chatgptSupported } }),
  };
  return { firstRun, catalog };
}

describe('FirstRunView completion path (authMode chatgpt)', () => {
  beforeEach(() => { localStorage.clear(); });
  afterEach(() => {
    cleanup();
    localStorage.clear();
    delete (window as any).claude;
  });

  it("writes youcoded-runtime-default='native' and the chatgpt binding when the catalog has a chatgpt row", async () => {
    const { catalog } = stubClaude({
      state: viewState({ currentStep: 'COMPLETE', authMode: 'chatgpt', authComplete: true }),
      catalog: async () => [
        { id: 'claude-x', providerId: 'anthropic', label: 'Claude' },
        { id: 'gpt-5-codex', providerId: 'chatgpt', label: 'GPT-5 Codex' },
        { id: 'gpt-5-mini', providerId: 'chatgpt', label: 'GPT-5 mini' },
      ],
    });
    render(React.createElement(FirstRunView, { onComplete: vi.fn() }));

    await waitFor(() => expect(localStorage.getItem('youcoded-last-binding')).not.toBeNull());
    expect(localStorage.getItem('youcoded-runtime-default')).toBe('native');
    // The FIRST chatgpt row, not the first row of any provider.
    expect(JSON.parse(localStorage.getItem('youcoded-last-binding')!)).toEqual({ providerId: 'chatgpt', modelId: 'gpt-5-codex' });
    expect(catalog).toHaveBeenCalledTimes(1);
  });

  it('remembers the provider without a model when the catalog has no chatgpt row yet (the refresh may still be in flight)', async () => {
    const { catalog } = stubClaude({
      state: viewState({ currentStep: 'COMPLETE', authMode: 'chatgpt', authComplete: true }),
      catalog: async () => [{ id: 'claude-x', providerId: 'anthropic', label: 'Claude' }],
    });
    render(React.createElement(FirstRunView, { onComplete: vi.fn() }));

    await waitFor(() => expect(catalog).toHaveBeenCalledTimes(1));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(localStorage.getItem('youcoded-runtime-default')).toBe('native');
    expect(JSON.parse(localStorage.getItem('youcoded-last-binding')!)).toEqual({ providerId: 'chatgpt', modelId: '' });
  });

  it('still hands off to the app when the catalog rejects — the runtime key is written, nothing throws', async () => {
    const onComplete = vi.fn();
    stubClaude({
      state: viewState({ currentStep: 'COMPLETE', authMode: 'chatgpt', authComplete: true }),
      catalog: async () => { throw new Error('provider registry not ready'); },
    });
    render(React.createElement(FirstRunView, { onComplete }));

    await waitFor(() => expect(localStorage.getItem('youcoded-runtime-default')).toBe('native'));
    expect(JSON.parse(localStorage.getItem('youcoded-last-binding')!)).toEqual({ providerId: 'chatgpt', modelId: '' });
    // The existing 1.5 s hand-off timer is untouched by the catalog failure.
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1), { timeout: 4000 });
  });

  it.each(['antigravity', 'native', null])('finished through Claude over an earlier default of %s: new chats open on Claude, and no other model is picked', async (earlier) => {
    if (earlier) localStorage.setItem('youcoded-runtime-default', earlier);
    const { catalog } = stubClaude({
      // A provider left over from an earlier setup must not win over the login that just finished.
      state: viewState({ currentStep: 'COMPLETE', authMode: 'oauth', authComplete: true, setupProvider: 'openrouter' }),
      catalog: async () => [{ id: 'gpt-5-codex', providerId: 'chatgpt', label: 'GPT-5 Codex' }],
    });
    render(React.createElement(FirstRunView, { onComplete: vi.fn() }));

    await waitFor(() => expect(localStorage.getItem('youcoded-runtime-default')).toBe('claude'));
    expect(localStorage.getItem('youcoded-last-binding')).toBeNull();
    expect(catalog).not.toHaveBeenCalled();
  });

  const LISTS = {
    list: async () => [{ id: 'chatgpt', type: 'chatgpt', label: 'ChatGPT', ready: true }, { id: 'openrouter', type: 'openrouter', label: 'OpenRouter', ready: true }],
    catalog: async () => [{ id: 'gpt', providerId: 'chatgpt' }, { id: 'gpt-mini', providerId: 'chatgpt' }, { id: 'or', providerId: 'openrouter' }],
  };
  const settle = () => act(async () => { await new Promise<void>((r) => setImmediate(r)); });
  const remembered = () => JSON.parse(localStorage.getItem('youcoded-last-binding') ?? 'null');

  it.each([
    ['the same provider, not its first model', { providerId: 'chatgpt', modelId: 'gpt-mini' }, 'kept'],
    ['another provider that still works', { providerId: 'openrouter', modelId: 'or' }, 'replaced'],
    ['a model the same provider no longer has', { providerId: 'chatgpt', modelId: 'retired' }, 'replaced'],
    ['a provider that is gone', { providerId: 'gone', modelId: 'old' }, 'replaced'],
  ])('signed in to ChatGPT, with a remembered model of %s', async (_what, before, then) => {
    localStorage.setItem('youcoded-last-binding', JSON.stringify(before));
    stubClaude({ state: viewState({ currentStep: 'COMPLETE', authMode: 'chatgpt', authComplete: true }) });
    Object.assign((window as any).claude.providers, LISTS);
    render(React.createElement(FirstRunView, { onComplete: vi.fn() }));
    await waitFor(() => expect(localStorage.getItem('youcoded-runtime-default')).toBe('native'));
    if (then === 'replaced') await waitFor(() => expect(remembered()).toEqual({ providerId: 'chatgpt', modelId: 'gpt' }));
    else { await settle(); expect(remembered()).toEqual(before); }
  });

  it("a model list that cannot be read: the same provider's remembered model stays, another provider's never does", async () => {
    for (const [before, after] of [['chatgpt', 'gpt-mini'], ['openrouter', '']]) {
      localStorage.setItem('youcoded-last-binding', JSON.stringify({ providerId: before, modelId: 'gpt-mini' }));
      const { catalog } = stubClaude({ state: viewState({ currentStep: 'COMPLETE', authMode: 'chatgpt', authComplete: true }), catalog: async () => { throw new Error('not ready'); } });
      render(React.createElement(FirstRunView, { onComplete: vi.fn() }));
      await waitFor(() => expect(catalog).toHaveBeenCalled());
      await settle();
      expect(remembered()).toEqual({ providerId: 'chatgpt', modelId: after });
      cleanup();
    }
  });

  const GPT = { runtime: 'native', providerId: 'chatgpt', modelId: 'gpt' };
  const SONNET = { runtime: 'claude', alias: 'sonnet' };
  it.each([
    ['another assistant that still works', { authMode: 'oauth' }, GPT, 'cleared'],
    ['another provider that still works', { authMode: 'openrouter', setupProvider: 'openrouter' }, GPT, 'cleared'],
    ['Claude Code, after ChatGPT was picked', { authMode: 'chatgpt' }, SONNET, 'cleared'],
    ['Claude Code, after it was picked', { authMode: 'oauth' }, SONNET, 'kept'],
    ['a model of the provider that was picked', { authMode: 'chatgpt' }, { ...GPT, modelId: 'gpt-mini' }, 'kept'],
    ['a model the picked provider no longer has', { authMode: 'chatgpt' }, { ...GPT, modelId: 'retired' }, 'cleared'],
  ] as const)('a saved default model never outranks the provider picked in setup: %s', async (_what, ended, startModel, then) => {
    stubClaude({ state: viewState({ currentStep: 'COMPLETE', authComplete: true, ...ended }) });
    const get = vi.fn(async () => ({ model: 'sonnet', startModel })); const set = vi.fn(async () => ({}));
    Object.assign((window as any).claude.providers, LISTS);
    Object.assign((window as any).claude, { defaults: { get, set } });
    const told = vi.fn(); window.addEventListener('youcoded:session-defaults-changed', told);
    render(React.createElement(FirstRunView, { onComplete: vi.fn() }));
    await waitFor(() => expect(get).toHaveBeenCalled());
    if (then === 'cleared') {
      await waitFor(() => expect(told).toHaveBeenCalled());
      expect(set).toHaveBeenCalledExactlyOnceWith({ startModel: null, startModelLabel: null });
    } else {
      await settle();
      expect(set).not.toHaveBeenCalled();
    }
    window.removeEventListener('youcoded:session-defaults-changed', told);
  });

  it('a default model of another provider is cleared without waiting for the model list', async () => {
    const { catalog } = stubClaude({ state: viewState({ currentStep: 'COMPLETE', authMode: 'openrouter', authComplete: true, setupProvider: 'openrouter' }), catalog: () => new Promise(() => {}) });
    const set = vi.fn(async () => ({}));
    (window as any).claude.defaults = { get: async () => ({ startModel: GPT }), set };
    render(React.createElement(FirstRunView, { onComplete: vi.fn() }));
    await waitFor(() => expect(set).toHaveBeenCalledExactlyOnceWith({ startModel: null, startModelLabel: null }));
    expect(catalog).toHaveBeenCalled();
    expect(remembered()).toEqual({ providerId: 'openrouter', modelId: '' });
  });

  it('a model list that arrives late changes nothing the person has picked since', async () => {
    let arrive!: (rows: unknown) => void;
    let startModel = { ...GPT, modelId: 'retired' };
    localStorage.setItem('youcoded-last-binding', JSON.stringify({ providerId: 'chatgpt', modelId: 'retired' }));
    const { catalog } = stubClaude({ state: viewState({ currentStep: 'COMPLETE', authMode: 'chatgpt', authComplete: true }), catalog: () => new Promise((r) => { arrive = r; }) });
    const set = vi.fn(async () => ({}));
    (window as any).claude.defaults = { get: async () => ({ startModel }), set };
    render(React.createElement(FirstRunView, { onComplete: vi.fn() }));
    await waitFor(() => expect(catalog).toHaveBeenCalled());
    startModel = { runtime: 'native', providerId: 'openrouter', modelId: 'or' };
    localStorage.setItem('youcoded-last-binding', JSON.stringify({ providerId: 'openrouter', modelId: 'or' }));
    arrive(await LISTS.catalog());
    await settle();
    expect(remembered()).toEqual({ providerId: 'openrouter', modelId: 'or' });
    expect(set).not.toHaveBeenCalled();
  });

  describe('setup finished by itself because Claude Code was signed in already', () => {
    const never = () => new Promise(() => {});
    const bad = async () => { throw new Error('not ready'); };
    const OFF = [{ id: 'chatgpt', type: 'chatgpt', label: 'ChatGPT', ready: false }];
    /** The saved choice (as last-used and as default model) before; answers with what is left of it. */
    const after = async (choice: Record<string, string>, bridge: { list?: unknown; catalog?: unknown; agy?: unknown } = {}) => {
      const native = choice.runtime === 'native';
      localStorage.setItem('youcoded-runtime-default', choice.runtime);
      if (native) localStorage.setItem('youcoded-last-binding', JSON.stringify({ providerId: choice.providerId, modelId: choice.modelId }));
      // A provider left over from an earlier setup is not a choice made now.
      stubClaude({ state: viewState({ currentStep: 'COMPLETE', authMode: 'none', authComplete: true, setupProvider: 'openrouter' }) });
      const set = vi.fn(async () => ({}));
      Object.assign((window as any).claude.providers, { list: bridge.list ?? LISTS.list, catalog: bridge.catalog ?? LISTS.catalog });
      Object.assign((window as any).claude, { defaults: { get: async () => ({ startModel: choice }), set }, antigravity: { status: bridge.agy ?? (async () => ({ state: 'signed-in' })) } });
      render(React.createElement(FirstRunView, { onComplete: vi.fn() }));
      await waitFor(() => expect((window.claude as any).firstRun.getState).toHaveBeenCalled());
      await settle(); await settle();
      return { runtime: localStorage.getItem('youcoded-runtime-default'), remembered: remembered(), cleared: set.mock.calls.length > 0 };
    };
    const { runtime: _r, ...GPT_MODEL } = GPT;

    it.each([
      ['its provider is ready and lists it', GPT, {}],
      ['the provider list cannot be read', GPT, { list: bad }],
      ['the provider list has not answered', GPT, { list: never }],
      ['the model list cannot be read', GPT, { catalog: bad }],
      ['the model list has not answered', GPT, { catalog: never }],
      ['Antigravity is signed in', { runtime: 'antigravity' }, {}],
      ['Antigravity cannot say', { runtime: 'antigravity' }, { agy: async () => ({ state: 'unknown' }) }],
      ['Antigravity has not answered', { runtime: 'antigravity' }, { agy: never }],
    ])('a saved choice stays: %s', async (_why, choice, bridge) => {
      expect(await after(choice, bridge)).toEqual({ runtime: choice.runtime, remembered: choice.runtime === 'native' ? GPT_MODEL : null, cleared: false });
    });

    it.each([
      ['its provider is gone', { ...GPT, providerId: 'gone' }, {}],
      ['its provider is signed out, with no model list to wait for', GPT, { list: async () => OFF, catalog: never }],
      ['the model is not listed any more', { ...GPT, modelId: 'retired' }, {}],
      ['Antigravity is signed out', { runtime: 'antigravity' }, { agy: async () => ({ state: 'signed-out' }) }],
      ['Antigravity is not installed', { runtime: 'antigravity' }, { agy: async () => ({ state: 'not-installed' }) }],
    ])('a saved choice that no longer works gives way to Claude Code: %s', async (_why, choice, bridge) => {
      expect(await after(choice, bridge)).toEqual({ runtime: 'claude', remembered: null, cleared: true });
    });
  });

  it.each([
    ['cancelled in the browser', 'cancelled'],
    ['failed', { error: 'OpenAI refused the sign-in.' }],
    ['cancelled on the wait screen', 'pressed Cancel'],
  ])('a sign-in picked in setup that is %s clears nothing', async (_what, end) => {
    const manager = new FirstRunManager(); manager.forceStep('AUTHENTICATE');
    let answer!: (outcome: any) => void;
    const auth = { signIn: vi.fn(async () => {}), waitForSignIn: vi.fn(() => new Promise<any>((done) => { answer = done; })), cancelSignIn: vi.fn(async () => true) };
    const binding = { providerId: 'openrouter', modelId: 'or' };
    localStorage.setItem('youcoded-runtime-default', 'antigravity');
    localStorage.setItem('youcoded-last-binding', JSON.stringify(binding));
    const { firstRun } = stubClaude({ state: manager.getState(), chatgptSupported: true });
    const set = vi.fn(async () => ({}));
    Object.assign((window as any).claude, { defaults: { get: async () => ({ startModel: { runtime: 'native', ...binding } }), set } });
    firstRun.onStateChanged.mockImplementation(((handler: any) => { manager.on('state-changed', handler); return handler; }) as any);
    let run!: Promise<void>;
    firstRun.startAuth.mockImplementation(() => { run = manager.handleChatGptLogin(auth as any); });
    firstRun.cancelAuth.mockImplementation(() => manager.cancelAuth());
    render(React.createElement(FirstRunView, { onComplete: vi.fn() }));
    fireEvent.click((await screen.findByText('A plan you already pay for')).closest('button')!);
    fireEvent.click(await screen.findByText('Log in with ChatGPT'));
    await screen.findByText(/please sign in to ChatGPT\./);
    await waitFor(() => expect(auth.waitForSignIn).toHaveBeenCalled());
    if (end === 'pressed Cancel') fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await act(async () => { answer(end === 'pressed Cancel' ? 'cancelled' : end); await run; });
    await waitFor(() => expect(manager.getState()).toMatchObject({ currentStep: 'AUTHENTICATE', authMode: 'none' }));
    await settle();
    expect(screen.queryByText(/please sign in to ChatGPT\./)).toBeNull();
    expect(localStorage.getItem('youcoded-runtime-default')).toBe('antigravity');
    expect(remembered()).toEqual(binding);
    expect(set).not.toHaveBeenCalled();
  });

  it('the wait screen offers Cancel, which asks main to stop the sign-in', async () => {
    const { firstRun } = stubClaude({ state: viewState({ currentStep: 'AUTHENTICATE', authMode: 'openrouter' }) });
    render(React.createElement(FirstRunView, { onComplete: vi.fn() }));
    await waitFor(() => expect(screen.getByText(/please sign in to OpenRouter/)).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(firstRun.cancelAuth).toHaveBeenCalledTimes(1);
  });
});

describe('FirstRunView — the ChatGPT button and the kill switch', () => {
  afterEach(() => {
    cleanup();
    delete (window as any).claude;
  });

  // Sign-in asks for a kind first (deck first-run-2 P2-3): the plan buttons live behind
  // the "A plan you already pay for" row, the OpenRouter one behind "Pay as you go".
  async function openKind(title: string) {
    fireEvent.click(await screen.findByText(title));
  }

  it('hides "Log in with ChatGPT" when chatgpt.supported is false; Claude and OpenRouter stay', async () => {
    stubClaude({ state: viewState({}), chatgptSupported: false });
    render(React.createElement(FirstRunView, { onComplete: vi.fn() }));

    await openKind('A plan you already pay for');
    expect(screen.getByText('Log in with Claude')).toBeTruthy();
    expect(screen.queryByText('Log in with ChatGPT')).toBeNull();
    fireEvent.click(screen.getByText(/All options/));
    await openKind('Pay as you go');
    expect(screen.getByText('Log in with OpenRouter')).toBeTruthy();
  });

  it('hides it when the chatgpt namespace is missing entirely (old preload, remote shim)', async () => {
    stubClaude({ state: viewState({}) });
    render(React.createElement(FirstRunView, { onComplete: vi.fn() }));

    await openKind('A plan you already pay for');
    expect(screen.getByText('Log in with Claude')).toBeTruthy();
    expect(screen.queryByText('Log in with ChatGPT')).toBeNull();
  });

  it('does not offer a browser sign-in from a visiting remote client', async () => {
    stubClaude({ state: viewState({}), chatgptSupported: true });
    (window as any).claude.capabilities.openExternal = false;
    render(React.createElement(FirstRunView, { onComplete: vi.fn() }));
    await openKind('A plan you already pay for');
    expect(screen.queryByText('Log in with ChatGPT')).toBeNull();
  });

  it('shows it when chatgpt.supported is true, and the click starts the chatgpt auth mode', async () => {
    const { firstRun } = stubClaude({ state: viewState({}), chatgptSupported: true });
    render(React.createElement(FirstRunView, { onComplete: vi.fn() }));

    await openKind('A plan you already pay for');
    fireEvent.click(screen.getByText('Log in with ChatGPT'));
    expect(firstRun.startAuth).toHaveBeenCalledWith('chatgpt');
  });
});

// ---------------------------------------------------------------------------
// The wizard's error line and its Try again button
// ---------------------------------------------------------------------------

describe('FirstRunView — Retry is offered only when something actually failed', () => {
  afterEach(() => { cleanup(); delete (window as any).claude; });

  // The raw message sits behind "Show details" on the stopped card (deck first-run-1 E-2).
  function showDetails() {
    fireEvent.click(screen.getByRole('button', { name: 'Show details' }));
  }

  it('a refused OpenRouter key shows the message with no Retry and no stopped card', async () => {
    // One click reaches this state and nothing broke. Retry here would re-run the
    // whole install pass against a working machine.
    stubClaude({ state: viewState({
      currentStep: 'AUTHENTICATE',
      lastError: "OpenRouter didn't accept this key. Check that you copied all of it.",
    }) });
    render(React.createElement(FirstRunView, { onComplete: vi.fn() }));

    await waitFor(() => expect(screen.getByText("OpenRouter didn't accept this key. Check that you copied all of it.")).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(screen.queryByText('Setup stopped')).toBeNull();
    expect(screen.getByText('Choose how your assistant runs')).toBeTruthy();
  });

  it('a ChatGPT sign-in that timed out stops with Retry', async () => {
    // handleChatGptLogin marks the 'auth' prerequisite failed, which is the
    // signal the card reads.
    const prerequisites = INITIAL_PREREQUISITES.map((p) => (
      p.name === 'auth' ? { ...p, status: 'failed' as const, error: 'Timed out' } : { ...p, status: 'installed' as const }
    ));
    stubClaude({ state: viewState({
      currentStep: 'AUTHENTICATE',
      prerequisites,
      lastError: 'Sign-in timed out. Try again?',
    }) });
    render(React.createElement(FirstRunView, { onComplete: vi.fn() }));

    await waitFor(() => expect(screen.getByText('Setup stopped')).toBeTruthy());
    expect(screen.getByText("Signing in didn't finish.")).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    showDetails();
    expect(screen.getByText('Sign-in timed out. Try again?')).toBeTruthy();
  });

  it('an error with no failed prerequisite and no other control (no disk space) keeps Retry', async () => {
    // On the install step there are no sign-in buttons — Retry is the only way
    // forward, so removing it would strand the user.
    stubClaude({ state: viewState({
      currentStep: 'INSTALL_PREREQUISITES',
      lastError: 'Insufficient disk space: 210 MB available (need >= 500 MB)',
    }) });
    render(React.createElement(FirstRunView, { onComplete: vi.fn() }));

    await waitFor(() => expect(screen.getByText("This step didn't finish.")).toBeTruthy());
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    showDetails();
    expect(screen.getByText(/Insufficient disk space/)).toBeTruthy();
  });

  it('a failed prerequisite install names the tool and keeps Retry', async () => {
    const prerequisites = INITIAL_PREREQUISITES.map((p) => (
      p.name === 'node' ? { ...p, status: 'failed' as const, error: 'network' } : { ...p }
    ));
    stubClaude({ state: viewState({
      currentStep: 'INSTALL_PREREQUISITES',
      prerequisites,
      lastError: 'Could not download Node.js',
    }) });
    render(React.createElement(FirstRunView, { onComplete: vi.fn() }));

    await waitFor(() => expect(screen.getByText("Node.js couldn't be installed.")).toBeTruthy());
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    // The bar steps aside while stopped (deck L-2).
    expect(screen.queryByRole('progressbar')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The runtime seeding must wait for the sign-in to FINISH
// ---------------------------------------------------------------------------

describe('FirstRunView — a ChatGPT sign-in still in progress seeds nothing', () => {
  beforeEach(() => { localStorage.clear(); });
  afterEach(() => { cleanup(); localStorage.clear(); delete (window as any).claude; });

  it("authMode 'chatgpt' at AUTHENTICATE writes neither key and never asks for the catalog", async () => {
    // authMode flips to 'chatgpt' the instant the browser opens, minutes before
    // the outcome is known. Seeding here would switch someone who then gives up
    // and signs in with Claude onto the wrong engine for their first session.
    const { catalog } = stubClaude({
      state: viewState({ currentStep: 'AUTHENTICATE', authMode: 'chatgpt' }),
      catalog: async () => [{ id: 'gpt-5-codex', providerId: 'chatgpt', label: 'GPT-5 Codex' }],
      chatgptSupported: true,
    });
    render(React.createElement(FirstRunView, { onComplete: vi.fn() }));

    // The screen is mid-sign-in: the spinner line, not the three buttons.
    await waitFor(() => expect(screen.getByText(/Opening your browser, please sign in to/)).toBeTruthy());
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(localStorage.getItem('youcoded-runtime-default')).toBeNull();
    expect(localStorage.getItem('youcoded-last-binding')).toBeNull();
    expect(catalog).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Settings → Cloud providers: the Claude Code card reads the LIVE sign-in
// ---------------------------------------------------------------------------
//
// This block used to drive the card through `firstRun.getState()` — the setup
// wizard's saved notes. That was the bug found on 2026-09-09: on every launch
// after the first, main answers that call with a bare `{currentStep:'COMPLETE'}`
// carrying no auth fields at all, so a signed-in install read as signed-out and
// the card said "Not set up yet" while every Claude model in the picker was
// greyed out with "Sign in to use". The card now asks Claude Code itself
// (`claude-code:status`), so these tests drive that channel instead.

describe('ModelProvidersPopup — the Claude Code card reads the live sign-in', () => {
  afterEach(() => { cleanup(); delete (window as any).claude; });

  /** Just enough window.claude for the card to mount. `claudeCode.status` is
   *  the only input its status line reads now. */
  function stubSettings(status: unknown) {
    (window as any).claude = {
      native: { supported: true },
      chatgpt: { supported: false }, // keeps the ChatGPT card (and its IPC) out of this test
      providers: { list: async () => [], catalog: async () => [], test: async () => ({ ok: true, message: '' }) },
      models: { installed: async () => [], curated: async () => [], onDownloadProgress: () => () => {} },
      engine: { status: async () => null, onInstallProgress: () => () => {}, onStatusChanged: () => () => {} },
      on: { statusData: () => () => {} },
      off: () => {},
      claudeCode: { status: async () => status },
      search: { list: async () => [] },
      shell: { openExternal: () => {} },
    };
  }

  it('names the account and its plan, the way the ChatGPT card does', async () => {
    stubSettings({ state: 'signed-in', email: 'destin@example.com', plan: 'max', apiKey: false });
    render(React.createElement(ClaudeCodeBlock, { onCloseParent: vi.fn() }));
    expect(await screen.findByText('Signed in as destin@example.com')).toBeTruthy();
    expect(screen.getByText('Max plan')).toBeTruthy();
  });

  it('does not claim a Claude account when Claude Code is signed out', async () => {
    // The case the old ChatGPT-only test covered, asked of the right source:
    // finishing setup through ChatGPT leaves Claude Code itself signed out.
    stubSettings({ state: 'signed-out' });
    render(React.createElement(ClaudeCodeBlock, { onCloseParent: vi.fn() }));
    expect(await screen.findByText('Not signed in')).toBeTruthy();
    expect(screen.queryByText(/Signed in as/)).toBeNull();
  });

  it('says connected, and promises no plan limits, for an Anthropic API key', async () => {
    stubSettings({ state: 'signed-in', apiKey: true });
    render(React.createElement(ClaudeCodeBlock, { onCloseParent: vi.fn() }));
    expect(await screen.findByText('Connected with an Anthropic API key')).toBeTruthy();
    expect(screen.getByText('Billed per token — no plan limits.')).toBeTruthy();
  });

  it('reports a missing binary as missing, never as signed out', async () => {
    // Signing in is not the fix for this one, so the words must not suggest it.
    stubSettings({ state: 'not-installed' });
    render(React.createElement(ClaudeCodeBlock, { onCloseParent: vi.fn() }));
    expect(await screen.findByText('Claude Code is not installed')).toBeTruthy();
    expect(screen.queryByText('Not signed in')).toBeNull();
  });

  it('admits it could not read the state rather than inventing one', async () => {
    stubSettings({ state: 'unknown' });
    render(React.createElement(ClaudeCodeBlock, { onCloseParent: vi.fn() }));
    expect(await screen.findByText("Signed-in state couldn't be read")).toBeTruthy();
    expect(screen.queryByText('Not signed in')).toBeNull();
  });

  it('treats a surface that cannot answer the channel as unknown, not signed out', async () => {
    // Android before its arm existed, or a remote server with no runtime wired,
    // answers {ok:false}. Reading that as "signed out" would grey out every
    // Claude model on a working install.
    stubSettings({ ok: false });
    render(React.createElement(ClaudeCodeBlock, { onCloseParent: vi.fn() }));
    expect(await screen.findByText("Signed-in state couldn't be read")).toBeTruthy();
  });
});

// Connection trust (2026-09-18): "Use an API key" with an OpenRouter key checks
// the key BEFORE saving it. A made-up key used to finish setup, because the old
// check asked OpenRouter's public model list, which answers any key.
describe('FirstRunManager.handleNativeApiKey — OpenRouter', () => {
  function deps(verdict: 'verified' | 'rejected' | 'unchecked') {
    const setKey = vi.fn(async () => {});
    const testConnection = vi.fn(async (_id: string, _candidate?: string) => ({
      ok: verdict === 'verified', verdict,
      message: verdict === 'rejected' ? "OpenRouter didn't accept this key. Check that you copied all of it." : 'x',
    }));
    return {
      setKey, testConnection,
      d: {
        providers: { list: vi.fn(async () => []), upsert: vi.fn(), setKey, remove: vi.fn(), testConnection },
        engine: { installed: () => false, install: vi.fn() },
        models: { curatedList: vi.fn(async () => []), on: vi.fn() },
      } as any,
    };
  }

  it('a refused key stays on the key page, says why, and is never saved', async () => {
    const m = managerAtAuth();
    const { d, setKey, testConnection } = deps('rejected');
    await m.handleNativeApiKey('sk-or-v1-fake', 'openrouter', d);
    expect(testConnection).toHaveBeenCalledWith('openrouter', 'sk-or-v1-fake');
    expect(setKey).not.toHaveBeenCalled();
    expect(m.getState().lastError).toMatch(/didn't accept this key/);
    expect(m.getState().currentStep).not.toBe('COMPLETE');
  });

  it('a verified key is saved and setup finishes', async () => {
    const m = managerAtAuth();
    const { d, setKey } = deps('verified');
    await m.handleNativeApiKey('sk-or-v1-good', 'openrouter', d);
    expect(setKey).toHaveBeenCalledWith('openrouter', 'sk-or-v1-good');
    expect(m.getState().currentStep).toBe('COMPLETE');
  });

  it('offline (unchecked) still saves the key and finishes — an offline first run is not stranded', async () => {
    const m = managerAtAuth();
    const { d, setKey } = deps('unchecked');
    await m.handleNativeApiKey('sk-or-v1-maybe', 'openrouter', d);
    expect(setKey).toHaveBeenCalled();
    expect(m.getState().currentStep).toBe('COMPLETE');
  });
});
