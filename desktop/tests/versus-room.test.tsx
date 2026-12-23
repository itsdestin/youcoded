// @vitest-environment jsdom
// The room life both two-player games share: starting, rematch (both orders, sides swap),
// a full room, leaving, and being sent back to the lobby.
import React from 'react';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const clients: { onMessage: (d: any) => void; send: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }[] = [];
vi.mock('../src/renderer/game/party-client', () => ({
  PartyClient: class {
    send = vi.fn();
    close = vi.fn();
    onMessage: (d: any) => void;
    constructor(opts: any) { this.onMessage = opts.onMessage; clients.push(this as any); }
  },
}));

import { GameProvider, useGameDispatch, useGameState } from '../src/renderer/state/game-context';
import { useChessGame } from '../src/renderer/hooks/useChessGame';
import { usePartyGame } from '../src/renderer/hooks/usePartyGame';

const wrapper = ({ children }: { children: React.ReactNode }) => <GameProvider>{children}</GameProvider>;

beforeEach(() => { clients.length = 0; });

describe.each([
  ['chess', useChessGame],
  ['connect four', usePartyGame],
] as const)('%s room', (_name, useGame) => {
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
});
