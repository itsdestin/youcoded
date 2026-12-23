// @vitest-environment jsdom
// The setup screen itself: the ways out it offers when something has gone wrong.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import FirstRunView from '../src/renderer/components/FirstRunView';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';
import type { FirstRunState } from '../src/shared/first-run-types';

vi.mock('../src/renderer/components/brand/BrandLockup', () => ({ BrandWordmark: () => null }));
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
