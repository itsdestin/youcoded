// The transcript feed's second readers: written files join the session's file list; a sent-for-display file opens the panel.
import { guardDirtyEditor } from '../components/artifact-views/dirty-editor-guard';
import React, { useEffect, useRef } from 'react';
import { useChatDispatch } from '../state/chat-context';
import { createArtifactToolUseTracker } from '../state/artifact-tool-use-tracker';
import { createDeliverableAutoOpen } from '../state/deliverable-auto-open';
import { openFilepath } from './useOpenFilepath';
import { refreshMissingArtifacts, checkableArtifactIds } from './useMissingArtifacts';
import type { ArtifactRecord } from '../../shared/artifacts/types';
import { getPlatform } from '../platform';
import { isWatchedChat } from '../state/watch-state';
import { NARROW_VIEWPORT_QUERY } from './use-narrow-viewport';
import type { SessionRegistry } from './useSessionRegistry';
import type { ArtifactState } from '../state/artifact-tracker';
import type { ArtifactAction } from '../state/artifact-actions';

export function useArtifactFeeds({ registry, artifactState, dispatchArtifact, focusedSessionIdRef }: {
  registry: SessionRegistry;
  artifactState: ArtifactState;
  dispatchArtifact: React.Dispatch<ArtifactAction>;
  focusedSessionIdRef: { current: string | null };
}) {
  const dispatch = useChatDispatch();
  // Ref mirror for the once-registered handler.
  const artifactStateRef = useRef(artifactState);
  useEffect(() => { artifactStateRef.current = artifactState; }, [artifactState]);

  useEffect(() => {
    // Only writes inside the chat's folder; one refresh per burst. The event carries no folder, so it comes from the registry.
    const artifactTracker = createArtifactToolUseTracker({
      getSessions: () => registry.get().sessions,
      getSessionArtifacts: (sessionId) => artifactStateRef.current.sessionArtifacts[sessionId] ?? [],
      appendVersion: (projectRoot, sessionId, args) =>
        window.claude.artifacts?.appendVersion?.(projectRoot, sessionId, args) ?? Promise.resolve(),
      listSession: (sessionId, projectRoot) =>
        window.claude.artifacts?.listSession?.(sessionId, projectRoot) ?? Promise.resolve(undefined),
      onSessionArtifacts: (sessionId, artifacts) => {
        dispatchArtifact({ type: 'SESSION_ARTIFACTS_LOADED', sessionId, artifacts: artifacts as any });
        // Asked again here: a command that deleted a file raises no event, and the answer is cached.
        const cwd = registry.get().sessions.find((s) => s.id === sessionId)?.cwd;
        if (cwd) void refreshMissingArtifacts(cwd, checkableArtifactIds(artifacts as ArtifactRecord[]));
      },
      isWatched: isWatchedChat,
    });
    const artifactToolUseHandler = window.claude.on.transcriptEvent?.((event) => {
      artifactTracker.handle(event);
    });

    // Opens the panel once per reply: focused desktop chat only, never for replayed history or over unsaved edits.
    const deliverableAutoOpen = createDeliverableAutoOpen({
      getFocusedSessionId: () => focusedSessionIdRef.current,
      canAutoOpen: () => getPlatform() === 'electron' && !window.matchMedia?.(NARROW_VIEWPORT_QUERY).matches,
      guard: guardDirtyEditor,
      open: (sid, path) => {
        // Nobody clicked: stay closed on a lookup miss.
        void openFilepath(
          { state: artifactStateRef.current, dispatch: dispatchArtifact },
          sid,
          path,
          { drawerOpensImmediately: false }
        );
      },
    });
    const deliverableAutoOpenHandler = window.claude.on.transcriptEvent?.((event) => {
      deliverableAutoOpen.handle(event);
    });


    return () => {
      if (artifactToolUseHandler) window.claude.off('transcript:event', artifactToolUseHandler);
      artifactTracker.dispose();
      if (deliverableAutoOpenHandler) window.claude.off('transcript:event', deliverableAutoOpenHandler);
      deliverableAutoOpen.dispose();
    };
  }, [dispatch]);
}
