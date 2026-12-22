// Chess's own PartyKit client, returning the SAME shape as `usePartyGame` so the arcade
// shell calls one signature for every game.
//
// TRUST MODEL: the chess room (the Worker's games/relay-room.ts) is a relay that knows no
// rules, so every move off the socket is re-validated with chess.js and dropped if illegal.

import { useEffect, useRef, useCallback } from 'react';
import { useGameDispatch, useGameState } from '../state/game-context';
import { PartyClient } from '../game/party-client';
import {
  applyMove,
  outcomeOf,
  startingPlay,
  turnSeatOf,
  type ChessMove,
  type ChessPlay,
} from '../game/chess';
import type { Seat } from '../state/game-types';

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateCode(): string {
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  }
  return code;
}

/** Shape check only; `applyMove` decides whether the move is legal. */
function readWireMove(value: unknown): ChessMove | null {
  if (typeof value !== 'object' || value === null) return null;
  const m = value as Partial<ChessMove>;
  if (typeof m.from !== 'string' || typeof m.to !== 'string') return null;
  const promotion = m.promotion;
  if (promotion !== undefined && !['q', 'r', 'b', 'n'].includes(promotion)) return null;
  return { from: m.from, to: m.to, ...(promotion ? { promotion } : {}) };
}

export function useChessGame(
  lobbyStatusUpdate: (status: 'idle' | 'in-game') => void,
  lobbyChallenge: (target: string, gameType: string, code: string) => void,
) {
  const dispatch = useGameDispatch();
  const state = useGameState();
  // state.username (as in usePartyGame), so GameChat's own-message check matches.
  const playerName = state.username;
  const clientRef = useRef<PartyClient | null>(null);
  const gameCodeRef = useRef<string | null>(null);
  const seatRef = useRef<Seat | null>(null);
  /** The authoritative local position; everything else derives from it. */
  const playRef = useRef<ChessPlay | null>(null);
  const rematchRequestedRef = useRef(false);
  const opponentRef = useRef<string | null>(null);

  useEffect(() => {
    return () => {
      clientRef.current?.close();
      clientRef.current = null;
    };
  }, []);

  // Forced back to the lobby (challenge declined/failed): drop the room socket so
  // partysocket stops retrying a dead game.
  useEffect(() => {
    if (state.screen === 'lobby' && clientRef.current) {
      clientRef.current.close();
      clientRef.current = null;
      gameCodeRef.current = null;
      seatRef.current = null;
      playRef.current = null;
      rematchRequestedRef.current = false;
      opponentRef.current = null;
      lobbyStatusUpdate('idle');
    }
  }, [state.screen, lobbyStatusUpdate]);

  const connectToRoom = useCallback((code: string, username: string) => {
    clientRef.current?.close();

    /** One dispatch site for a position change, whoever moved. */
    function commit(play: ChessPlay) {
      playRef.current = play;
      const outcome = outcomeOf(play);
      dispatch({
        type: 'GAME_STATE',
        play,
        turnSeat: turnSeatOf(play),
        ...(outcome ? { outcome } : {}),
      });
    }

    const client = new PartyClient({
      party: 'chess',
      room: code,
      username,
      // The server ended the room, or no pass could be had. Without this the screen sits on
      // Joining/Waiting, or lets the player move on a board nobody receives.
      onEnded: (message) => {
        clientRef.current = null;
        dispatch({ type: 'ROOM_ENDED', message });
        lobbyStatusUpdate('idle');
      },
      onMessage: (data) => {
        switch (data.type) {
          case 'player-joined': {
            // No own-echo check by name (here or on 'move'): the room relays only to the other
            // seat, and names are not unique.

            // A reconnecting opponent must NOT reset the position. opponentRef is the reliable
            // test: the server marks `reconnect` only on broadcasts to the OTHER player.
            if (opponentRef.current === data.username) {
              dispatch({ type: 'OPPONENT_RECONNECTED', username: data.username });
              break;
            }

            const play = startingPlay();
            playRef.current = play;
            opponentRef.current = data.username;
            dispatch({
              type: 'GAME_START',
              seat: seatRef.current ?? 0,
              opponent: data.username,
              play,
              turnSeat: 0, // White moves first, and seat 0 plays white.
            });
            lobbyStatusUpdate('in-game');
            break;
          }

          case 'player-left': {
            dispatch({ type: 'OPPONENT_DISCONNECTED' }); // only the other seat's departure is relayed
            break;
          }

          case 'room-full': {
            clientRef.current?.close();
            clientRef.current = null;
            dispatch({ type: 'ROOM_FULL' });
            break;
          }

          case 'move': {
            const current = playRef.current;
            if (!current) break;
            // Only on the opponent's turn: otherwise a modified opponent could send a move
            // legal for OUR colour and have our board play it for us.
            if (turnSeatOf(current) === (seatRef.current ?? 0)) break;
            const move = readWireMove(data.move);
            if (!move) break;
            // The wire is not trusted: an illegal move is ignored.
            const next = applyMove(current.fen, move);
            if (!next) break;
            commit(next.play);
            break;
          }

          case 'chat': {
            dispatch({ type: 'CHAT_MESSAGE', from: data.username, text: data.text });
            break;
          }

          case 'rematch': {
            if (rematchRequestedRef.current) {
              // Both agreed: sides swap.
              const play = startingPlay();
              playRef.current = play;
              seatRef.current = seatRef.current === 0 ? 1 : 0;
              rematchRequestedRef.current = false;
              dispatch({
                type: 'GAME_START',
                seat: seatRef.current,
                opponent: data.username,
                play,
                turnSeat: 0,
              });
            } else {
              // Not REMATCH_REQUESTED: that means "we asked" and greys out our Accept button.
              dispatch({ type: 'OPPONENT_REMATCH_REQUESTED' });
            }
            break;
          }
        }
      },
    });

    clientRef.current = client;
    gameCodeRef.current = code;
  }, [dispatch, lobbyStatusUpdate]);

  /** `gameId` is ignored: one signature serves every game. */
  const joinGame = useCallback((code: string, _gameId: string) => {
    if (!playerName) return;
    seatRef.current = 1; // The joiner takes seat 1 and plays black.
    rematchRequestedRef.current = false;
    opponentRef.current = null;
    playRef.current = null;
    dispatch({ type: 'JOINING_GAME', code });
    connectToRoom(code, playerName);
  }, [playerName, dispatch, connectToRoom]);

  // `unknown` so one interface serves every game; narrowed here.
  const makeMove = useCallback((move: unknown) => {
    const wanted = readWireMove(move);
    const current = playRef.current;
    if (!wanted || !current || !clientRef.current || !playerName) return;
    // Validate our own move too, so the two clients can't drift apart.
    const next = applyMove(current.fen, wanted);
    if (!next) return;

    playRef.current = next.play;
    clientRef.current.send({ type: 'move', username: playerName, move: wanted });
    const outcome = outcomeOf(next.play);
    dispatch({
      type: 'GAME_STATE',
      play: next.play,
      turnSeat: turnSeatOf(next.play),
      ...(outcome ? { outcome } : {}),
    });
  }, [playerName, dispatch]);

  const sendChat = useCallback((text: string) => {
    if (!clientRef.current || !playerName) return;
    clientRef.current.send({ type: 'chat', username: playerName, text });
    dispatch({ type: 'CHAT_MESSAGE', from: playerName, text });
  }, [playerName, dispatch]);

  const requestRematch = useCallback(() => {
    if (!clientRef.current || !playerName) return;
    clientRef.current.send({ type: 'rematch', username: playerName });
    if (state.opponentWantsRematch && opponentRef.current) {
      // The opponent asked first, so this is the "yes". Start here too: the relay never
      // echoes our own message back.
      const play = startingPlay();
      playRef.current = play;
      seatRef.current = seatRef.current === 0 ? 1 : 0;
      dispatch({
        type: 'GAME_START',
        seat: seatRef.current,
        opponent: opponentRef.current,
        play,
        turnSeat: 0,
      });
      return;
    }
    rematchRequestedRef.current = true;
    dispatch({ type: 'REMATCH_REQUESTED' });
  }, [playerName, dispatch, state.opponentWantsRematch]);

  const leaveGame = useCallback(() => {
    if (clientRef.current && playerName) {
      clientRef.current.send({ type: 'leave', username: playerName });
      clientRef.current.close();
      clientRef.current = null;
    }
    gameCodeRef.current = null;
    seatRef.current = null;
    playRef.current = null;
    rematchRequestedRef.current = false;
    opponentRef.current = null;
    lobbyStatusUpdate('idle');
  }, [playerName, lobbyStatusUpdate]);

  /** `target` is the challenged player's account id. The room code is the capability token
   *  for the PartyKit room. */
  const challengePlayer = useCallback((target: string, gameId: string) => {
    if (!playerName) return;
    const code = generateCode();
    seatRef.current = 0; // The challenger creates the room and plays white.
    rematchRequestedRef.current = false;
    opponentRef.current = null;
    playRef.current = null;
    // The challenger learns the opponent's account id here: the room tags people only by
    // display name, which a permanent record can't be filed against.
    dispatch({ type: 'ROOM_CREATED', code, seat: 0, opponentId: target });
    connectToRoom(code, playerName);
    lobbyChallenge(target, gameId, code);
  }, [playerName, dispatch, connectToRoom, lobbyChallenge]);

  return { joinGame, makeMove, sendChat, requestRematch, leaveGame, challengePlayer };
}
