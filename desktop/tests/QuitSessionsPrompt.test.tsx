// @vitest-environment jsdom
// The in-app quit warning: what it counts, what it says and what each button does.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import QuitSessionsPrompt from '../src/renderer/components/QuitSessionsPrompt';

afterEach(cleanup);

describe('QuitSessionsPrompt', () => {
  it('shows the session count, singular for exactly one', () => {
    render(<QuitSessionsPrompt count={3} onCancel={() => {}} onConfirm={() => {}} />);
    expect(screen.getByText(/\b3\b/)).toBeInTheDocument();
    cleanup();
    render(<QuitSessionsPrompt count={1} onCancel={() => {}} onConfirm={() => {}} />);
    const one = screen.getByText(/\b1\b/);
    expect(one).toBeInTheDocument();
    expect(one.textContent).not.toMatch(/sessions/); // singular: the plural form is not used for exactly one
  });

  it('asks nothing about reopening, and Close window confirms', () => {
    const onConfirm = vi.fn();
    render(<QuitSessionsPrompt count={2} onCancel={() => {}} onConfirm={onConfirm} />);
    expect(screen.queryByRole('switch')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Close window' }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('the ✕ cancels without confirming', () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    render(<QuitSessionsPrompt count={2} onCancel={onCancel} onConfirm={onConfirm} />);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('says restart, not close, when Settings asked for a restart', () => {
    render(<QuitSessionsPrompt count={1} reason="restart" onCancel={() => {}} onConfirm={() => {}} />);
    expect(screen.getByRole('button', { name: 'Restart' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Restart YouCoded' })).toBeTruthy();
  });
});

describe('chats that have not left this computer', () => {
  it('are mentioned only when there are some', () => {
    const none = render(<QuitSessionsPrompt count={1} onCancel={() => {}} onConfirm={() => {}} />);
    expect(none.queryByText(/may not have synced/)).toBeNull();
    none.unmount();
    const some = render(<QuitSessionsPrompt count={1} unsynced onCancel={() => {}} onConfirm={() => {}} />);
    expect(some.getByText(/may not have synced/)).toBeTruthy();
  });
});
