// @vitest-environment jsdom
// Backing out of a game while a challenge is pending must not reopen the game.
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const gameState: Record<string, unknown> = {
  screen: 'lobby', connected: true, username: 'me', onlineUsers: [], partyError: null,
  challengeFrom: { id: 'u2', name: 'Pat', handle: 'pat' }, challengeCode: 'ABC', challengeGame: 'chess',
};
vi.mock('../src/renderer/state/game-context', () => ({
  useGameState: () => gameState,
  useGameDispatch: () => () => {},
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

describe('Back with a challenge pending', () => {
  it('lands on the picker instead of reopening the game', () => {
    render(<ArcadeShell connection={conn()} chessConnection={conn()} />);
    // The challenge routes to chess once, on arrival.
    expect(screen.getByText('LOBBY')).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText(/back/i));
    expect(screen.queryByText('LOBBY')).not.toBeInTheDocument();
    expect(screen.getByText('FRIENDS')).toBeInTheDocument();
  });
});

describe('A room the server ended', () => {
  it('shows the reason with a way back, instead of the board', () => {
    Object.assign(gameState, { screen: 'playing', roomEnded: 'This game ended because nobody played for 30 minutes.' });
    const left = vi.fn();
    const c = { leaveGame: left, reconnectLobby: () => {} } as never;
    render(<ArcadeShell connection={c} chessConnection={c} />);
    expect(screen.getByText('This game ended because nobody played for 30 minutes.')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Back to games'));
    expect(left).toHaveBeenCalled();
    expect(screen.getByText('FRIENDS')).toBeInTheDocument();
    Object.assign(gameState, { screen: 'lobby', roomEnded: null });
  });
});
