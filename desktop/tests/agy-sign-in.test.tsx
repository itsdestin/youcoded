// @vitest-environment jsdom
// Signing in to Antigravity from the app: the chat's card, the start that failed, the notice, and the Settings card.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import AttentionBanner from '../src/renderer/components/AttentionBanner';
import { AgyStartError } from '../src/renderer/components/AgyStartError';
import { AntigravityBlock } from '../src/renderer/components/AntigravityBlock';
import { AgyNoticeDialog } from '../src/renderer/components/AgyNoticeDialog';
import { resetAgyNotice } from '../src/renderer/state/agy-notice';
import FloatingNotices from '../src/renderer/components/FloatingNotices';
import { agyErrorCopy } from '../src/renderer/utils/agy-error-copy';
import { reportAgyFailure } from '../src/renderer/state/agy-sign-in-retry';
import { cancelSignIn, resetSignIn } from '../src/renderer/state/provider-sign-in-store';
import { getFloatingNotices, resetFloatingNotices } from '../src/renderer/state/floating-notices';
import { formatAgyError } from '../src/shared/agy-errors';
import { DESKTOP_WINDOW_CAPABILITIES, REMOTE_SCREEN_CAPABILITIES } from '../src/shared/capabilities';
import type { AgyAccountStatus } from '../src/shared/agy-account-types';

let status: AgyAccountStatus;
let online: boolean;
const signIn = vi.fn(async () => { status = { state: 'signed-out', signingIn: true }; return true; });
const cancel = vi.fn(async () => { status = { state: 'signed-out' }; return true; });
const signOut = vi.fn(async () => { status = { state: 'signed-out' }; return true; });
const openExternal = vi.fn(async () => {});
let installAnswer: { success: boolean; error?: string };
const plainInstall = async (_o?: { noticeAccepted?: boolean }): Promise<{ success: boolean; error?: string; notice?: 'required'; plugin?: boolean }> => { if (installAnswer.success) status = { state: 'signed-out', installHere: true }; return installAnswer; };
const install = vi.fn(plainInstall);
const tick = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const press = async (name: string, root: { getByRole: typeof screen.getByRole } = screen) => { fireEvent.click(root.getByRole('button', { name })); await tick(); };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  status = { state: 'signed-out' }; online = true; installAnswer = { success: true };
  (window as any).claude = {
    capabilities: DESKTOP_WINDOW_CAPABILITIES,
    network: { check: async () => ({ online }) },
    shell: { openExternal },
    antigravity: { pluginStatus: async () => null, status: vi.fn(async () => status), signIn, cancelSignIn: cancel, signOut, install },
    session: { create: vi.fn() },
  };
});
afterEach(() => { resetAgyNotice(); install.mockImplementation(plainInstall); cancelSignIn('antigravity'); resetSignIn('antigravity'); cleanup(); resetFloatingNotices(); vi.useRealTimers(); vi.clearAllMocks(); delete (window as any).claude; });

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

  it('not installed is told apart: Install Antigravity runs the installer, then starts the chat again', async () => {
    status = { state: 'not-installed', installHere: true };
    const retry = vi.fn();
    render(<AgyStartError copy={agyErrorCopy(formatAgyError('not-installed', 'x', ''))!} onRetry={retry} />);
    expect(screen.queryByRole('button', { name: 'Sign in with Google' })).toBeNull();
    await tick();
    await press('Install Antigravity');
    expect(install).toHaveBeenCalledOnce();
    expect(openExternal).not.toHaveBeenCalled();
    expect(retry).toHaveBeenCalledOnce();
  });

  it("an install that failed says the installer's own words, and can be tried again", async () => {
    installAnswer = { success: false, error: 'Fatal: Could not connect to the release server.' };
    status = { state: 'not-installed', installHere: true };
    const retry = vi.fn();
    const { container } = render(<AgyStartError copy={agyErrorCopy(formatAgyError('not-installed', 'x', ''))!} onRetry={retry} />);
    await tick();
    await press('Install Antigravity');
    expect(container.textContent).toContain("Antigravity couldn't be installed.");
    fireEvent.click(screen.getByText('Details')); await tick(); // the installer's words are folded inside the box, as every error's details
    expect(container.textContent).toContain('Fatal: Could not connect to the release server.');
    expect(retry).not.toHaveBeenCalled();
    installAnswer = { success: true };
    await press('Install Antigravity');
    expect(retry).toHaveBeenCalledOnce();
  });

  it("on macOS and Windows it opens Google's install page instead", async () => {
    status = { state: 'not-installed' };
    render(<AgyStartError copy={agyErrorCopy(formatAgyError('not-installed', 'x', ''))!} onRetry={() => {}} />);
    await tick();
    expect(screen.queryByRole('button', { name: 'Install Antigravity' })).toBeNull();
    await press('Open install page');
    expect(openExternal).toHaveBeenCalledWith('https://antigravity.google/docs/getting-started#setup');
    expect(install).not.toHaveBeenCalled();
  });
});

describe('the notice, when another chat is open or a resume failed', () => {
  const report = (copy = authCopy(), retry: () => void = () => {}) => act(() => reportAgyFailure({ copy, retry }));
  const text = () => document.body.textContent;
  it('signs in, then runs the same thing again', async () => {
    const again = vi.fn();
    render(<FloatingNotices />);
    report(authCopy(), again);
    await press('Sign in with Google');
    expect(text()).toContain('Browser opened, please continue to sign in.');
    status = { state: 'signed-in' };
    await tick(1600);
    expect(again).toHaveBeenCalledOnce();
    expect(text()).not.toContain('Browser opened');
  });

  it('Cancel stops the sign-in, starts nothing, and leaves the button to start again', async () => {
    const again = vi.fn();
    render(<FloatingNotices />);
    report(authCopy(), again);
    await press('Sign in with Google');
    await press('Cancel');
    expect(cancel).toHaveBeenCalled();
    expect(again).not.toHaveBeenCalled();
    expect(text()).not.toContain('Browser opened');
    expect(screen.getByRole('button', { name: 'Sign in with Google' })).toBeInTheDocument();
  });

  it('a failure is said, with Try again that signs in again', async () => {
    const again = vi.fn();
    render(<FloatingNotices />);
    report(authCopy(), again);
    await press('Sign in with Google');
    status = { state: 'signed-out', signInFailed: "Antigravity couldn't open a browser on this computer." };
    await tick(1600);
    expect(text()).toContain("Signing in failed. Antigravity couldn't open a browser on this computer.");
    await press('Try again');
    status = { state: 'signed-in' };
    await tick(1600);
    expect(again).toHaveBeenCalledOnce();
  });

  it('a screen that shows its own failures gets it back there after Cancel', async () => {
    const onScreen = vi.fn((_text: string, _action?: { label: string; onClick: () => void }) => true);
    render(<FloatingNotices />);
    act(() => reportAgyFailure({ copy: authCopy(), retry: () => {}, onScreen }, 'c1'));
    expect(getFloatingNotices().needsYou).toHaveLength(0);
    act(() => onScreen.mock.calls[0][1]!.onClick());
    await tick();
    await press('Cancel');
    expect(onScreen).toHaveBeenCalledTimes(2);
    expect(onScreen.mock.calls[1][1]!.label).toBe('Sign in with Google');
  });

  it('a chat with no saved copy still gets no button, and a connected phone gets Try again', () => {
    reportAgyFailure({ copy: agyErrorCopy(formatAgyError('no-saved-chat', 'x', ''))!, retry: () => {} });
    expect(getFloatingNotices().needsYou.at(-1)!.action).toBeUndefined();
    (window as any).claude.capabilities = REMOTE_SCREEN_CAPABILITIES;
    reportAgyFailure({ copy: authCopy(), retry: () => {} });
    expect(getFloatingNotices().needsYou.at(-1)!.action!.label).toBe('Try again');
  });
});

describe('cards tell the truth about a sign-in made elsewhere', () => {
  it('opening Settings while signed in leaves the chat card saying so', async () => {
    const { container } = render(card());
    await tick();
    await press('Sign in with Google');
    status = { state: 'signed-in' };
    await tick(1600);
    render(<AntigravityBlock />);
    await tick();
    expect(container.textContent).toContain('Sign in successful.');
  });

  it('a sign-in made in another window or in a terminal clears the red card when the person comes back', async () => {
    const { container } = render(card());
    await tick();
    expect(container.textContent).toContain('Antigravity needs you to sign in.');
    status = { state: 'signed-in' };
    act(() => { window.dispatchEvent(new Event('focus')); });
    await tick();
    expect((window as any).claude.antigravity.status).toHaveBeenLastCalledWith({ refresh: true });
    expect(container.textContent).toContain('Sign in successful.');
  });

  it('signing out in Settings ends an earlier success', async () => {
    const { container } = render(card());
    await tick();
    await press('Sign in with Google');
    status = { state: 'signed-in' };
    await tick(1600);
    const settings = render(<AntigravityBlock />);
    await tick();
    await press('Sign out', within(settings.container));
    await press('Sign out', within(screen.getByRole('dialog')));
    expect(container.textContent).toContain('Antigravity needs you to sign in.');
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

  it('a sign-in that failed gives its reason once, inside the notice', async () => {
    status = { state: 'signed-out' };
    signIn.mockRejectedValueOnce(new Error('No browser could be opened.'));
    await show();
    await press('Sign in with Google');
    expect(screen.getByText('Signing in failed.')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Details'));
    expect(screen.getAllByText('No browser could be opened.')).toHaveLength(1);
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
    status = { state: 'not-installed', installHere: true };
    const first = await show();
    expect(first.container.textContent).toContain("isn't installed");
    expect(screen.getByRole('button', { name: 'Install Antigravity' })).toBeInTheDocument();
    first.unmount();
    status = { state: 'not-installed' }; // macOS, Windows: Google's page
    const mac = await show();
    expect(screen.getByRole('button', { name: 'Open install page' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Install Antigravity' })).toBeNull();
    mac.unmount();
    status = { state: 'not-installed', installHere: true };
    const again = await show();
    expect(again.container.textContent).toContain("isn't installed");
    first.unmount();
    status = { state: 'unknown' };
    const second = await show();
    expect(second.container.textContent).not.toContain('Not signed in');
    expect(screen.getByRole('button', { name: 'Check again' })).toBeInTheDocument();
  });

  it("Install Antigravity runs Google's installer and then shows the sign-in", async () => {
    status = { state: 'not-installed', installHere: true };
    const { container } = await show();
    await press('Install Antigravity');
    expect(install).toHaveBeenCalledOnce();
    expect(openExternal).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Not signed in');
    expect(screen.getByRole('button', { name: 'Sign in with Google' })).toBeInTheDocument();
  });

  it("a failed install shows the installer's own words and the button again", async () => {
    status = { state: 'not-installed', installHere: true };
    installAnswer = { success: false, error: 'Fatal: Unsupported architecture: i686.' };
    const { container } = await show();
    await press('Install Antigravity');
    expect(container.textContent).toContain("Antigravity couldn't be installed. Fatal: Unsupported architecture: i686.");
    expect(screen.getByRole('button', { name: 'Install Antigravity' })).toBeInTheDocument();
  });

  it('asks the first-use notice before installing, then installs with the answer; Cancel installs nothing', async () => {
    status = { state: 'not-installed', installHere: true };
    // The computer says the notice is needed (this window had not heard yet).
    install.mockImplementation(async (o?: { noticeAccepted?: boolean }) => {
      if (!o?.noticeAccepted) return { success: false, notice: 'required', plugin: true };
      status = { state: 'signed-out', installHere: true };
      return { success: true };
    });
    render(<AgyNoticeDialog />);
    await show();
    await press('Install Antigravity');
    expect(screen.getByRole('dialog')).toHaveTextContent('About Antigravity chats');
    await press('Cancel', within(screen.getByRole('dialog')));
    expect(install).toHaveBeenCalledTimes(1);
    await press('Install Antigravity');
    await press('Continue', within(screen.getByRole('dialog')));
    expect(install).toHaveBeenLastCalledWith({ noticeAccepted: true });
    expect(screen.getByRole('button', { name: 'Sign in with Google' })).toBeInTheDocument();
  });

  it('a test copy of the app says it leaves the account alone, and offers no button', async () => {
    for (const state of ['signed-in', 'signed-out'] as const) {
      status = { state, testCopy: true };
      const { container, unmount } = await show();
      expect(container.textContent).toContain("This is a test copy of YouCoded, so it can't sign Antigravity in or out.");
      expect(within(container).queryByRole('button', { name: /^Sign/ })).toBeNull();
      unmount();
    }
  });

  it('a connected browser is sent to the host computer', async () => {
    (window as any).claude.capabilities = REMOTE_SCREEN_CAPABILITIES;
    status = { state: 'unknown' };
    const { container } = await show();
    expect(container.textContent).toContain('Sign in or out from your host computer.');
    expect(screen.queryByRole('button', { name: /Sign|Check/ })).toBeNull();
  });
});
