// @vitest-environment jsdom
// First run's "Use an API key" page while the key is being checked.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { ApiKeySetup } from '../src/renderer/components/first-run/ApiKeySetup';

afterEach(cleanup);

describe('Use an API key', () => {
  it('Enter checks the key once, and only Back can be pressed until the check is over', async () => {
    let done!: () => void;
    const onSubmit = vi.fn(() => new Promise<void>((r) => { done = r; }));
    render(<ApiKeySetup onBack={() => {}} onSubmit={onSubmit} />);
    const box = screen.getByLabelText('API key');
    fireEvent.change(box, { target: { value: 'sk-ant-api03-abcdef' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Checking…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Back to sign-in' })).toBeEnabled();
    done();
    expect(await screen.findByRole('button', { name: 'Verify & Continue' })).toBeEnabled();
  });
});
