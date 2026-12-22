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
