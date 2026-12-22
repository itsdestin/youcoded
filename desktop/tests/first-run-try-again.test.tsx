// @vitest-environment jsdom
// "Setup stopped" after a failed sign-in step: Try again must run that step, not flash back to the choices.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, fireEvent, screen, act } from '@testing-library/react';
import FirstRunView from '../src/renderer/components/FirstRunView';
import { INITIAL_PREREQUISITES, type FirstRunState } from '../src/shared/first-run-types';

const state = (over: Partial<FirstRunState>, rows: Record<string, string> = {}): FirstRunState => ({
  currentStep: 'AUTHENTICATE', overallProgress: 40, statusMessage: '', authMode: 'none', authComplete: false,
  prerequisites: INITIAL_PREREQUISITES.map((p) => ({ ...p, status: (rows[p.name] ?? p.status) as never })),
  ...over,
});

async function mount(first: FirstRunState) {
  const firstRun = {
    getState: vi.fn(async () => first),
    onStateChanged: vi.fn((cb: (s: FirstRunState) => void) => { push = cb; return cb; }),
    retry: vi.fn(), startAuth: vi.fn(), cancelAuth: vi.fn(), submitApiKey: vi.fn(),
  };
  (window as any).claude = { firstRun, off: vi.fn(), chatgpt: { supported: true }, shell: { openExternal: vi.fn() } };
  await act(async () => { render(<FirstRunView onComplete={() => {}} />); });
  return firstRun;
}
let push: (s: FirstRunState) => void;
const tryAgain = () => fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
afterEach(() => { cleanup(); delete (window as any).claude; });

describe('Setup stopped: Try again', () => {
  it.each(['claude', 'node'])('a failed %s install starts the Claude sign-in again', async (row) => {
    const api = await mount(state({ lastError: 'Failed to install' }, { [row]: 'failed' }));
    tryAgain();
    expect(api.startAuth).toHaveBeenCalledWith('oauth');
    expect(api.retry).not.toHaveBeenCalled();
  });

  it('a failed sign-in repeats the one that was pressed', async () => {
    const api = await mount(state({}));
    fireEvent.click(screen.getByText('A plan you already pay for'));
    fireEvent.click(screen.getByRole('button', { name: 'Log in with Claude' }));
    await act(async () => { push(state({ lastError: 'Timed out' }, { auth: 'failed' })); });
    api.startAuth.mockClear();
    tryAgain();
    expect(api.startAuth).toHaveBeenCalledWith('oauth');
    expect(api.retry).not.toHaveBeenCalled();
  });

  it('a failed install during setup itself re-runs setup', async () => {
    const api = await mount(state({ currentStep: 'INSTALL_PREREQUISITES', lastError: 'no' }, { git: 'failed' }));
    tryAgain();
    expect(api.retry).toHaveBeenCalled();
    expect(api.startAuth).not.toHaveBeenCalled();
  });
});

describe('Installing Claude Code', () => {
  it.each([
    ['the status line', {}],
    ['the progress card', { claudeInstall: { stage: 'download', ratio: 0.5, mb: 200 } }],
  ])('%s has a Cancel button', async (_which, extra) => {
    const api = await mount(state({ authMode: 'oauth', ...(extra as object) }, { claude: 'installing' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(api.cancelAuth).toHaveBeenCalled();
  });
});

describe('after a sign-in found no internet', () => {
  it('the free local-model page still offers its button', async () => {
    await mount(state({ lastError: 'No internet', lastErrorOffline: true }));
    fireEvent.click(screen.getByText('Free, on this computer'));
    expect(screen.getByRole('button', { name: 'Use a local model' })).toBeTruthy();
    expect(screen.queryByText(/No internet connection/)).toBeNull();
  });
});
