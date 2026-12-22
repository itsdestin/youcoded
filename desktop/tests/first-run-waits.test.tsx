// @vitest-environment jsdom
// The setup screen's waits can be seen and left.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import FirstRunView from '../src/renderer/components/FirstRunView';
import type { FirstRunState } from '../src/shared/first-run-types';

afterEach(cleanup);

async function open(over: Partial<FirstRunState>, submitApiKey = vi.fn(async () => {})) {
  const state = { currentStep: 'AUTHENTICATE', prerequisites: [], overallProgress: 100, statusMessage: '', authMode: 'none', authComplete: false, ...over };
  const firstRun = { getState: vi.fn(async () => state), onStateChanged: vi.fn(() => () => {}), startAuth: vi.fn(), submitApiKey, retry: vi.fn(), cancelAuth: vi.fn() };
  (window as any).claude = { capabilities: {}, firstRun, off: vi.fn() };
  await act(async () => { render(<FirstRunView onComplete={vi.fn()} />); });
  return firstRun;
}

describe('setup while Claude Code installs', () => {
  const installing = { authMode: 'oauth' as const, prerequisites: [{ name: 'claude', status: 'installing' }] as any };
  it.each([
    ['the desktop', {}],
    ['an iPhone, with its progress bar', { claudeInstall: { stage: 'download', ratio: 0.5 } as any }],
  ])('can be cancelled on %s', async (_where, more) => {
    const firstRun = await open({ ...installing, ...more });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(firstRun.cancelAuth).toHaveBeenCalled();
  });
});

describe('setup checking an API key', () => {
  it('says so and cannot be pressed twice until the answer', async () => {
    let answer!: () => void;
    const submit = vi.fn(() => new Promise<void>((r) => { answer = r; }));
    await open({ authMode: 'apikey' }, submit);
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk-or-v1-abcdefgh' } });
    const go = () => screen.getByRole('button', { name: 'Verify & Continue' }) as HTMLButtonElement;
    fireEvent.click(go());
    expect(screen.getByText('Checking your key…')).toBeTruthy();
    expect(go().disabled).toBe(true);
    fireEvent.click(go());
    expect(submit).toHaveBeenCalledTimes(1);

    await act(async () => { answer(); });
    expect(screen.queryByText('Checking your key…')).toBeNull();
    expect(go().disabled).toBe(false);
  });
});
