// Shared with the records endpoint, so the two transports cannot drift.
import type { HeadToHead } from './marketplace-api-client';
type GameScreen = 'setup' | 'lobby' | 'waiting' | 'joining' | 'playing' | 'game-over';

/** Seat 0 created the room, seat 1 joined. The shell knows nothing else about players. */
export type Seat = 0 | 1;

/** How a versus game ended; `GameDefinition.outcomeOf` produces it. */
export type GameOutcome = { winnerSeat: Seat } | { draw: true };

// Identity is the account id; display names aren't unique.
export interface OnlineUser {
  id: string;
  name: string;
  handle: string | null;
  status: 'idle' | 'in-game';
}


interface ChatMessage {
  from: string;
  text: string;
  timestamp: number;
}

export interface GameState {
  connected: boolean;
  partyError: string | null;
  /** Why the server ended the room (idle, time limit…); cleared by leaving. */
  roomEnded: string | null;
  /** Incognito could not connect hidden: 'unsupported' = the server cannot hide this device;
   *  'unreachable' = the check failed and is being retried. */
  hiddenBlocked: 'unsupported' | 'unreachable' | null;
  username: string | null;
  onlineUsers: OnlineUser[];
  screen: GameScreen;
  roomCode: string | null;
  opponent: string | null;
  /** The opponent's account, which head-to-head records are filed against (names collide).
   *  Comes from the challenge, never the game room. */
  opponentId: string | null;
  /** Matches started in this room: a rematch reuses the room code, so `${roomCode}#${n}`
   *  identifies the match. */
  matchesStarted: number;
  /** The server's settled record for the match just finished; null if the players disagree. */
  record: HeadToHead | null;

  // ── What the shell needs from any turn-based game ──
  seat: Seat | null;
  /** Drives "Your turn". */
  turnSeat: Seat | null;
  outcome: GameOutcome | null;
  /** The game's own state: only the game's components may read into it. */
  play: unknown;

  chatMessages: ChatMessage[];
  panelOpen: boolean;
  /** Incoming challenge. */
  challengeFrom: { id: string; name: string; handle: string | null } | null;
  challengeCode: string | null;
  /** Which game the incoming challenge is for. */
  challengeGame: string | null;
  challengeDeclinedBy: { id: string; name: string; handle: string | null } | null;
  /** One dismissible line in the lobby about a challenge or game that did not happen. */
  lobbyNotice: string | null;
  rematchRequested: boolean;
  /** Apart from rematchRequested so our button can read "Accept rematch" and stay pressable. */
  opponentWantsRematch: boolean;
  opponentDisconnected: boolean;
  /** OUR connection to the game room is down (the library is retrying). */
  roomDown: boolean;
}

export type GameAction =
  | { type: 'PARTY_CONNECTED'; username: string }
  | { type: 'PARTY_DISCONNECTED'; code?: number; reason?: string }
  | { type: 'PARTY_ERROR'; message: string }
  | { type: 'PARTY_ERROR_CLEARED' }
  | { type: 'PRESENCE_HIDDEN_BLOCKED'; why: 'unsupported' | 'unreachable' }
  | { type: 'PRESENCE_UPDATE'; online: OnlineUser[] }
  | { type: 'USER_JOINED'; user: OnlineUser }
  | { type: 'USER_LEFT'; id: string }
  | { type: 'USER_STATUS'; id: string; status: 'idle' | 'in-game' }
  | { type: 'ROOM_CREATED'; code: string; seat: Seat; opponentId: string }
  | { type: 'JOINING_GAME'; code: string }
  | { type: 'GAME_START'; seat: Seat; opponent: string; play: unknown; turnSeat: Seat }
  // The reducer refuses a record not for the match on screen (matchIdOf).
  | { type: 'MATCH_RECORDED'; record: HeadToHead; opponentId: string; matchId: string }
  | { type: 'GAME_STATE'; play: unknown; turnSeat: Seat; outcome?: GameOutcome }
  | { type: 'CHAT_MESSAGE'; from: string; text: string }
  | { type: 'OPPONENT_DISCONNECTED' }
  | { type: 'OPPONENT_LEFT' }
  | { type: 'ROOM_CONNECTION'; down: boolean }
  | { type: 'OPPONENT_RECONNECTED'; username: string }
  | { type: 'ROOM_FULL' }
  | { type: 'ROOM_ENDED'; message: string }
  | { type: 'TOGGLE_PANEL' }
  | { type: 'RETURN_TO_LOBBY'; notice?: string }
  | { type: 'CLEAR_LOBBY_NOTICE' }
  | { type: 'RESET' }
  | { type: 'CHALLENGE_RECEIVED'; from: { id: string; name: string; handle: string | null }; gameType: string; code: string }
  | { type: 'CHALLENGE_ACCEPTED'; by: { id: string; name: string; handle: string | null } }
  | { type: 'CHALLENGE_DECLINED'; by: { id: string; name: string; handle: string | null } }
  | { type: 'CHALLENGE_FAILED'; target: string }
  | { type: 'CLEAR_CHALLENGE' }
  | { type: 'REMATCH_REQUESTED' }
  | { type: 'OPPONENT_REMATCH_REQUESTED' };

export interface GameConnection {
  // Challenges are the only way in; room codes are the internal capability token.
  joinGame: (code: string, gameId: string) => void;
  /** The open game's own move shape, forwarded without inspection. */
  makeMove: (move: unknown) => void;
  sendChat: (text: string) => void;
  requestRematch: () => void;
  leaveGame: () => void;
  /** `target` is an account id. */
  challengePlayer: (target: string, gameId: string) => void;
  /** `from` is an account id. */
  respondToChallenge: (from: string, accept: boolean) => void;
  /** Forces a fresh presence socket. */
  reconnectLobby: () => void;
}

/** `${roomCode}#${matchesStarted}`, which both clients and the server key a record on. Shared
 *  by the sender (useMatchReport.ts) and the reducer. */
export function matchIdOf(state: Pick<GameState, 'roomCode' | 'matchesStarted'>): string | null {
  if (!state.roomCode || state.matchesStarted < 1) return null;
  return `${state.roomCode}#${state.matchesStarted}`;
}

export function createInitialGameState(): GameState {
  return {
    connected: false,
    partyError: null,
    roomEnded: null,
    hiddenBlocked: null,
    username: null,
    onlineUsers: [],
    screen: 'setup',
    roomCode: null,
    opponent: null,
    opponentId: null,
    matchesStarted: 0,
    record: null,
    seat: null,
    turnSeat: null,
    outcome: null,
    play: null,
    chatMessages: [],
    panelOpen: false,
    challengeFrom: null,
    challengeCode: null,
    challengeGame: null,
    challengeDeclinedBy: null,
    lobbyNotice: null,
    rematchRequested: false,
    opponentWantsRematch: false,
    opponentDisconnected: false,
    roomDown: false,
  };
}
