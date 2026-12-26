// @vitest-environment jsdom
// The friends panel signed out: one sign-in card at the TOP of the Games list. Signed-in behaviour is in
// friends-screen.test.tsx.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const h = vi.hoisted(() => ({ startSignIn: vi.fn(), signInPending: false, signInError: null as string | null }));

vi.mock('../src/renderer/state/game-context', () => ({
  useGameState: () => ({ connected: false, partyError: null, username: '', onlineUsers: [] }),
  useGameDispatch: () => vi.fn(),
}));
vi.mock('../src/renderer/state/account-context', async (orig) => ({
  ...(await orig<object>()),
  useAccount: () => ({ signedIn: false, user: null, signInPending: h.signInPending, signInError: h.signInError, startSignIn: h.startSignIn }),
}));

import FriendsPanel from '../src/renderer/components/game/FriendsPanel';

afterEach(() => { cleanup(); h.startSignIn.mockClear(); h.signInPending = false; h.signInError = null; });

describe('friends panel, signed out', () => {
  it('the Sign in button starts sign-in', () => {
    render(<FriendsPanel social="online" onRetry={vi.fn()} />);
    const button = screen.getByRole('button', { name: 'Sign in' });
    fireEvent.click(button);
    expect(h.startSignIn).toHaveBeenCalledTimes(1);
    // Signed out, the only way in is signing in; there is no play-without-an-account option.
    expect(screen.queryByText(/play without an account/i)).toBeNull();
  });

  it('shows a failed sign-in instead of swallowing it', () => {
    h.signInError = 'Sign-in failed: the browser was closed.';
    render(<FriendsPanel social="online" onRetry={vi.fn()} />);
    expect(screen.getByText(/the browser was closed/)).toBeInTheDocument();
  });
});
