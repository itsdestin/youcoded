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
  // Games, Files and Browser share one right slot: each effect keys on the OTHER pane only.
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
  const browserPaneOpen = useBrowserRightPane(sessionId, activeDrawerOpen, gameState.panelOpen,
    () => sessionId && dispatchArtifact({ type: 'DRAWER_CLOSED', sessionId }), () => gameDispatch({ type: 'TOGGLE_PANEL' }));
  // Mirrored to <html data-pane> (a fixed word) for the freeze recorder.
  const openPane = activeDrawerOpen ? 'files' : browserPaneOpen ? 'browser' : gameState.panelOpen ? 'game' : '';
  useEffect(() => {
    if (openPane) document.documentElement.dataset.pane = openPane;
    else delete document.documentElement.dataset.pane;
  }, [openPane]);
  // Only the leader opens the lobby, or one person appears several times.
  const lobbyLeader = getCapabilities().nativeWindows ? isLeader : true;  // one-window screens have no leader
  const lobby = usePresence(lobbyLeader);
  const game = usePartyGame(lobby.updateStatus, lobby.challengePlayer);
  // Chess has its own room; only the open game's opens a socket.
  const chess = useChessGame(lobby.updateStatus, lobby.challengePlayer);

  // No createGame: a challenge is the only way in.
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

  // Same interface; the arcade shell picks by game id.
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
