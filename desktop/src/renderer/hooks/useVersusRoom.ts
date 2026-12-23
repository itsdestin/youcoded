// The room client both two-player games share: connect, join, moves, chat, rematch, leave.
// It returns one shape for every game, so the arcade shell picks a client by the game id the
// challenge carried. Each game supplies only its rules (useChessGame, usePartyGame).
//
// TRUST MODEL. The room (worker/src/games/relay-room.ts) is a RELAY and knows no rules, so every
// received move is applied only on the opponent's turn and only if the rules accept it.
// The room sends a player only the OTHER seat's messages and names are not unique, so never
// treat a message carrying your own name as an echo.

import { useEffect, useRef, useCallback } from 'react';
import { useGameDispatch, useGameState } from '../state/game-context';
import { PartyClient } from '../game/party-client';
import type { Seat, GameOutcome } from '../state/game-types';

export interface VersusRules<S> {
  /** The room type on the server. */
  party: 'connectfour' | 'chess';
  /** A fresh game. Seat 0 (the challenger) moves first. */
  start(): S;
  turnSeat(state: S): Seat;
  /** What the board component draws for a fresh game. */
  openingPlay(state: S): unknown;
  /** The move inside a received `move` message. */
  readMessage(data: any): unknown;
  /** Null = not a legal move: nothing happens. `wire` is what a `move` message carries. */
  apply(state: S, move: unknown): { next: S; play: unknown; outcome?: GameOutcome; wire: Record<string, unknown> } | null;
}

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateCode(): string {
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  }
  return code;
}

export function useVersusRoom<S>(
  rules: VersusRules<S>,
  lobbyStatusUpdate: (status: 'idle' | 'in-game') => void,
  lobbyChallenge: (target: string, gameType: string, code: string) => void,
) {
  const dispatch = useGameDispatch();
  const state = useGameState();
  // The in-room tag is state.username, frozen at PARTY_CONNECTED time (usePresence uses the account display name).
  // Keep this the single source: GameChat and the lobby's self-filter compare against the same value, so a rename
  // mid-session cannot split them.
  const playerName = state.username;
  const clientRef = useRef<PartyClient | null>(null);
  const seatRef = useRef<Seat | null>(null);
  /** The authoritative local position. */
  const gameRef = useRef<S | null>(null);
  const rematchRequestedRef = useRef(false);
  const opponentRef = useRef<string | null>(null);
  /** Moves applied in this game, both sides. */
  const movesRef = useRef(0);
  // The room keeps no history, so a move written to a silently dead connection is simply gone. Our
  // latest one is kept and sent again after a reconnect.
  const lastMineRef = useRef<{ n: number; wire: Record<string, unknown> } | null>(null);

  const reset = useCallback(() => {
    seatRef.current = null;
    gameRef.current = null;
    rematchRequestedRef.current = false;
    opponentRef.current = null;
    movesRef.current = 0;
    lastMineRef.current = null;
  }, []);

  useEffect(() => {
    return () => {
      clientRef.current?.close();
      clientRef.current = null;
    };
  }, []);

  // Forced back to the lobby (challenge declined/failed while waiting): drop the room
  // socket so partysocket does not keep retrying a dead game.
  useEffect(() => {
    if (state.screen === 'lobby' && clientRef.current) {
      clientRef.current.close();
      clientRef.current = null;
      reset();
      lobbyStatusUpdate('idle');
    }
  }, [state.screen, lobbyStatusUpdate, reset]);

  const startGame = useCallback((seat: Seat, opponent: string) => {
    const game = rules.start();
    gameRef.current = game;
    movesRef.current = 0;
    lastMineRef.current = null;
    dispatch({ type: 'GAME_START', seat, opponent, play: rules.openingPlay(game), turnSeat: 0 });
  }, [rules, dispatch]);

  /** Both players agreed to a rematch: sides swap, as over a real board. */
  const startRematch = useCallback((opponent: string) => {
    seatRef.current = seatRef.current === 0 ? 1 : 0;
    startGame(seatRef.current, opponent);
  }, [startGame]);

  /** One place for "the position changed", whoever made the move. False = the rules refused it. */
  const commit = useCallback((move: unknown, beforeDispatch?: (wire: Record<string, unknown>) => void): boolean => {
    if (gameRef.current === null) return false;
    const result = rules.apply(gameRef.current, move);
    if (!result) return false;
    gameRef.current = result.next;
    movesRef.current += 1;
    beforeDispatch?.(result.wire);
    dispatch({
      type: 'GAME_STATE',
      play: result.play,
      turnSeat: rules.turnSeat(result.next),
      ...(result.outcome ? { outcome: result.outcome } : {}),
    });
    return true;
  }, [rules, dispatch]);

  const connectToRoom = useCallback((code: string, username: string) => {
    clientRef.current?.close();

    const client = new PartyClient({
      party: rules.party,
      room: code,
      username,
      // Our own side of a drop: the board says so and takes no moves until the socket is back.
      onOpen: () => dispatch({ type: 'ROOM_CONNECTION', down: false }),
      onClose: () => dispatch({ type: 'ROOM_CONNECTION', down: true }),
      // WHY: the server ended the room (idle, time limit, another device...) or no pass could be had. Without
      // this the screen sat on Joining/Waiting, or let the player keep moving on a board nobody receives.
      // The dead connection is dropped and our presence goes back to idle; the screen shows the reason.
      onEnded: (message) => {
        clientRef.current = null;
        dispatch({ type: 'ROOM_ENDED', message });
        lobbyStatusUpdate('idle');
      },
      onMessage: (data) => {
        switch (data.type) {
          case 'player-joined': {
            // A reconnection of the opponent we already had must NOT reset the board. The server marks `reconnect`
            // only on broadcasts to the OTHER player, so opponentRef is the reliable test.
            if (opponentRef.current === data.username) {
              dispatch({ type: 'OPPONENT_RECONNECTED', username: data.username });
              // Ours is still the latest move, so theirs may never have arrived. A type of its own: an
              // older app ignores it, where a second `move` could count twice (a Connect 4 column).
              const mine = lastMineRef.current;
              if (mine && mine.n === movesRef.current) {
                clientRef.current?.send({ type: 'resend', username, n: mine.n, ...mine.wire });
              }
              break;
            }
            opponentRef.current = data.username;
            startGame(seatRef.current ?? 0, data.username);
            lobbyStatusUpdate('in-game');
            break;
          }

          case 'player-left': {
            dispatch({ type: 'OPPONENT_DISCONNECTED' }); // only the other seat's departure is ever relayed here
            break;
          }

          case 'leave': {
            dispatch({ type: 'OPPONENT_LEFT' });
            break;
          }

          case 'room-full': {
            // Close the client to prevent a partysocket auto-reconnect loop.
            clientRef.current?.close();
            clientRef.current = null;
            dispatch({ type: 'ROOM_FULL' });
            break;
          }

          case 'move':
          case 'resend': {
            // A move on OUR turn is refused: a modified opponent could otherwise play our colour for us.
            const current = gameRef.current;
            if (current === null || rules.turnSeat(current) === (seatRef.current ?? 0)) break;
            // A repeat counts only when it is exactly the move we are missing.
            if (data.type === 'resend' && data.n !== movesRef.current + 1) break;
            commit(rules.readMessage(data));
            break;
          }

          case 'chat': {
            dispatch({ type: 'CHAT_MESSAGE', from: data.username, text: data.text });
            break;
          }

          case 'rematch': {
            if (rematchRequestedRef.current) {
              rematchRequestedRef.current = false;
              startRematch(data.username);
            } else {
              // WHY a separate action: REMATCH_REQUESTED means "we asked" and would disable our Accept button.
              dispatch({ type: 'OPPONENT_REMATCH_REQUESTED' });
            }
            break;
          }
        }
      },
    });

    clientRef.current = client;
  }, [rules, dispatch, lobbyStatusUpdate, startGame, startRematch, commit]);

  /** `_gameId` is ignored: this hook IS one game's client. It exists so the shell calls one signature for every game. */
  const joinGame = useCallback((code: string, _gameId: string) => {
    if (!playerName) return;
    reset();
    seatRef.current = 1; // the joiner takes seat 1 and moves second
    dispatch({ type: 'JOINING_GAME', code });
    connectToRoom(code, playerName);
  }, [playerName, dispatch, connectToRoom, reset]);

  // The shell hands moves through as `unknown`; each game's rules narrow them. Our own move is
  // validated too, which is what stops the two clients drifting apart.
  const makeMove = useCallback((move: unknown) => {
    const client = clientRef.current;
    if (!client || !playerName) return;
    commit(move, (wire) => {
      lastMineRef.current = { n: movesRef.current, wire };
      client.send({ type: 'move', username: playerName, ...wire });
    });
  }, [playerName, commit]);

  const sendChat = useCallback((text: string) => {
    if (!clientRef.current || !playerName) return;
    clientRef.current.send({ type: 'chat', username: playerName, text });
    dispatch({ type: 'CHAT_MESSAGE', from: playerName, text });
  }, [playerName, dispatch]);

  const requestRematch = useCallback(() => {
    if (!clientRef.current || !playerName) return;
    clientRef.current.send({ type: 'rematch', username: playerName });
    if (state.opponentWantsRematch && opponentRef.current) {
      // The opponent asked first and is waiting, so our message is their "yes". Start here too:
      // the relay never echoes our own message back, so we would otherwise sit waiting.
      startRematch(opponentRef.current);
      return;
    }
    rematchRequestedRef.current = true;
    dispatch({ type: 'REMATCH_REQUESTED' });
  }, [playerName, dispatch, state.opponentWantsRematch, startRematch]);

  const leaveGame = useCallback(() => {
    if (clientRef.current && playerName) {
      clientRef.current.send({ type: 'leave', username: playerName });
      clientRef.current.close();
      clientRef.current = null;
    }
    reset();
    lobbyStatusUpdate('idle');
  }, [playerName, lobbyStatusUpdate, reset]);

  // `target` is the challenged player's ACCOUNT ID. The room code made here is the capability token for the room:
  // sent with the challenge, consumed by the accepting client's joinGame.
  const challengePlayer = useCallback((target: string, gameId: string) => {
    if (!playerName) return;
    const code = generateCode();
    reset();
    seatRef.current = 0; // the challenger creates the room and moves first
    // Carrying `target` into state is the challenger's half of learning who they are playing: the room only tags
    // people by display name, which no permanent record can be filed against.
    dispatch({ type: 'ROOM_CREATED', code, seat: 0, opponentId: target });
    connectToRoom(code, playerName);
    lobbyChallenge(target, gameId, code);
  }, [playerName, dispatch, connectToRoom, lobbyChallenge, reset]);

  return { joinGame, makeMove, sendChat, requestRematch, leaveGame, challengePlayer };
}
