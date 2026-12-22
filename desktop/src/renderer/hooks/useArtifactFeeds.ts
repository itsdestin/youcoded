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
    // Artifact tracker: when Claude writes/edits a file inside the active project
    // root, call appendVersion so the central index is populated, then refresh the
    // session drawer from disk. We piggyback on the existing transcriptEvent
    // subscription — filtering to Write/Edit/MultiEdit tool-use events and only
    // paths inside the session's working directory (external files are never
    // auto-tracked). appendVersion + ensureProject (called inside the IPC handler)
    // are both idempotent, so duplicate events are safe.
    //
    // Note: the transcript event payload does NOT include cwd — only sessionId.
    // We resolve cwd by looking up the session in the sessions state. Because
    // the handler is registered in a useEffect that doesn't re-subscribe on
    // sessions changes, we read the registry to always see fresh data.
    // The handler itself lives in state/artifact-tool-use-tracker.ts (pinned by
    // tests/artifacts/artifact-tool-use-tracker.test.ts). It appends one version
    // per tracked tool call and refreshes the session's drawer list ONCE per
    // burst — see the WHY there for the 2026-08-15 out-of-memory incident.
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

    // Deliverables auto-open (spec 2026-08-25 §3): a SendUserFile result whose
    // call asked for display:"render" opens the panel to its first file — once
    // per reply, focused conversation only, desktop only, never for replayed
    // history, and never over unsaved edits. Same raw event feed as the tracker.
    const deliverableAutoOpen = createDeliverableAutoOpen({
      getFocusedSessionId: () => focusedSessionIdRef.current,
      canAutoOpen: () => getPlatform() === 'electron' && !window.matchMedia?.(NARROW_VIEWPORT_QUERY).matches,
      guard: guardDirtyEditor,
      open: (sid, path) => {
        // drawerOpensImmediately: false — nobody clicked this. Opening the
        // panel before the lookup resolves just shows an empty/list-only
        // viewer for however long resolution takes (measured ~4s on a large
        // workspace); deferred mode reveals the panel already showing the
        // file, or stays silent entirely on a miss.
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

    // NOTE: the artifacts:changed push event is consumed directly by
    // ActiveArtifactView (edit-conflict banner). An earlier App-level
    // subscription here only set a pendingRefresh flag that nothing read —
    // removed as dead state.

    return () => {
      if (artifactToolUseHandler) window.claude.off('transcript:event', artifactToolUseHandler);
      artifactTracker.dispose();
      if (deliverableAutoOpenHandler) window.claude.off('transcript:event', deliverableAutoOpenHandler);
      deliverableAutoOpen.dispose();
    };
  }, [dispatch]);
}
