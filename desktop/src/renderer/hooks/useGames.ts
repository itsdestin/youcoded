// The arcade's connections, and the one right-hand slot the game shares with the Files and Browser panels.
import React, { useEffect, useMemo } from 'react';
import { useBrowserRightPane } from './use-browser-right-pane';
import { useGameState, useGameDispatch } from '../state/game-context';
import { usePresence } from './usePresence';
import { usePartyGame } from './usePartyGame';
import { useChessGame } from './useChessGame';
import { getCapabilities } from '../platform';
import type { ArtifactState } from '../state/artifact-tracker';
import type { ArtifactAction } from '../state/artifact-actions';

export function useGames({ sessionId, isLeader, artifactState, dispatchArtifact }: {
  sessionId: string | null;
  isLeader: boolean;
  artifactState: ArtifactState;
  dispatchArtifact: React.Dispatch<ArtifactAction>;
}) {
  const gameState = useGameState();
  const gameDispatch = useGameDispatch();
  // The game pane and the artifact drawer share the framed-shell's single right
  // slot, so they're mutually exclusive: opening one closes the other. Two
  // transition-gated effects (each keyed on only the OTHER pane's open flag)
  // enforce this without ping-ponging — closing one pane never re-opens the
  // other. Covers every open path, including the game panel auto-opening on an
  // incoming challenge (CHALLENGE_RECEIVED sets panelOpen) and the artifact
  // drawer opening from a file-pill / tool-card click.
  // Drawer open/closed is per-session; exclusivity acts on the ACTIVE session.
  const activeDrawerOpen = sessionId ? (artifactState.drawerOpenBySession[sessionId] ?? false) : false;
  useEffect(() => {
    if (gameState.panelOpen && activeDrawerOpen && sessionId) {
      dispatchArtifact({ type: 'DRAWER_CLOSED', sessionId });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gameState.panelOpen]);
  useEffect(() => {
    if (activeDrawerOpen && gameState.panelOpen) {
      gameDispatch({ type: 'TOGGLE_PANEL' });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeDrawerOpen]);
  // The Browser panel (2026-10-13): the right slot's third occupant, same exclusivity.
  const browserPaneOpen = useBrowserRightPane(sessionId, activeDrawerOpen, gameState.panelOpen,
    () => sessionId && dispatchArtifact({ type: 'DRAWER_CLOSED', sessionId }), () => gameDispatch({ type: 'TOGGLE_PANEL' }));
  // WHY (2026-12-21): the hitch recorder filed every freeze under "chat" because it only knew the view mode, so a freeze
  // from the Files pane (pictures) was invisible in the owner's log. Which right-side pane is open is mirrored onto
  // <html data-pane> (a fixed word, never a name or path) for the recorder's hitch-time context; it reads it only on a hitch.
  const openPane = activeDrawerOpen ? 'files' : browserPaneOpen ? 'browser' : gameState.panelOpen ? 'game' : '';
  useEffect(() => {
    if (openPane) document.documentElement.dataset.pane = openPane;
    else delete document.documentElement.dataset.pane;
  }, [openPane]);
  // Gate on isLeader so only the first-launched window opens the lobby
  // socket — avoids duplicate presence for the same GitHub identity when
  // multiple peer windows are open. When detach isn't available (remote
  // shim / Android), myWindowId stays null so isLeader is false — fall
  // back to true-by-default so the lobby still connects.
  const lobbyLeader = getCapabilities().nativeWindows ? isLeader : true; // WHY nativeWindows (2026-11-01 phone: Games stuck "Connecting…"): the shim's no-op openDetached made the phone a non-leader that disconnected
  // Presence socket lives in the platform layer now (spec §3); usePresence
  // expresses desired state and maps relayed events onto the same reducer
  // actions the retired PartyKit lobby hook used. Same public API shape.
  const lobby = usePresence(lobbyLeader);
  const game = usePartyGame(lobby.updateStatus, lobby.challengePlayer);
  // Chess brings its own PartyKit client and its own room (spec §3.1) — a chess
  // move is not a column number, so it cannot ride Connect 4's hook. Both hooks
  // stay mounted for the life of the app; only the one whose game is actually
  // open ever opens a socket, so this costs nothing when you are not playing.
  const chess = useChessGame(lobby.updateStatus, lobby.challengePlayer);

  // createGame is gone from GameConnection (2026-07-09): the manual room-code
  // UI was removed — challenges are the only game entry. joinGame stays (an
  // accepted challenge joins by the received code).
  const gameConnection = useMemo(() => ({
    joinGame: game.joinGame,
    makeMove: game.makeMove,
    sendChat: game.sendChat,
    requestRematch: game.requestRematch,
    leaveGame: game.leaveGame,
    challengePlayer: game.challengePlayer,
    respondToChallenge: lobby.respondToChallenge,
    reconnectLobby: lobby.reconnect,
  }), [game.joinGame, game.makeMove, game.sendChat, game.requestRematch, game.leaveGame, game.challengePlayer, lobby.respondToChallenge, lobby.reconnect]);

  // Same interface, different game. The arcade shell picks between them by the
  // id of the game that is open — every other consumer sees one shape.
  const chessConnection = useMemo(() => ({
    joinGame: chess.joinGame,
    makeMove: chess.makeMove,
    sendChat: chess.sendChat,
    requestRematch: chess.requestRematch,
    leaveGame: chess.leaveGame,
    challengePlayer: chess.challengePlayer,
    respondToChallenge: lobby.respondToChallenge,
    reconnectLobby: lobby.reconnect,
  }), [chess.joinGame, chess.makeMove, chess.sendChat, chess.requestRematch, chess.leaveGame, chess.challengePlayer, lobby.respondToChallenge, lobby.reconnect]);

  return { gameState, gameDispatch, activeDrawerOpen, browserPaneOpen, lobby, game, gameConnection, chessConnection };
}
