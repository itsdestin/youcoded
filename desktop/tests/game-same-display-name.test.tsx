// @vitest-environment jsdom
// Two players who share a display name must still be able to play each other.
// The room relays only to the OTHER seat, so every message the hook receives is
// the opponent's, whatever name it carries.
// WHY joinGame: the joiner plays second, so the opponent's first move arrives on THEIR turn
// (moves that arrive on our own turn are now rejected as forged).
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';

const h = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock('../src/renderer/state/game-context', () => ({
  useGameState: () => ({ username: 'Alex', screen: 'waiting', seat: 0, opponentWantsRematch: false }),
  useGameDispatch: () => h.dispatch,
}));

import { usePartyGame } from '../src/renderer/hooks/usePartyGame';
import { useChessGame } from '../src/renderer/hooks/useChessGame';
import { __setPartySocketFactory } from '../src/renderer/game/party-client';

class FakeSocket {
  static last: FakeSocket | null = null;
  private l: Record<string, Array<(e: unknown) => void>> = {};
  readyState = 1;
  constructor() { FakeSocket.last = this; }
  addEventListener(t: string, cb: (e: unknown) => void) { (this.l[t] ??= []).push(cb); }
  send() {}
  close() {}
  emit(msg: unknown) { for (const cb of this.l['message'] ?? []) cb({ data: JSON.stringify(msg) }); }
}

afterEach(() => { cleanup(); __setPartySocketFactory(null); h.dispatch.mockClear(); });

describe.each([
  ['connect four', () => usePartyGame(vi.fn(), vi.fn()), { type: 'move', username: 'Alex', column: 3 }],
  ['chess', () => useChessGame(vi.fn(), vi.fn()), { type: 'move', username: 'Alex', move: { from: 'e2', to: 'e4' } }],
] as const)('%s with an opponent named like me', (_n, useIt, move) => {
  it('starts the game, applies their move and shows their chat', () => {
    __setPartySocketFactory(FakeSocket as never);
    const hook = renderHook(() => (useIt as () => any)());
    act(() => { hook.result.current.joinGame('ROOM1', 'x'); });
    act(() => { FakeSocket.last!.emit({ type: 'player-joined', username: 'Alex' }); });
    expect(h.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'GAME_START', opponent: 'Alex' }));
    act(() => { FakeSocket.last!.emit(move); });
    expect(h.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'GAME_STATE' }));
    act(() => { FakeSocket.last!.emit({ type: 'chat', username: 'Alex', text: 'hi' }); });
    expect(h.dispatch).toHaveBeenCalledWith({ type: 'CHAT_MESSAGE', from: 'Alex', text: 'hi' });
  });
});
