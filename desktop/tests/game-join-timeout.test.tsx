// @vitest-environment jsdom
// Accepting a challenge the friend already cancelled: after two minutes the lobby comes back and says why.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';
import { useEffect } from 'react';
import { GameProvider, useGameDispatch } from '../src/renderer/state/game-context';
import GameLobby from '../src/renderer/components/game/GameLobby';

vi.mock('../src/renderer/state/account-context', () => ({ useAccount: () => ({ signedIn: true }) }));
vi.mock('../src/renderer/components/game/useFriends', () => ({ useFriends: () => ({ merged: [], error: null }) }));

afterEach(() => { cleanup(); vi.useRealTimers(); });

function Joining() {
  const dispatch = useGameDispatch();
  useEffect(() => {
    dispatch({ type: 'PARTY_CONNECTED', username: 'me' });
    dispatch({ type: 'JOINING_GAME', code: 'AB12' });
  }, [dispatch]);
  return null;
}

describe('joining a game that never starts', () => {
  it('returns to the lobby and says the game did not start', async () => {
    vi.useFakeTimers();
    (window as any).claude = {};
    const connection = { leaveGame: vi.fn() } as any;
    render(<GameProvider><Joining /><GameLobby connection={connection} gameId="connect-four" /></GameProvider>);
    expect(screen.getByText('Joining the game…')).toBeTruthy();
    await act(async () => { vi.advanceTimersByTime(120_000); });
    expect(connection.leaveGame).toHaveBeenCalled();
    expect(screen.getByText("The game didn't start.")).toBeTruthy();
  });
});
