// @vitest-environment jsdom
// Checking a key takes seconds: the key page says so, takes Enter, and Back stops the check.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, fireEvent, screen, act } from '@testing-library/react';
import { ApiKeySetup } from '../src/renderer/components/first-run/ApiKeySetup';

afterEach(() => { cleanup(); delete (window as any).claude; });

function open() {
  const cancelAuth = vi.fn();
  (window as any).claude = { firstRun: { cancelAuth } };
  let done!: () => void;
  const onSubmit = vi.fn(() => new Promise<void>((r) => { done = r; }));
  const onBack = vi.fn();
  render(<ApiKeySetup onBack={onBack} onSubmit={onSubmit} />);
  const input = screen.getByLabelText('API key');
  fireEvent.change(input, { target: { value: 'sk-ant-0123456789' } });
  return { cancelAuth, onSubmit, onBack, input, finish: () => act(async () => { done(); }) };
}

describe('setup: checking an API key', () => {
  it('Enter submits once, says it is checking, and disables the button until the answer', async () => {
    const t = open();
    fireEvent.keyDown(t.input, { key: 'Enter' });
    fireEvent.keyDown(t.input, { key: 'Enter' });
    expect(t.onSubmit).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Checking your key…')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Verify & Continue' }) as HTMLButtonElement).disabled).toBe(true);
    await t.finish();
    expect(screen.queryByText('Checking your key…')).toBeNull();
  });

  it('Back during the check cancels it; Back otherwise cancels nothing', () => {
    const idle = open();
    fireEvent.click(screen.getByRole('button', { name: 'Back to sign-in' }));
    expect(idle.cancelAuth).not.toHaveBeenCalled();
    cleanup();
    const t = open();
    fireEvent.click(screen.getByRole('button', { name: 'Verify & Continue' }));
    fireEvent.click(screen.getByRole('button', { name: 'Back to sign-in' }));
    expect(t.cancelAuth).toHaveBeenCalledTimes(1);
    expect(t.onBack).toHaveBeenCalled();
  });
});
