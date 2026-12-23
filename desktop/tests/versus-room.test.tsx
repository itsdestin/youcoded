// @vitest-environment jsdom
// The room life both two-player games share: starting, rematch (both orders, sides swap),
// a full room, leaving, and being sent back to the lobby.
import React from 'react';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const clients: { onMessage: (d: any) => void; opts: any; send: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }[] = [];
vi.mock('../src/renderer/game/party-client', () => ({
  PartyClient: class {
    send = vi.fn();
    close = vi.fn();
    onMessage: (d: any) => void;
    opts: any;
    constructor(opts: any) { this.opts = opts; this.onMessage = opts.onMessage; clients.push(this as any); }
  },
}));

import { GameProvider, useGameDispatch, useGameState } from '../src/renderer/state/game-context';
import { useChessGame } from '../src/renderer/hooks/useChessGame';
import { usePartyGame } from '../src/renderer/hooks/usePartyGame';

const wrapper = ({ children }: { children: React.ReactNode }) => <GameProvider>{children}</GameProvider>;

beforeEach(() => { clients.length = 0; });

describe.each([
  ['chess', useChessGame, { from: 'e2', to: 'e4' }, { from: 'e7', to: 'e5' }],
  ['connect four', usePartyGame, 3, 3],
] as const)('%s room', (_name, useGame, ours, theirs) => {
  const wire = (move: unknown) => (typeof move === 'number' ? { column: move } : { move });
  function setup() {
    const status = vi.fn();
    const hook = renderHook(
      () => ({ game: useGame(status, () => {}), dispatch: useGameDispatch(), state: useGameState() }),
      { wrapper },
    );
    act(() => hook.result.current.dispatch({ type: 'PARTY_CONNECTED', username: 'Me' } as any));
    act(() => hook.result.current.game.challengePlayer('acct', 'x'));
    const send = (d: any) => act(() => clients[0].onMessage(d));
    send({ type: 'player-joined', username: 'Opp' });
    return { hook, send, status };
  }

  it('starts with the challenger in seat 0 and reports in-game', () => {
    const { hook, status } = setup();
    expect(hook.result.current.state.seat).toBe(0);
    expect(hook.result.current.state.screen).toBe('playing');
    expect(status).toHaveBeenLastCalledWith('in-game');
  });

  it('rematch we ask first: starts when they agree, with sides swapped', () => {
    const { hook, send } = setup();
    act(() => hook.result.current.game.requestRematch());
    expect(clients[0].send).toHaveBeenCalledWith({ type: 'rematch', username: 'Me' });
    expect(hook.result.current.state.seat).toBe(0);
    send({ type: 'rematch', username: 'Opp' });
    expect(hook.result.current.state.seat).toBe(1);
  });

  it('rematch they ask first: our accept starts it, with sides swapped', () => {
    const { hook, send } = setup();
    send({ type: 'rematch', username: 'Opp' });
    expect(hook.result.current.state.seat).toBe(0);
    act(() => hook.result.current.game.requestRematch());
    expect(hook.result.current.state.seat).toBe(1);
  });

  it('our own connection dropping mid-game is known, and clears when it is back', () => {
    const { hook } = setup();
    act(() => clients[0].opts.onClose?.({ code: 1006, reason: '' }));
    expect(hook.result.current.state.roomDown).toBe(true);
    act(() => clients[0].opts.onOpen?.());
    expect(hook.result.current.state.roomDown).toBe(false);
  });

  it('a full room closes the connection', () => {
    const { send } = setup();
    send({ type: 'room-full' });
    expect(clients[0].close).toHaveBeenCalled();
  });

  it('leaving says so, closes and goes back to idle', () => {
    const { hook, status } = setup();
    act(() => hook.result.current.game.leaveGame());
    expect(clients[0].send).toHaveBeenCalledWith({ type: 'leave', username: 'Me' });
    expect(clients[0].close).toHaveBeenCalled();
    expect(status).toHaveBeenLastCalledWith('idle');
  });

  it('being sent back to the lobby drops the room', () => {
    const { hook, status } = setup();
    act(() => hook.result.current.dispatch({ type: 'RETURN_TO_LOBBY' } as any));
    expect(clients[0].close).toHaveBeenCalled();
    expect(status).toHaveBeenLastCalledWith('idle');
  });

  it('the opponent pressing Leave mid-game ends it: lobby, with who left', () => {
    const { hook, send, status } = setup();
    send({ type: 'leave', username: 'Opp' });
    send({ type: 'player-left', username: 'Opp' });
    expect(hook.result.current.state.screen).toBe('lobby');
    expect(hook.result.current.state.lobbyNotice).toBe('Opp left the game.');
    expect(clients[0].close).toHaveBeenCalled();
    expect(status).toHaveBeenLastCalledWith('idle');
  });

  it('leaving after the game is over keeps the result on screen', () => {
    const { hook, send } = setup();
    act(() => hook.result.current.dispatch({ type: 'GAME_STATE', play: {}, turnSeat: 1, outcome: { winnerSeat: 0 } } as any));
    send({ type: 'leave', username: 'Opp' });
    send({ type: 'player-left', username: 'Opp' });
    expect(hook.result.current.state.screen).toBe('game-over');
    expect(hook.result.current.state.opponentDisconnected).toBe(true);
    expect(hook.result.current.state.lobbyNotice).toBeNull();
  });

  it('a reconnect sends our last move again, numbered, under a type older apps ignore', () => {
    const { hook, send } = setup();
    act(() => hook.result.current.game.makeMove(ours));
    send({ type: 'player-left', username: 'Opp' });
    send({ type: 'player-joined', username: 'Opp', reconnect: true });
    expect(clients[0].send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'resend', username: 'Me', n: 1, ...wire(ours) }));
  });

  it('a resent move is applied only when it is the one we are missing', () => {
    const { hook, send } = setup();
    act(() => hook.result.current.game.makeMove(ours));
    const after = hook.result.current.state.play;
    // Our own move echoed back as theirs (they reconnected and think we missed it): not the next one.
    send({ type: 'resend', username: 'Opp', n: 1, ...wire(theirs) });
    expect(hook.result.current.state.play).toBe(after);
    send({ type: 'resend', username: 'Opp', n: 2, ...wire(theirs) });
    expect(hook.result.current.state.turnSeat).toBe(0);
    const applied = hook.result.current.state.play;
    send({ type: 'resend', username: 'Opp', n: 2, ...wire(theirs) });
    expect(hook.result.current.state.play).toBe(applied);
  });

  it('nothing is resent once they have answered, or in a new game', () => {
    const { hook, send } = setup();
    act(() => hook.result.current.game.makeMove(ours));
    send({ type: 'move', username: 'Opp', ...wire(theirs) });
    send({ type: 'player-joined', username: 'Opp', reconnect: true });
    expect(clients[0].send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'resend' }));
    send({ type: 'rematch', username: 'Opp' });
    act(() => hook.result.current.game.requestRematch());
    send({ type: 'player-joined', username: 'Opp', reconnect: true });
    expect(clients[0].send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'resend' }));
  });
});

describe('connect four: a lost winning move', () => {
  it('a repeat after the win changes nothing', () => {
    const hook = renderHook(
      () => ({ game: usePartyGame(vi.fn(), () => {}), dispatch: useGameDispatch(), state: useGameState() }),
      { wrapper },
    );
    act(() => hook.result.current.dispatch({ type: 'PARTY_CONNECTED', username: 'Me' } as any));
    act(() => hook.result.current.game.challengePlayer('acct', 'x'));
    const send = (d: any) => act(() => clients[0].onMessage(d));
    send({ type: 'player-joined', username: 'Opp' });
    for (let i = 0; i < 3; i++) {
      act(() => hook.result.current.game.makeMove(0));
      send({ type: 'move', username: 'Opp', column: 1 });
    }
    act(() => hook.result.current.game.makeMove(0));
    expect(hook.result.current.state.screen).toBe('game-over');
    send({ type: 'player-joined', username: 'Opp', reconnect: true });
    expect(clients[0].send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'resend', n: 7, column: 0 }));
    const final = hook.result.current.state.play;
    send({ type: 'resend', username: 'Opp', n: 7, column: 2 });
    expect(hook.result.current.state.play).toBe(final);
  });
});
