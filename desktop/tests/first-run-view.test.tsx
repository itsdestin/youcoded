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
