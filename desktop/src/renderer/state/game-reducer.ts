import { GameState, GameAction, createInitialGameState, matchIdOf } from './game-types';

// GameChat renders the whole list with no scrollback, so it is capped.
const GAME_CHAT_LIMIT = 200;

export function gameReducer(state: GameState, action: GameAction): GameState {
  switch (action.type) {
    case 'PARTY_CONNECTED': {
      // Stay in an in-progress game: any window re-requesting presence replays 'connected' to
      // all windows, and game rooms are a separate socket. Only 'setup'/'lobby' reset.
      const inGameFlow = state.screen === 'waiting' || state.screen === 'joining'
        || state.screen === 'playing' || state.screen === 'game-over';
      return {
        ...state,
        connected: true,
        username: action.username,
        screen: inGameFlow ? state.screen : 'lobby',
        partyError: null,
        hiddenBlocked: null,
      };
    }

    case 'PARTY_DISCONNECTED': {
      // Keep username (game actions guard on it); clear onlineUsers so nothing stale lingers.
      // No `code` = intentional disconnect (incognito, leader handoff): stay silent. With a
      // code (1000 normal, 1006 network, 4001 superseded, 4003 heartbeat timeout…) show why.
      if (action.code === undefined) {
        return { ...state, connected: false, onlineUsers: [], partyError: null };
      }
      // Keep "(code …)" in the message: classifyPartyError reads it, and GameLobby moves it
      // under a Details fold.
      const reason = action.reason ? `: ${action.reason}` : '';
      return {
        ...state,
        connected: false,
        onlineUsers: [],
        partyError: `Lost the connection (code ${action.code}${reason}) — trying again…`,
      };
    }

    case 'PARTY_ERROR':
      return { ...state, connected: false, partyError: action.message };

    // Silent like a local disconnect, but remembered so the card can say why.
    case 'PRESENCE_HIDDEN_BLOCKED':
      return { ...state, connected: false, onlineUsers: [], partyError: null, hiddenBlocked: action.why };

    case 'PARTY_ERROR_CLEARED':
      return { ...state, partyError: null };

    case 'PRESENCE_UPDATE':
      // A malformed frame must not set onlineUsers to undefined: later cases .map it, and the
      // throw happens above the game panel's ErrorBoundary.
      return { ...state, onlineUsers: Array.isArray(action.online) ? action.online : state.onlineUsers };

    case 'USER_JOINED':
      // Keyed on account id; display names aren't unique.
      return {
        ...state,
        onlineUsers: [...state.onlineUsers.filter(u => u.id !== action.user.id), action.user],
      };

    case 'USER_LEFT':
      return {
        ...state,
        onlineUsers: state.onlineUsers.filter(u => u.id !== action.id),
      };

    case 'USER_STATUS':
      return {
        ...state,
        onlineUsers: state.onlineUsers.map(u => u.id === action.id ? { ...u, status: action.status } : u),
      };

    case 'ROOM_CREATED':
      return {
        ...state,
        roomCode: action.code,
        seat: action.seat,
        // The game room never says who the opponent is; this is the challenger's source.
        opponentId: action.opponentId,
        matchesStarted: 0,
        record: null,
        screen: 'waiting',
        lobbyNotice: null,
      };

    case 'JOINING_GAME':
      return {
        ...state,
        roomCode: action.code,
        // The accepter's source for the same fact (joinGame's signature is shared by every
        // game, so it is read here).
        opponentId: state.challengeFrom?.id ?? null,
        matchesStarted: 0,
        record: null,
        screen: 'joining',
        lobbyNotice: null,
      };

    case 'GAME_START':
      // `play` is the game's opening state, opaque to this reducer.
      return {
        ...state,
        seat: action.seat,
        opponent: action.opponent,
        play: action.play,
        turnSeat: action.turnSeat,
        screen: 'playing',
        outcome: null,
        // Both clients count the same GAME_STARTs, so both derive the same match id. If they
        // diverge, nothing is recorded, which is the safe failure.
        matchesStarted: state.matchesStarted + 1,
        record: null,
        chatMessages: [],
        rematchRequested: false,
        opponentWantsRematch: false,
        opponentDisconnected: false,
        roomDown: false,
      };

    case 'GAME_STATE': {
      const next: GameState = {
        ...state,
        play: action.play,
        turnSeat: action.turnSeat,
      };
      // The game's referee decides when it ends.
      if (action.outcome) return { ...next, outcome: action.outcome, screen: 'game-over' };
      return next;
    }

    case 'CHAT_MESSAGE':
      // Capped: nothing reads older messages.
      return {
        ...state,
        chatMessages: [
          ...state.chatMessages,
          { from: action.from, text: action.text, timestamp: Date.now() },
        ].slice(-GAME_CHAT_LIMIT),
      };

    case 'ROOM_CONNECTION':
      return { ...state, roomDown: action.down };

    case 'OPPONENT_DISCONNECTED':
      return { ...state, opponentDisconnected: true };

    // The opponent pressed Leave: there is nobody to wait for. A finished game keeps its result on
    // screen (the `player-left` that follows stops a rematch).
    case 'OPPONENT_LEFT':
      if (state.screen !== 'playing') return state;
      return gameReducer(state, { type: 'RETURN_TO_LOBBY', notice: `${state.opponent ?? 'Your opponent'} left the game.` });

    case 'OPPONENT_RECONNECTED':
      return { ...state, opponentDisconnected: false, opponent: action.username };

    case 'ROOM_FULL':
      return {
        ...state,
        screen: 'lobby',
        roomCode: null,
        seat: null,
        // Not partyError: that means the game server failed, and there are no codes to try.
        lobbyNotice: 'That game is already full.',
      };

    case 'ROOM_ENDED': {
      // Room screens only: a late close from a room already left must not pop a notice, and a
      // finished game's idle close must not replace the win/lose screen.
      const inRoom = state.screen === 'waiting' || state.screen === 'joining'
        || state.screen === 'playing';
      return inRoom ? { ...state, roomEnded: action.message } : state;
    }

    case 'TOGGLE_PANEL':
      return { ...state, panelOpen: !state.panelOpen };

    case 'RETURN_TO_LOBBY':
      return {
        ...state,
        screen: 'lobby',
        roomCode: null,
        seat: null,
        turnSeat: null,
        outcome: null,
        // Or one game's leftovers reach the next game's board.
        play: null,
        opponent: null,
        opponentId: null,
        matchesStarted: 0,
        record: null,
        chatMessages: [],
        // challengeCode/challengeGame stay: they belong to a challenge still waiting for an answer,
        // and Accept needs them (CLEAR_CHALLENGE drops all three together).
        rematchRequested: false,
        opponentWantsRematch: false,
        opponentDisconnected: false,
        roomDown: false,
        partyError: null,
        roomEnded: null,
        lobbyNotice: action.notice ?? state.lobbyNotice,
      };

    case 'CLEAR_LOBBY_NOTICE':
      return { ...state, lobbyNotice: null };

    case 'CHALLENGE_RECEIVED':
      // Opens the panel so a challenge is seen even when it is closed.
      return {
        ...state,
        challengeFrom: { id: action.from.id, name: action.from.name, handle: action.from.handle },
        challengeCode: action.code,
        // Which game, or Accept cannot open the right one.
        challengeGame: action.gameType || 'connect-four',
        panelOpen: true,
      };

    case 'CHALLENGE_ACCEPTED':
      // The game starts when the opponent joins the room.
      return state;

    case 'CHALLENGE_DECLINED':
      if (state.screen === 'waiting') {
        return {
          ...state,
          screen: 'lobby',
          roomCode: null,
          seat: null,
          challengeDeclinedBy: action.by,
        };
      }
      return { ...state, challengeDeclinedBy: action.by };

    case 'CHALLENGE_FAILED': {
      // action.target is an account id; show the visible name.
      const targetName = state.onlineUsers.find(u => u.id === action.target)?.name ?? 'that player';
      if (state.screen === 'waiting') {
        return {
          ...state,
          screen: 'lobby',
          roomCode: null,
          seat: null,
          // The cause is not known (they left, or this side's send failed), so none is named.
          lobbyNotice: `Your challenge to ${targetName} didn't go through.`,
        };
      }
      return state;
    }

    case 'CLEAR_CHALLENGE':
      return { ...state, challengeFrom: null, challengeCode: null, challengeGame: null, challengeDeclinedBy: null, partyError: null, lobbyNotice: null };

    case 'MATCH_RECORDED': {
      // Records arrive on every window and up to two minutes late, so one for another
      // opponent or match can show up mid-game: drop it rather than caption the wrong person.
      if (action.opponentId !== state.opponentId) return state;
      if (action.matchId !== matchIdOf(state)) return state;
      return { ...state, record: action.record };
    }

    case 'REMATCH_REQUESTED':
      return { ...state, rematchRequested: true };

    // Separate from REMATCH_REQUESTED ("we asked"), or the second player could never accept.
    case 'OPPONENT_REMATCH_REQUESTED':
      return { ...state, opponentWantsRematch: true };

    case 'RESET':
      return createInitialGameState();

    default:
      return state;
  }
}
