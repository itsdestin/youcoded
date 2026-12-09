// @vitest-environment jsdom
// A move off the wire is only applied on the OPPONENT's turn. The room just relays, so without this a modified
// opponent could play our turn for us (chess) or drop our piece (Connect 4).
import React from 'react';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const clients: { onMessage: (d: any) => void }[] = [];
vi.mock('../src/renderer/game/party-client', () => ({
  PartyClient: class {
    constructor(opts: any) { clients.push(opts); }
    send() {}
    close() {}
  },
}));

import { GameProvider, useGameDispatch, useGameState } from '../src/renderer/state/game-context';
import { useChessGame } from '../src/renderer/hooks/useChessGame';
import { usePartyGame } from '../src/renderer/hooks/usePartyGame';

const wrapper = ({ children }: { children: React.ReactNode }) => <GameProvider>{children}</GameProvider>;

function setup(useGame: typeof useChessGame) {
  clients.length = 0;
  const hook = renderHook(
    () => ({ game: useGame(() => {}, () => {}), dispatch: useGameDispatch(), state: useGameState() }),
    { wrapper },
  );
  act(() => hook.result.current.dispatch({ type: 'PARTY_CONNECTED', username: 'Me' } as any));
  act(() => hook.result.current.game.challengePlayer('acct', 'x'));
  const send = (d: any) => act(() => clients[0].onMessage(d));
  send({ type: 'player-joined', username: 'Opp' });
  return { hook, send };
}

describe('chess: received moves', () => {
  it('ignores a move sent on our own turn, accepts the opponent move on theirs', () => {
    const { hook, send } = setup(useChessGame);
    const fen0 = (hook.result.current.state.play as any).fen;
    send({ type: 'move', username: 'Opp', move: { from: 'e2', to: 'e4' } }); // white (us) to move
    expect((hook.result.current.state.play as any).fen).toBe(fen0);
    act(() => hook.result.current.game.makeMove({ from: 'e2', to: 'e4' }));
    const fen1 = (hook.result.current.state.play as any).fen;
    send({ type: 'move', username: 'Opp', move: { from: 'e7', to: 'e5' } });
    expect((hook.result.current.state.play as any).fen).not.toBe(fen1);
    expect(hook.result.current.state.turnSeat).toBe(0);
  });
});

describe('connect 4: received moves', () => {
  it('ignores a drop sent on our own turn, accepts the opponent drop on theirs', () => {
    const { hook, send } = setup(usePartyGame as any);
    const board0 = JSON.stringify((hook.result.current.state.play as any).board);
    send({ type: 'move', username: 'Opp', column: 3 }); // red (us) to move
    expect(JSON.stringify((hook.result.current.state.play as any).board)).toBe(board0);
    act(() => hook.result.current.game.makeMove(0));
    const board1 = JSON.stringify((hook.result.current.state.play as any).board);
    send({ type: 'move', username: 'Opp', column: 3 });
    expect(JSON.stringify((hook.result.current.state.play as any).board)).not.toBe(board1);
    expect(hook.result.current.state.turnSeat).toBe(0);
  });
});
