// The transcript feed's second readers: files a chat writes go into the session's file list, and a file it sends
// for display opens the panel.
import { guardDirtyEditor } from '../components/artifact-views/dirty-editor-guard';
import React, { useEffect, useRef } from 'react';
import { useChatDispatch } from '../state/chat-context';
import { createArtifactToolUseTracker } from '../state/artifact-tool-use-tracker';
import { createDeliverableAutoOpen } from '../state/deliverable-auto-open';
import { openFilepath } from './useOpenFilepath';
import { getPlatform } from '../platform';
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
  // Ref mirror of artifact state so the (once-registered) tool-use handler can
  // dedup Read-tracking against the session's already-known artifacts without
  // re-subscribing on every reducer tick.
  const artifactStateRef = useRef(artifactState);
  useEffect(() => { artifactStateRef.current = artifactState; }, [artifactState]);

  useEffect(() => {
    // Records the files Claude writes inside a chat's folder (never outside it) and refreshes that chat's file list once per
    // burst (state/artifact-tool-use-tracker.ts). The event carries no folder, so it is read from the registry.
    const artifactTracker = createArtifactToolUseTracker({
      getSessions: () => registry.get().sessions,
      getSessionArtifacts: (sessionId) => artifactStateRef.current.sessionArtifacts[sessionId] ?? [],
      appendVersion: (projectRoot, sessionId, args) =>
        window.claude.artifacts?.appendVersion?.(projectRoot, sessionId, args) ?? Promise.resolve(),
      listSession: (sessionId, projectRoot) =>
        window.claude.artifacts?.listSession?.(sessionId, projectRoot) ?? Promise.resolve(undefined),
      onSessionArtifacts: (sessionId, artifacts) =>
        dispatchArtifact({ type: 'SESSION_ARTIFACTS_LOADED', sessionId, artifacts: artifacts as any }),
    });
    const artifactToolUseHandler = window.claude.on.transcriptEvent?.((event) => {
      artifactTracker.handle(event);
    });

    // A SendUserFile result asking to be shown opens the panel once per reply: the focused chat on desktop only, never for
    // replayed history, never over unsaved edits.
    const deliverableAutoOpen = createDeliverableAutoOpen({
      getFocusedSessionId: () => focusedSessionIdRef.current,
      canAutoOpen: () => getPlatform() === 'electron' && !window.matchMedia?.(NARROW_VIEWPORT_QUERY).matches,
      guard: guardDirtyEditor,
      open: (sid, path) => {
        // Nobody clicked, so the panel waits for the lookup and stays closed on a miss rather than opening empty.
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
