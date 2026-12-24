// @vitest-environment jsdom
// The quit warning: pins the switch's default and behaviour. The wording and layout are frozen (see
// QuitSessionsPrompt.tsx).
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import QuitSessionsPrompt from '../src/renderer/components/QuitSessionsPrompt';

afterEach(cleanup);

describe('QuitSessionsPrompt', () => {
  it('shows Destin\'s dictated copy, with the session count filled in', () => {
    render(<QuitSessionsPrompt count={3} onCancel={() => {}} onConfirm={() => {}} />);
    expect(screen.getByText('You have 3 active sessions - proceed?')).toBeInTheDocument();
    expect(screen.getByText(
      'Closing this window will end your active sessions. Would you like an offer to resume these sessions the next time you launch YouCoded?',
    )).toBeInTheDocument();
  });

  it('singularizes the count for exactly one session', () => {
    render(<QuitSessionsPrompt count={1} onCancel={() => {}} onConfirm={() => {}} />);
    expect(screen.getByText('You have 1 active session - proceed?')).toBeInTheDocument();
  });

  it('"Resume on Next Launch?" starts OFF (design Q-default)', () => {
    render(<QuitSessionsPrompt count={2} onCancel={() => {}} onConfirm={() => {}} />);
    const toggle = screen.getByRole('switch', { name: 'Resume on Next Launch?' });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
  });

  it('Close window passes the switch\'s value: off by default', () => {
    const onConfirm = vi.fn();
    render(<QuitSessionsPrompt count={2} onCancel={() => {}} onConfirm={onConfirm} />);
    fireEvent.click(screen.getByRole('button', { name: 'Close window' }));
    expect(onConfirm).toHaveBeenCalledWith(false);
  });

  it('flipping the switch on and confirming passes reopen:true', () => {
    const onConfirm = vi.fn();
    render(<QuitSessionsPrompt count={2} onCancel={() => {}} onConfirm={onConfirm} />);
    fireEvent.click(screen.getByRole('switch', { name: 'Resume on Next Launch?' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close window' }));
    expect(onConfirm).toHaveBeenCalledWith(true);
  });

  it('the ✕ cancels without confirming', () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    render(<QuitSessionsPrompt count={2} onCancel={onCancel} onConfirm={onConfirm} />);
    fireEvent.click(screen.getByRole('button', { name: 'Close Close window' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });
});

describe('chats that have not left this computer', () => {
  it('are mentioned only when there are some', () => {
    const none = render(<QuitSessionsPrompt count={1} onCancel={() => {}} onConfirm={() => {}} />);
    expect(none.queryByText('Offline - some chats may not have synced.')).toBeNull();
    none.unmount();
    const some = render(<QuitSessionsPrompt count={1} unsynced onCancel={() => {}} onConfirm={() => {}} />);
    expect(some.getByText('Offline - some chats may not have synced.')).toBeTruthy();
    some.unmount();
  });
});
