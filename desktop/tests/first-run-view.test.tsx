// @vitest-environment jsdom
// The setup screen itself: the ways out it offers when something has gone wrong.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import FirstRunView from '../src/renderer/components/FirstRunView';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';
import type { FirstRunState } from '../src/shared/first-run-types';

vi.mock('../src/renderer/components/brand/BrandLockup', () => ({ BrandWordmark: () => null }));
const phone = vi.hoisted(() => ({ app: false }));
vi.mock('../src/renderer/device', async (real) => ({ ...(await real<object>()), inPhoneApp: () => phone.app }));
afterEach(() => { cleanup(); delete (window as any).claude; });

const base: FirstRunState = { currentStep: 'AUTHENTICATE', prerequisites: [], overallProgress: 45, statusMessage: '', authMode: 'none', authComplete: false };

async function view(state: Partial<FirstRunState>, api: Record<string, unknown> = {}) {
  const firstRun = { getState: async () => ({ ...base, ...state }), onStateChanged: () => () => {}, retry: vi.fn(), continueWithoutGit: vi.fn(async () => {}), ...api };
  (window as any).claude = { firstRun, off: () => {}, capabilities: DESKTOP_WINDOW_CAPABILITIES, shell: { openExternal: vi.fn() } };
  render(<FirstRunView onComplete={() => {}} />);
  await act(async () => {});
  return firstRun;
}

describe('Git will not install', () => {
  const failed = (name: string) => ({ currentStep: 'INSTALL_PREREQUISITES' as const, lastError: 'nope', prerequisites: [{ name, displayName: name, status: 'failed' as const }] });

  it('offers to continue without it', async () => {
    const api = await view(failed('git'));
    fireEvent.click(screen.getByRole('button', { name: 'Continue without Git' }));
    expect(api.continueWithoutGit).toHaveBeenCalled();
  });

  it('offers that for no other failure', async () => {
    await view(failed('node'));
    expect(screen.queryByRole('button', { name: 'Continue without Git' })).toBeNull();
  });
});

describe('the API key page', () => {
  const openKeyPage = async (api: Record<string, unknown>) => {
    const firstRun = await view({ authMode: 'apikey' }, api);
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk-ant-api03-abcdefgh' } });
    return firstRun;
  };

  it('says it is checking, and cannot be pressed twice', async () => {
    const submitApiKey = vi.fn(() => new Promise<void>(() => {}));
    await openKeyPage({ submitApiKey });
    fireEvent.click(screen.getByRole('button', { name: 'Verify & Continue' }));
    const busy = screen.getByRole('button', { name: 'Checking…' }) as HTMLButtonElement;
    expect(busy.disabled).toBe(true);
    fireEvent.click(busy);
    expect(submitApiKey).toHaveBeenCalledTimes(1);
  });

  it('Back asks setup to drop the key error', async () => {
    const cancelAuth = vi.fn(async () => {});
    await openKeyPage({ cancelAuth });
    fireEvent.click(screen.getByRole('button', { name: 'Back to sign-in' }));
    expect(cancelAuth).toHaveBeenCalled();
  });
});

describe('offline', () => {
  const offline = { lastError: 'No internet connection. Connect, then try again.', lastErrorOffline: true };
  const open = async (title: string) => { await view(offline); fireEvent.click(screen.getByText(title)); };

  it('keeps the local model, which needs no internet', async () => {
    await open('Free, on this computer');
    expect(screen.getByRole('button', { name: 'Use a local model' })).toBeTruthy();
    expect(screen.queryByText(/No internet connection/)).toBeNull();
  });

  it('keeps the API key page beside the notice', async () => {
    await open('Pay as you go');
    expect(screen.getByText(/No internet connection/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Use an API key' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Log in with OpenRouter' })).toBeNull();
  });
});

describe('while Claude Code installs', () => {
  const installing = { authMode: 'oauth' as const, prerequisites: [{ name: 'claude', displayName: 'Claude Code', status: 'installing' as const }] };

  it.each([
    ['the plain line', {}],
    ['the progress card', { claudeInstall: { stage: 'download' as const, ratio: 0.2, mb: 100 } }],
  ])('%s has a Cancel', async (_name, extra) => {
    const cancelAuth = vi.fn(async () => {});
    await view({ ...installing, ...extra }, { cancelAuth });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(cancelAuth).toHaveBeenCalled();
  });
});

it('a reopened setup tells the app it is not a new install', async () => {
  vi.useFakeTimers();
  try {
    const done = vi.fn();
    const state = { ...base, currentStep: 'COMPLETE' as const, reopened: true };
    (window as any).claude = { firstRun: { getState: async () => state, onStateChanged: () => () => {} }, off: () => {}, capabilities: DESKTOP_WINDOW_CAPABILITIES };
    render(<FirstRunView onComplete={done} />);
    await act(async () => {});
    act(() => { vi.advanceTimersByTime(1500); });
    expect(done).toHaveBeenCalledWith(true);
  } finally { vi.useRealTimers(); }
});

describe('the Installing Antigravity screen', () => {
  it('has a Cancel that returns to the choices, and a later finish does not start the Google sign-in', async () => {
    let finish!: (r: unknown) => void;
    const startAuth = vi.fn();
    const install = vi.fn(() => new Promise((r) => { finish = r; }));
    const antigravity = { status: async () => ({ state: 'not-installed', installHere: true }), install };
    await view({}, { startAuth });
    // The bridge the screen reads is the one view() built; add Antigravity and draw it again.
    cleanup();
    (window as any).claude.antigravity = antigravity;
    render(<FirstRunView onComplete={() => {}} />);
    await act(async () => {});
    const press = async () => {
      if (!screen.queryByRole('button', { name: /Google Antigravity/ })) fireEvent.click(screen.getByRole('button', { name: /A plan you already pay for/ }));
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Google Antigravity/ })); });
    };
    await press();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText('Installing Antigravity…')).toBeNull();
    // Pressing it again goes back to the same download rather than starting a second.
    await press();
    expect(screen.getByText('Installing Antigravity…')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await act(async () => { finish({ success: true }); });
    expect(install).toHaveBeenCalledTimes(1);
    expect(startAuth).not.toHaveBeenCalled();
  });
});

describe('a failed Antigravity install', () => {
  it('says why above the ways to sign in, with Try again', async () => {
    const install = vi.fn(async () => ({ success: false, error: 'Disk full.' }));
    await view({});
    cleanup();
    (window as any).claude.antigravity = { status: async () => ({ state: 'not-installed', installHere: true }), install };
    render(<FirstRunView onComplete={() => {}} />);
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: /A plan you already pay for/ }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Google Antigravity/ })); });
    const reason = screen.getByText('Antigravity couldn\'t be installed. Disk full.');
    const firstChoice = screen.queryByRole('button', { name: /A plan you already pay for/ }) ?? screen.getByRole('button', { name: /Google Antigravity/ });
    expect(reason.compareDocumentPosition(firstChoice) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
    expect(install).toHaveBeenCalledTimes(2);
  });
});

describe('signing in again on an existing install', () => {
  const line = 'Nothing is ready to answer you. Choose one to keep chatting.';

  it('says why the sign-in screen is back', async () => {
    await view({ reopened: true });
    expect(screen.getByText(line)).toBeTruthy();
  });

  it('says nothing of the kind to someone setting up for the first time', async () => {
    await view({});
    expect(screen.queryByText(line)).toBeNull();
  });
});

describe('the last screen only promises a tour that will happen', () => {
  const promise = /show you around/;
  afterEach(() => { phone.app = false; });

  it('promises it to a new computer install', async () => {
    await view({ currentStep: 'COMPLETE' });
    expect(screen.getByText(promise)).toBeTruthy();
  });

  it.each([['someone signing in again', { reopened: true }, false], ['the phone app', {}, true]])('not to %s', async (_who, extra, onPhone) => {
    phone.app = onPhone;
    await view({ currentStep: 'COMPLETE', ...extra });
    expect(screen.getByText("You're all set")).toBeTruthy();
    expect(screen.queryByText(promise)).toBeNull();
  });
});

describe('Enter submits setup’s two text fields', () => {
  it('the API key, once, however often it is pressed', async () => {
    const submitApiKey = vi.fn(() => new Promise<void>(() => {}));
    await view({ authMode: 'apikey' }, { submitApiKey });
    const box = screen.getByLabelText('API key');
    fireEvent.change(box, { target: { value: 'sk-ant-api03-abcdefgh' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(submitApiKey).toHaveBeenCalledTimes(1);
  });

  it('a local app’s address', async () => {
    const connectLocalApp = vi.fn(async () => ({ ok: true }));
    await view({}, { connectLocalApp });
    (window as any).claude.models = { detectEndpoints: async () => [] };
    fireEvent.click(screen.getByText('Free, on this computer'));
    fireEvent.click(screen.getByRole('button', { name: 'Use a local model' }));
    fireEvent.click(screen.getByRole('button', { name: 'Use an app on this computer' }));
    await act(async () => {});
    const box = screen.getByLabelText('Enter the app’s address');
    fireEvent.change(box, { target: { value: 'http://localhost:11434' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(connectLocalApp).toHaveBeenCalledWith('http://localhost:11434', 'http://localhost:11434');
  });
});

describe('a sign-in that failed', () => {
  const failed = { lastError: "You signed in, but didn't allow YouCoded to use your ChatGPT plan.", prerequisites: [{ name: 'auth', displayName: 'Sign in', status: 'failed' as const }] };

  it('gives its reason in the open, above the ways to sign in', async () => {
    await view(failed);
    const reason = screen.getByText(failed.lastError);
    expect(screen.queryByRole('button', { name: 'Show details' })).toBeNull();
    expect(reason.compareDocumentPosition(screen.getByText('Pay as you go')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('keeps a failed status read\'s raw text folded', async () => {
    await view({ ...failed, lastError: 'Couldn’t check the sign-in: spawn claude ENOENT' });
    expect(screen.queryByText('Couldn’t check the sign-in: spawn claude ENOENT')).toBeNull();
    expect(screen.getByRole('button', { name: 'Show details' })).toBeTruthy();
  });

  it('All options asks setup to drop it', async () => {
    const cancelAuth = vi.fn(async () => {});
    await view(failed, { cancelAuth });
    fireEvent.click(screen.getByText('Pay as you go'));
    fireEvent.click(screen.getByRole('button', { name: '‹ All options' }));
    expect(cancelAuth).toHaveBeenCalled();
  });
});

describe('a cancelled sign-in whose install is still finishing', () => {
  it('leaves Try again usable for the sign-in that failed after it', async () => {
    const api = await view({
      lastError: 'nope',
      prerequisites: [
        { name: 'claude', displayName: 'Claude Code', status: 'installing' },
        { name: 'auth', displayName: 'Sign in', status: 'failed' },
      ],
    });
    const again = screen.getByRole('button', { name: 'Try again' }) as HTMLButtonElement;
    expect(again.disabled).toBe(false);
    fireEvent.click(again);
    expect(api.retry).toHaveBeenCalled();
  });
});
