import { useEffect, useRef, useCallback } from 'react';
import { useGameDispatch, useGameState } from '../state/game-context';
import { PartyClient } from '../game/party-client';
import { createBoard, dropPiece, checkWin, checkDraw } from '../game/connect-four';

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateCode(): string {
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  }
  return code;
}

/** The room's creator plays red and sits in seat 0. */
const seatOf = (c: 'red' | 'yellow'): 0 | 1 => (c === 'red' ? 0 : 1);
const playOf = (
  board: number[][],
  lastMove: { col: number; row: number } | null,
  winLine: [number, number][] | null = null,
) => ({ board, lastMove, winLine });

export function usePartyGame(
  lobbyStatusUpdate: (status: 'idle' | 'in-game') => void,
  lobbyChallenge: (target: string, gameType: string, code: string) => void,
) {
  const dispatch = useGameDispatch();
  const state = useGameState();
  // The in-room tag is state.username, frozen at PARTY_CONNECTED. GameChat's own-message
  // check and the lobby self-filter compare against it: do NOT re-source it from
  // useAccount() without refreshing state.username, or a mid-session rename splits them.
  const playerName = state.username;
  const clientRef = useRef<PartyClient | null>(null);
  const gameCodeRef = useRef<string | null>(null);
  const myColorRef = useRef<'red' | 'yellow' | null>(null);
  const boardRef = useRef<number[][]>([]);
  const turnRef = useRef<'red' | 'yellow'>('red');
  const rematchRequestedRef = useRef(false);
  const opponentRef = useRef<string | null>(null);

  useEffect(() => {
    return () => {
      clientRef.current?.close();
      clientRef.current = null;
    };
  }, []);

  // Forced back to the lobby (challenge failed/declined while waiting): drop the room socket.
  useEffect(() => {
    if (state.screen === 'lobby' && clientRef.current) {
      clientRef.current.close();
      clientRef.current = null;
      gameCodeRef.current = null;
      myColorRef.current = null;
      boardRef.current = [];
      turnRef.current = 'red';
      rematchRequestedRef.current = false;
      opponentRef.current = null;
      lobbyStatusUpdate('idle');
    }
  }, [state.screen, lobbyStatusUpdate]);

  const connectToRoom = useCallback((code: string, username: string) => {
    clientRef.current?.close();

    const client = new PartyClient({
      party: 'connectfour',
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

            // A reconnecting opponent must not reset the board. Test opponentRef, not
            // data.reconnect: the server sets that only on broadcasts to the OTHER player.
            if (opponentRef.current === data.username) {
              dispatch({ type: 'OPPONENT_RECONNECTED', username: data.username });
              break;
            }

            const board = createBoard();
            boardRef.current = board;
            turnRef.current = 'red';
            opponentRef.current = data.username;
            dispatch({
              type: 'GAME_START',
              seat: seatOf(myColorRef.current!),
              opponent: data.username,
              play: playOf(board, null),
              turnSeat: 0,
            });
            lobbyStatusUpdate('in-game');
            break;
          }

          case 'player-left': {
            dispatch({ type: 'OPPONENT_DISCONNECTED' }); // only the other seat's departure is relayed
            break;
          }

          case 'room-full': {
            // Close, or partysocket auto-reconnects in a loop
            clientRef.current?.close();
            clientRef.current = null;
            dispatch({ type: 'ROOM_FULL' });
            break;
          }

          case 'move': {
            // Only on the opponent's turn: otherwise a modified opponent could drop a piece for
            // OUR colour.
            if (turnRef.current === myColorRef.current) break;
            const playerNum = turnRef.current === 'red' ? 1 : 2;
            const result = dropPiece(boardRef.current, data.column, playerNum);
            if (!result) break;

            boardRef.current = result.board;
            const winLine = checkWin(result.board, { col: data.column, row: result.row });
            const isDraw = !winLine && checkDraw(result.board);
            const nextTurn = turnRef.current === 'red' ? 'yellow' : 'red';
            turnRef.current = nextTurn;

            // The winner is whoever just moved.
            const moverSeat = seatOf(nextTurn === 'red' ? 'yellow' : 'red');
            const lm = { col: data.column, row: result.row };
            if (winLine) {
              dispatch({
                type: 'GAME_STATE',
                play: playOf(result.board, lm, winLine as [number, number][]),
                turnSeat: seatOf(nextTurn),
                outcome: { winnerSeat: moverSeat },
              });
            } else if (isDraw) {
              dispatch({
                type: 'GAME_STATE',
                play: playOf(result.board, lm),
                turnSeat: seatOf(nextTurn),
                outcome: { draw: true },
              });
            } else {
              dispatch({
                type: 'GAME_STATE',
                play: playOf(result.board, lm),
                turnSeat: seatOf(nextTurn),
              });
            }
            break;
          }

          case 'chat': {
            dispatch({ type: 'CHAT_MESSAGE', from: data.username, text: data.text });
            break;
          }

          case 'rematch': {
            if (rematchRequestedRef.current) {
              const board = createBoard();
              boardRef.current = board;
              myColorRef.current = myColorRef.current === 'red' ? 'yellow' : 'red';
              turnRef.current = 'red';
              rematchRequestedRef.current = false;
              dispatch({
                type: 'GAME_START',
                seat: seatOf(myColorRef.current),
                opponent: data.username,
                play: playOf(board, null),
                turnSeat: 0,
              });
            } else {
              // Not REMATCH_REQUESTED: that means "we asked" and disables our Accept button.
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

  // `gameId` is ignored: one signature serves every game.
  const joinGame = useCallback((code: string, _gameId: string) => {
    if (!playerName) return;
    myColorRef.current = 'yellow';
    rematchRequestedRef.current = false;
    opponentRef.current = null;
    dispatch({ type: 'JOINING_GAME', code });
    connectToRoom(code, playerName);
  }, [playerName, dispatch, connectToRoom]);

  // `unknown` so one interface serves every game; Connect 4's move is a column.
  const makeMove = useCallback((move: unknown) => {
    const column = move as number;
    if (!clientRef.current || !playerName) return;
    const playerNum = turnRef.current === 'red' ? 1 : 2;
    const result = dropPiece(boardRef.current, column, playerNum);
    if (!result) return;

    boardRef.current = result.board;
    const winLine = checkWin(result.board, { col: column, row: result.row });
    const isDraw = !winLine && checkDraw(result.board);
    const mover = turnRef.current;
    const nextTurn = mover === 'red' ? 'yellow' : 'red';
    turnRef.current = nextTurn;

    clientRef.current.send({ type: 'move', username: playerName, column });

    const lm = { col: column, row: result.row };
    if (winLine) {
      dispatch({
        type: 'GAME_STATE',
        play: playOf(result.board, lm, winLine as [number, number][]),
        turnSeat: seatOf(nextTurn),
        outcome: { winnerSeat: seatOf(mover) },
      });
    } else if (isDraw) {
      dispatch({
        type: 'GAME_STATE',
        play: playOf(result.board, lm),
        turnSeat: seatOf(nextTurn),
        outcome: { draw: true },
      });
    } else {
      dispatch({
        type: 'GAME_STATE',
        play: playOf(result.board, lm),
        turnSeat: seatOf(nextTurn),
      });
    }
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
      const board = createBoard();
      boardRef.current = board;
      myColorRef.current = myColorRef.current === 'red' ? 'yellow' : 'red';
      turnRef.current = 'red';
      dispatch({
        type: 'GAME_START',
        seat: seatOf(myColorRef.current),
        opponent: opponentRef.current,
        play: playOf(board, null),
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
    myColorRef.current = null;
    boardRef.current = [];
    turnRef.current = 'red';
    rematchRequestedRef.current = false;
    opponentRef.current = null;
    lobbyStatusUpdate('idle');
  }, [playerName, lobbyStatusUpdate]);

  // `target` is the challenged player's account id. The room code is the capability token for
  // the PartyKit room, sent with the challenge.
  const challengePlayer = useCallback((target: string, gameId: string) => {
    if (!playerName) return;
    const code = generateCode();
    myColorRef.current = 'red';
    rematchRequestedRef.current = false;
    opponentRef.current = null;
    // The challenger learns the opponent's account id here: the room tags people only by
    // display name, which a permanent record can't be filed against.
    dispatch({ type: 'ROOM_CREATED', code, seat: 0, opponentId: target });
    connectToRoom(code, playerName);
    lobbyChallenge(target, gameId, code);
  }, [playerName, dispatch, connectToRoom, lobbyChallenge]);

  return { joinGame, makeMove, sendChat, requestRematch, leaveGame, challengePlayer };
}
