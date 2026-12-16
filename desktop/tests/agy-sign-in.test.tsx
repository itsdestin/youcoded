// @vitest-environment jsdom
// Signing in to Antigravity from the app: the chat's card, the start that failed, the notice, and the Settings card.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import AttentionBanner from '../src/renderer/components/AttentionBanner';
import { AgyStartError } from '../src/renderer/components/AgyStartError';
import { AntigravityBlock } from '../src/renderer/components/AntigravityBlock';
import FloatingNotices from '../src/renderer/components/FloatingNotices';
import { agyErrorCopy } from '../src/renderer/utils/agy-error-copy';
import { agyFailureNotice } from '../src/renderer/state/agy-sign-in-retry';
import { cancelSignIn, resetSignIn } from '../src/renderer/state/provider-sign-in-store';
import { formatAgyError } from '../src/shared/agy-errors';
import { DESKTOP_WINDOW_CAPABILITIES, REMOTE_SCREEN_CAPABILITIES } from '../src/shared/capabilities';
import type { AgyAccountStatus } from '../src/shared/agy-account-types';

let status: AgyAccountStatus;
let online: boolean;
const signIn = vi.fn(async () => { status = { state: 'signed-out', signingIn: true }; return true; });
const cancel = vi.fn(async () => { status = { state: 'signed-out' }; return true; });
const signOut = vi.fn(async () => { status = { state: 'signed-out' }; return true; });
const openExternal = vi.fn(async () => {});
const tick = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const press = async (name: string, root: { getByRole: typeof screen.getByRole } = screen) => { fireEvent.click(root.getByRole('button', { name })); await tick(); };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  status = { state: 'signed-out' }; online = true;
  (window as any).claude = {
    capabilities: DESKTOP_WINDOW_CAPABILITIES,
    network: { check: async () => ({ online }) },
    shell: { openExternal },
    antigravity: { status: vi.fn(async () => status), signIn, cancelSignIn: cancel, signOut },
  };
});
afterEach(() => { cancelSignIn('antigravity'); resetSignIn('antigravity'); cleanup(); vi.useRealTimers(); vi.clearAllMocks(); delete (window as any).claude; });

const authCopy = () => agyErrorCopy(formatAgyError('auth-required', 'Authentication required', ''))!;
const card = () => <AttentionBanner state="error" errorMessage="Antigravity says you are not signed in." errorCode="antigravity-signin-required" />;

describe("the chat's card", () => {
  it('signs in with Google and says to send the message again', async () => {
    const { container } = render(card());
    await tick();
    expect(container.textContent).toContain('Antigravity needs you to sign in.');
    expect(container.textContent).not.toMatch(/terminal/i);
    await press('Sign in with Google');
    expect(container.textContent).toContain('Browser opened, please continue to sign in.');
    status = { state: 'signed-in' };
    await tick(1600);
    expect(container.textContent).toContain('Sign in successful. Send another message to continue.');
  });

  it('a failure shows what is known and Try again starts over; Cancel goes back to the button', async () => {
    const { container } = render(card());
    await tick();
    await press('Sign in with Google');
    status = { state: 'signed-out', signInFailed: 'The sign-in timed out.' };
    await tick(1600);
    expect(container.textContent).toContain('Signing in failed.');
    await press('Try again');
    expect(signIn).toHaveBeenCalledTimes(2);
    await press('Cancel');
    expect(cancel).toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Sign in with Google' })).toBeInTheDocument();
  });

  it('two chats waiting share one sign-in and both end signed in', async () => {
    const { container } = render(<>{card()}{card()}</>);
    await tick();
    fireEvent.click(screen.getAllByRole('button', { name: 'Sign in with Google' })[0]);
    await tick();
    expect(screen.getAllByRole('button', { name: 'Cancel' })).toHaveLength(2);
    status = { state: 'signed-in' };
    await tick(1600);
    expect(signIn).toHaveBeenCalledOnce();
    expect(container.textContent!.match(/Sign in successful/g)).toHaveLength(2);
  });

  it('a phone or browser connected to the computer is told where to sign in, with no button', async () => {
    (window as any).claude.capabilities = REMOTE_SCREEN_CAPABILITIES;
    const { container } = render(card());
    await tick();
    expect(container.textContent).toContain('Sign in from your host computer');
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('a chat that could not start', () => {
  it('starts by itself once the sign-in is done, exactly once', async () => {
    const onRetry = vi.fn();
    render(<AgyStartError copy={authCopy()} onRetry={onRetry} />);
    await press('Sign in with Google');
    expect(onRetry).not.toHaveBeenCalled();
    status = { state: 'signed-in' };
    await tick(1600);
    await tick(5000);
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it('an earlier sign-in of this app run never restarts the chat by itself', async () => {
    render(card()); await tick(); await press('Sign in with Google');
    status = { state: 'signed-in' }; await tick(1600); cleanup();
    const onRetry = vi.fn();
    render(<AgyStartError copy={authCopy()} onRetry={onRetry} />);
    await tick(2000);
    expect(onRetry).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Sign in with Google' })).toBeInTheDocument();
  });

  it('no internet opens no browser', async () => {
    online = false;
    const { container } = render(<AgyStartError copy={authCopy()} onRetry={() => {}} />);
    await press('Sign in with Google');
    expect(signIn).not.toHaveBeenCalled();
    expect(container.textContent).toContain('No internet connection.');
  });

  it("not installed is told apart and opens Google's install page", async () => {
    render(<AgyStartError copy={agyErrorCopy(formatAgyError('not-installed', 'x', ''))!} onRetry={() => {}} />);
    expect(screen.queryByRole('button', { name: 'Sign in with Google' })).toBeNull();
    await press('Open install page');
    expect(openExternal).toHaveBeenCalledWith('https://antigravity.google/docs/getting-started#setup');
  });
});

describe('the notice, when another chat is open or a resume failed', () => {
  it('signs in, then runs the same thing again', async () => {
    const again = vi.fn();
    render(<FloatingNotices />);
    const notice = agyFailureNotice(authCopy(), again);
    expect(notice.action!.label).toBe('Sign in with Google');
    act(() => notice.action!.onClick());
    await tick();
    expect(document.body.textContent).toContain('Browser opened, please continue to sign in.');
    status = { state: 'signed-in' };
    await tick(1600);
    expect(again).toHaveBeenCalledOnce();
    expect(document.body.textContent).not.toContain('Browser opened');
  });

  it('Cancel stops the sign-in and starts nothing', async () => {
    const again = vi.fn();
    render(<FloatingNotices />);
    act(() => agyFailureNotice(authCopy(), again).action!.onClick());
    await tick();
    await press('Cancel');
    expect(cancel).toHaveBeenCalled();
    expect(again).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain('Browser opened');
  });

  it('a failure is said, with Try again', async () => {
    render(<FloatingNotices />);
    act(() => agyFailureNotice(authCopy(), () => {}).action!.onClick());
    await tick();
    status = { state: 'signed-out', signInFailed: "Antigravity couldn't open a browser on this computer." };
    await tick(1600);
    expect(document.body.textContent).toContain("Signing in failed. Antigravity couldn't open a browser on this computer.");
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('a chat with no saved copy still gets no button, and a connected phone gets Try again', () => {
    expect(agyFailureNotice(agyErrorCopy(formatAgyError('no-saved-chat', 'x', ''))!, () => {}).action).toBeUndefined();
    (window as any).claude.capabilities = REMOTE_SCREEN_CAPABILITIES;
    expect(agyFailureNotice(authCopy(), () => {}).action!.label).toBe('Try again');
  });
});

describe('the Settings card', () => {
  const show = async () => { const r = render(<AntigravityBlock />); await tick(); return r; };
  it('signed out: asks Antigravity itself, then signs in', async () => {
    const { container } = await show();
    expect((window as any).claude.antigravity.status).toHaveBeenCalledWith({ refresh: true });
    expect(container.textContent).toContain('Not signed in');
    await press('Sign in with Google');
    expect(container.textContent).toContain('Waiting for the browser…');
    status = { state: 'signed-in' };
    await tick(1600);
    expect(container.textContent).toContain('Signed in with your Google account');
  });

  it('sign out asks first, because it reaches the whole computer', async () => {
    status = { state: 'signed-in' };
    const { container } = await show();
    await press('Sign out');
    expect(signOut).not.toHaveBeenCalled();
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('outside YouCoded too');
    await press('Sign out', within(dialog));
    expect(signOut).toHaveBeenCalledOnce();
    expect(container.textContent).toContain('Not signed in');
  });

  it('a sign out that failed says why and stays signed in', async () => {
    status = { state: 'signed-in' };
    signOut.mockRejectedValueOnce(new Error("Antigravity couldn't sign out. It said: keyring locked"));
    const { container } = await show();
    await press('Sign out');
    await press('Sign out', within(screen.getByRole('dialog')));
    expect(container.textContent).toContain('keyring locked');
    expect(container.textContent).toContain('Signed in with your Google account');
  });

  it('not installed and cannot-tell are their own states', async () => {
    status = { state: 'not-installed' };
    const first = await show();
    expect(first.container.textContent).toContain("isn't installed");
    expect(screen.getByRole('button', { name: 'Open install page' })).toBeInTheDocument();
    first.unmount();
    status = { state: 'unknown' };
    const second = await show();
    expect(second.container.textContent).not.toContain('Not signed in');
    expect(screen.getByRole('button', { name: 'Check again' })).toBeInTheDocument();
  });

  it('a connected browser is sent to the host computer', async () => {
    (window as any).claude.capabilities = REMOTE_SCREEN_CAPABILITIES;
    status = { state: 'unknown' };
    const { container } = await show();
    expect(container.textContent).toContain('Sign in or out from your host computer.');
    expect(screen.queryByRole('button', { name: /Sign|Check/ })).toBeNull();
  });
});
