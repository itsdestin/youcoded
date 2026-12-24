// @vitest-environment jsdom
// A challenge for a different game than the open lobby must move to that game's lobby,
// once, without trapping the player (Back still reaches the picker).
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const dispatched = vi.hoisted(() => vi.fn());
const gameState: Record<string, unknown> = {
  screen: 'lobby', connected: true, username: 'me', onlineUsers: [], partyError: null,
  challengeFrom: { id: 'u2', name: 'Pat', handle: 'pat' }, challengeCode: 'ABC', challengeGame: 'chess',
};
vi.mock('../src/renderer/state/game-context', () => ({
  useGameState: () => gameState,
  useGameDispatch: () => dispatched,
}));
vi.mock('../src/renderer/state/account-context', () => ({
  useAccount: () => ({ signedIn: false, startSignIn: () => {} }),
}));
vi.mock('../src/renderer/state/theme-context', () => ({
  useTheme: () => ({ applyGameDefaultWidth: () => {} }),
}));
vi.mock('../src/renderer/hooks/useMatchReport', () => ({ useMatchReport: () => {} }));
vi.mock('../src/renderer/components/game/GameLobby', () => ({ default: () => <div>LOBBY</div> }));
vi.mock('../src/renderer/components/game/FriendsPanel', () => ({ default: () => <div>FRIENDS</div> }));
vi.mock('../src/renderer/components/game/ChessBoard', () => ({ default: () => null }));
vi.mock('../src/renderer/components/game/ConnectFourBoard', () => ({ default: () => null }));
vi.mock('../src/renderer/components/game/GameChat', () => ({ default: () => null }));
vi.mock('../src/renderer/components/game/GameOverlay', () => ({ default: () => null }));

import ArcadeShell from '../src/renderer/components/game/ArcadeShell';

beforeEach(() => { (window as unknown as { claude: unknown }).claude = {}; });
afterEach(cleanup);

const conn = () => ({ leaveGame: () => {}, reconnectLobby: () => {} }) as never;
const shell = () => <ArcadeShell connection={conn()} chessConnection={conn()} />;

describe('challenge for a different game than the open lobby', () => {
  it('moves to the challenged game once, and Back still reaches the picker', () => {
    gameState.challengeGame = 'chess';
    gameState.challengeFrom = { id: 'u2', name: 'Pat', handle: 'pat' };
    const { rerender } = render(shell());
    expect(screen.getByText('Chess')).toBeInTheDocument();

    // A friend challenges to Connect 4 while the Chess lobby is open.
    gameState.challengeGame = 'connect-four';
    gameState.challengeFrom = { id: 'u3', name: 'Sam', handle: 'sam' };
    rerender(shell());
    expect(screen.queryByText('Chess')).not.toBeInTheDocument();
    expect(screen.getByText('Connect 4')).toBeInTheDocument();

    // Back must reach the picker and stay there while the challenge is pending.
    fireEvent.click(screen.getByLabelText(/back/i));
    rerender(shell());
    expect(screen.getByText('FRIENDS')).toBeInTheDocument();
  });

  it('does not pull a player out of a setup in progress', () => {
    gameState.challengeGame = 'chess';
    gameState.challengeFrom = { id: 'u2', name: 'Pat', handle: 'pat' };
    gameState.screen = 'lobby';
    const { rerender } = render(shell());
    gameState.screen = 'setup';
    gameState.challengeGame = 'connect-four';
    gameState.challengeFrom = { id: 'u3', name: 'Sam', handle: 'sam' };
    rerender(shell());
    expect(screen.getByText('Chess')).toBeInTheDocument();
    gameState.screen = 'lobby';
  });
});

describe('a lobby notice', () => {
  it('does not follow into another game\'s lobby', () => {
    gameState.screen = 'lobby';
    gameState.challengeGame = 'chess';
    gameState.challengeFrom = { id: 'u2', name: 'Pat', handle: 'pat' };
    const { rerender } = render(shell());
    fireEvent.click(screen.getByLabelText(/back/i));
    rerender(shell());
    dispatched.mockClear();
    gameState.challengeGame = 'connect-four';
    gameState.challengeFrom = { id: 'u3', name: 'Sam', handle: 'sam' };
    rerender(shell());
    expect(screen.getByText('Connect 4')).toBeInTheDocument();
    expect(dispatched).toHaveBeenCalledWith({ type: 'CLEAR_LOBBY_NOTICE' });
  });
});
