// @vitest-environment jsdom
// A challenge that arrives where nothing can show it (a solo game, a match in progress) must
// still reach the person: a notice on the solo screen, and the right lobby afterwards.
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const gameState: Record<string, unknown> = {};
const dispatch = vi.fn();
vi.mock('../src/renderer/state/game-context', () => ({
  useGameState: () => gameState,
  useGameDispatch: () => dispatch,
}));
vi.mock('../src/renderer/state/account-context', () => ({
  useAccount: () => ({ signedIn: true, user: null, startSignIn: () => {} }),
}));
vi.mock('../src/renderer/state/theme-context', () => ({
  useTheme: () => ({ applyGameDefaultWidth: () => {} }),
}));
vi.mock('../src/renderer/hooks/useMatchReport', () => ({ useMatchReport: () => {} }));
vi.mock('../src/renderer/components/game/GameLobby', () => ({
  default: (p: { gameId: string; challengeNotice?: React.ReactNode }) => (
    <div>LOBBY {p.gameId}{p.challengeNotice}</div>
  ),
}));
vi.mock('../src/renderer/components/game/FriendsPanel', () => ({ default: () => <div>FRIENDS</div> }));
vi.mock('../src/renderer/components/game/ChessBoard', () => ({ default: () => <div>CHESSBOARD</div> }));
vi.mock('../src/renderer/components/game/ConnectFourBoard', () => ({ default: () => <div>C4BOARD</div> }));
vi.mock('../src/renderer/components/game/GameChat', () => ({ default: () => null }));
vi.mock('../src/renderer/components/game/GameOverlay', () => ({ default: () => null }));

import ArcadeShell from '../src/renderer/components/game/ArcadeShell';

beforeEach(() => {
  (window as unknown as { claude: unknown }).claude = {};
  Object.assign(gameState, {
    screen: 'lobby', connected: true, username: 'me', onlineUsers: [], partyError: null,
    challengeFrom: null, challengeCode: null, challengeGame: null,
  });
  dispatch.mockClear();
});
afterEach(cleanup);

const conn = () => ({ leaveGame: vi.fn(), reconnectLobby: vi.fn(), respondToChallenge: vi.fn(), joinGame: vi.fn() });
const challenge = (game: string) => Object.assign(gameState, {
  challengeFrom: { id: 'u2', name: 'Pat', handle: 'pat' }, challengeCode: 'ABC', challengeGame: game,
});

function open(name: string, c4 = conn(), chess = conn()) {
  const el = () => <ArcadeShell connection={c4 as never} chessConnection={chess as never} />;
  const u = render(el());
  fireEvent.click(screen.getByText(name).closest('button')!);
  return { ...u, c4, chess, again: () => u.rerender(el()) };
}

describe('a challenge while a solo game is open', () => {
  it('is shown on that screen, and Back still goes to the Games list', () => {
    const u = open('2048');
    challenge('chess');
    u.again();
    expect(screen.getByText('wants to play!', { exact: false })).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText(/back/i));
    u.again();
    expect(screen.getByText('FRIENDS')).toBeInTheDocument();
    expect(screen.queryByText(/^LOBBY/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Accept' })).toBeInTheDocument();
  });

  it('Accept there joins with the challenged game’s own room client', () => {
    const u = open('2048');
    challenge('chess');
    u.again();
    fireEvent.click(screen.getByRole('button', { name: 'Accept' }));
    expect(u.chess.respondToChallenge).toHaveBeenCalledWith('u2', true);
    expect(u.chess.joinGame).toHaveBeenCalledWith('ABC', 'chess');
    expect(u.c4.joinGame).not.toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalledWith({ type: 'CLEAR_CHALLENGE' });
  });

  it('Decline there says no and clears it', () => {
    const u = open('2048');
    challenge('chess');
    u.again();
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    expect(u.chess.respondToChallenge).toHaveBeenCalledWith('u2', false);
    expect(dispatch).toHaveBeenCalledWith({ type: 'CLEAR_CHALLENGE' });
  });
});

describe('a challenge during a match', () => {
  it('leaves Back going to the Games list', () => {
    const u = open('Chess');
    Object.assign(gameState, { screen: 'playing' });
    u.again();
    challenge('connect-four');
    u.again();
    fireEvent.click(screen.getByLabelText(/back/i));
    Object.assign(gameState, { screen: 'lobby' });
    u.again();
    expect(screen.getByText('FRIENDS')).toBeInTheDocument();
    expect(screen.queryByText(/^LOBBY/)).not.toBeInTheDocument();
  });

  it('moves to the challenged lobby once the match is over', () => {
    Object.assign(gameState, { screen: 'lobby' });
    const u = open('Chess');
    Object.assign(gameState, { screen: 'playing' });
    u.again();
    challenge('connect-four');
    u.again();
    expect(screen.getByText('CHESSBOARD')).toBeInTheDocument();
    Object.assign(gameState, { screen: 'lobby' });
    u.again();
    expect(screen.getByText('LOBBY connect-four')).toBeInTheDocument();
  });
});

describe('Accept in a lobby for the other game', () => {
  it('uses the challenged game’s client, not the open lobby’s', () => {
    challenge('chess');
    const c4 = conn();
    const chess = conn();
    render(<ArcadeShell connection={c4 as never} chessConnection={chess as never} />);
    // Routed to chess on arrival; Back, then open the other game.
    fireEvent.click(screen.getByLabelText(/back/i));
    fireEvent.click(screen.getByText('Connect 4').closest('button')!);
    fireEvent.click(screen.getByRole('button', { name: 'Accept' }));
    expect(chess.joinGame).toHaveBeenCalledWith('ABC', 'chess');
    expect(c4.joinGame).not.toHaveBeenCalled();
  });
});
