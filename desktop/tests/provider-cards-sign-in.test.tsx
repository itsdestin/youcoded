// @vitest-environment jsdom
// Settings → Cloud providers: what a sign-in card shows while the browser is open and after it ends.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { ChatGptBlock, ClaudeCodeBlock, OpenRouterBlock } from '../src/renderer/components/ModelProviderBlocks';
import { ProviderSignInCard } from '../src/renderer/components/SignInNotices';
import { cancelSignIn, markSignedIn, resetSignIn, useSignInPhase } from '../src/renderer/state/provider-sign-in-store';

let status: any;
const chatgpt = {
  supported: true,
  status: vi.fn(async () => status),
  // Main has not made its round yet when the card first re-reads.
  signIn: vi.fn(async () => true),
  cancelSignIn: vi.fn(async () => true),
  signOut: vi.fn(async () => true),
};

beforeEach(() => {
  status = { state: 'signed-out' };
  (window as any).claude = {
    capabilities: { openExternal: true },
    chatgpt,
    network: { check: async () => ({ online: true }) },
    shell: { openExternal: vi.fn() },
  };
});
afterEach(() => {
  cancelSignIn('chatgpt');
  resetSignIn('chatgpt');
  cleanup();
  vi.clearAllMocks();
  delete (window as any).claude;
});

describe('the ChatGPT card while the browser is open', () => {
  it('shows the waiting line and a Cancel that ends the shared sign-in', async () => {
    render(<ChatGptBlock />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in with ChatGPT' }));
    expect(await screen.findByText('Waiting for the browser…')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(chatgpt.cancelSignIn).toHaveBeenCalled();
    expect(await screen.findByRole('button', { name: 'Sign in with ChatGPT' })).toBeInTheDocument();
  });

  it('a sign-in that fails in the browser ends the spinner with a failure notice', async () => {
    render(<ChatGptBlock />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in with ChatGPT' }));
    await screen.findByText('Waiting for the browser…');
    status = { state: 'signed-out', signInFailed: 'access_denied' };
    expect(await screen.findByText('Signing in failed.', undefined, { timeout: 4000 })).toBeInTheDocument();
    expect(screen.queryByText('Waiting for the browser…')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Details'));
    expect(screen.getByText('access_denied')).toBeInTheDocument();
  });
});

describe('the ChatGPT card after signing out', () => {
  it('offers Sign in again when the sign-in happened while the card was open', async () => {
    status = { state: 'signed-in', email: 'a@example.com', plan: 'plus' };
    chatgpt.signOut.mockImplementationOnce(async () => { status = { state: 'signed-out' }; return true; });
    render(<ChatGptBlock />);
    await screen.findByRole('button', { name: 'Sign out' });
    act(() => markSignedIn('chatgpt'));
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(await screen.findByRole('button', { name: 'Sign in with ChatGPT' })).toBeInTheDocument();
  });
});

describe('coming back to the app during a ChatGPT sign-in', () => {
  const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const goAndComeBack = async () => {
    render(<ChatGptBlock />);
    await tick(0);
    status = { state: 'waiting' }; // main's round, open from here on
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with ChatGPT' }));
    await tick(9000);
    fireEvent.focus(window);
    await tick(3000);
  };

  it('offers Sign in again without ending the round, and shows a late finish', async () => {
    await goAndComeBack();
    expect(chatgpt.cancelSignIn).not.toHaveBeenCalled();
    expect(screen.queryByText('Waiting for the browser…')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign in with ChatGPT' })).toBeInTheDocument();
    status = { state: 'signed-in', email: 'a@example.com', plan: 'plus' };
    await tick(2000);
    expect(screen.getByText('Signed in as a@example.com')).toBeInTheDocument();
  });

  it('pressing Sign in again goes back to the same round', async () => {
    await goAndComeBack();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with ChatGPT' }));
    await tick(100);
    expect(chatgpt.signIn).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Waiting for the browser…')).toBeInTheDocument();
  });
});

describe('the Claude Code card when the sign-in state could not be read', () => {
  it('offers Check again, and reads again on returning to the app', async () => {
    let answer = { state: 'unknown' } as Record<string, unknown>;
    const read = vi.fn(async () => answer);
    (window as any).claude = { capabilities: { openExternal: true }, claudeCode: { status: read }, on: { statusData: () => () => {} }, off: () => {}, shell: { openExternal: vi.fn() } };
    render(<ClaudeCodeBlock onCloseParent={() => {}} />);
    const again = await screen.findByRole('button', { name: 'Check again' });
    const before = read.mock.calls.length;
    await act(async () => { fireEvent.click(again); });
    expect(read.mock.calls.length).toBe(before + 1);
    answer = { state: 'signed-out' };
    await act(async () => { fireEvent.focus(window); });
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Check again' })).not.toBeInTheDocument();
  });
});

const orRow = { id: 'openrouter', type: 'openrouter', label: 'OpenRouter', enabled: true, builtIn: true, hasKey: true, ready: true, connectedVia: 'key', health: { verdict: 'rejected' } };

/** The Settings card with the chat's card for the same provider beside it. */
function stubOpenRouter(over: Record<string, unknown> = {}) {
  let signInState: any = { state: 'idle' };
  (window as any).claude = {
    capabilities: { openExternal: true },
    network: { check: async () => ({ online: true }) },
    shell: { openExternal: vi.fn() },
    native: { supported: false },
    providers: { list: vi.fn(async () => [orRow]), test: vi.fn(async () => ({ ok: true, message: 'Connected.', verdict: 'verified' })), setKey: vi.fn(async () => {}) },
    openrouter: {
      supported: true,
      status: vi.fn(async () => signInState),
      signIn: vi.fn(async () => { signInState = { state: 'waiting' }; return true; }),
      cancelSignIn: vi.fn(async () => { signInState = { state: 'idle', cancelled: true }; return true; }),
    },
    ...over,
  };
  return (window as any).claude;
}
const card = () => render(<><ProviderSignInCard provider="openrouter" onPasteKey={() => {}} /><OpenRouterBlock /></>);

describe('the OpenRouter card and the chat', () => {
  afterEach(() => { cancelSignIn('openrouter'); resetSignIn('openrouter'); });

  it('saving a new key in Settings turns the chat card to success', async () => {
    stubOpenRouter();
    card();
    await screen.findByText("OpenRouter didn't accept this key."); // the row has loaded
    fireEvent.click(screen.getByRole('button', { name: 'API Key' }));
    fireEvent.change(await screen.findByLabelText('API key'), { target: { value: 'sk-or-v1-new' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    expect(await screen.findByText('Sign in successful. Send another message to continue.')).toBeInTheDocument();
  });

  it("Cancel in Settings ends the chat's sign-in without calling it a success", async () => {
    const claude = stubOpenRouter({ providers: { list: async () => [{ ...orRow, connectedVia: 'browser' }], test: async () => ({ ok: false }) } });
    card();
    fireEvent.click((await screen.findAllByRole('button', { name: 'Sign in with OpenRouter' }))[0]);
    await screen.findByText('Browser opened, please continue to sign in.');
    const [, settingsCancel] = screen.getAllByRole('button', { name: 'Cancel' });
    fireEvent.click(settingsCancel);
    expect(claude.openrouter.cancelSignIn).toHaveBeenCalled();
    expect(screen.queryByText('Browser opened, please continue to sign in.')).not.toBeInTheDocument();
    expect(screen.queryByText(/Sign in successful/)).not.toBeInTheDocument();
  });

  it('a sign-in cancelled from another window is not reported as success', async () => {
    const claude = stubOpenRouter();
    render(<ProviderSignInCard provider="openrouter" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in with OpenRouter' }));
    await screen.findByText('Browser opened, please continue to sign in.');
    await claude.openrouter.cancelSignIn();
    expect(await screen.findByText('Signing in failed.', undefined, { timeout: 4000 })).toBeInTheDocument();
  });

  it('a list that cannot be read offers Try again instead of dead buttons', async () => {
    const list = vi.fn(async () => { throw new Error('connection dropped'); });
    stubOpenRouter({ providers: { list, test: vi.fn() } });
    render(<OpenRouterBlock />);
    const retry = await screen.findByRole('button', { name: 'Try again' });
    expect(screen.queryByText('Not connected')).not.toBeInTheDocument();
    list.mockImplementation((async () => [orRow]) as any);
    fireEvent.click(retry);
    expect(await screen.findByText("OpenRouter didn't accept this key.")).toBeInTheDocument();
  });

  it.each(['offline', 'failed'] as const)('an old %s sign-in notice is gone when the card is opened again', async (kind) => {
    const claude = stubOpenRouter({ providers: { list: async () => [{ ...orRow, connectedVia: 'browser' }], test: async () => ({ ok: false }) } });
    if (kind === 'offline') claude.network.check = async () => ({ online: false });
    else claude.openrouter.signIn = async () => { throw new Error('The sign-in page would not open.'); };
    const text = kind === 'offline' ? 'No internet connection. Connect, then try again.' : 'The sign-in page would not open.';
    const first = render(<OpenRouterBlock />);
    await screen.findByText("OpenRouter didn't accept this key."); // the loaded row's buttons replace the first ones
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with OpenRouter' }));
    await screen.findByText(text);
    first.unmount();
    render(<OpenRouterBlock />);
    await screen.findByText("OpenRouter didn't accept this key.");
    expect(screen.queryByText(text)).not.toBeInTheDocument();
  });

  it('opening the Settings card again leaves a successful sign-in in the chat alone', async () => {
    stubOpenRouter();
    markSignedIn('openrouter');
    const Phase = () => <p>phase: {useSignInPhase('openrouter').phase}</p>;
    render(<><OpenRouterBlock /><Phase /></>);
    await screen.findByText("OpenRouter didn't accept this key.");
    expect(screen.getByText('phase: signed-in')).toBeInTheDocument();
  });
});

describe('the ChatGPT card when signed in', () => {
  it('can refresh the model list, so a newly upgraded plan does not wait', async () => {
    status = { state: 'signed-in', email: 'a@b.c', plan: 'plus' };
    const refreshCatalog = vi.fn(async () => ({ added: 1, failed: [] }));
    (window as any).claude.providers = { refreshCatalog };
    render(<ChatGptBlock />);
    const button = await screen.findByRole('button', { name: 'Check for new models' });
    await act(async () => { fireEvent.click(button); });
    expect(refreshCatalog).toHaveBeenCalledTimes(1);
  });

  it('offers no refresh where the bridge cannot do it', async () => {
    status = { state: 'signed-in', email: 'a@b.c', plan: 'plus' };
    render(<ChatGptBlock />);
    await screen.findByRole('button', { name: 'Sign out' });
    expect(screen.queryByRole('button', { name: 'Check for new models' })).toBeNull();
  });
});
