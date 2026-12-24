// The files panel of a chat another device runs: this device's synced copy of the chat's project, when it has one. Every file and folder the panel then
// reads is this device's own, so it is the ordinary panel. A project that is not synced here keeps the one-line notice.
import { useEffect, useRef, useState } from 'react';
import { useChatState } from '../../state/chat-context';
import { useArtifactDispatch } from '../../state/ArtifactContext';
import { useWatchState } from '../../state/watch-state';
import { setChatCopyFolder } from '../../utils/chat-shell';
import { createArtifactToolUseTracker, type ArtifactToolUseTracker } from '../../state/artifact-tool-use-tracker';

/** The chat's folder in this device's copy; null when there is none, undefined while being asked. Asked again whenever the panel is opened. */
export function useCopyFolder(sessionId: string, ask: boolean): string | null | undefined {
  const chatId = useWatchState(sessionId)?.chatId;
  const [folder, setFolder] = useState<string | null | undefined>(undefined);
  useEffect(() => { setFolder(undefined); }, [chatId]);
  useEffect(() => {
    if (!ask) return undefined;
    let live = true;
    const asked = chatId ? window.claude.mesh?.watchedFiles?.({ chatId, paths: [] }) : undefined;
    if (!asked) { setFolder(null); return undefined; }
    void asked.then((r) => {
      if (!live) return;
      setChatCopyFolder(sessionId, r.ok ? r.folder : null);
      setFolder(r.ok ? r.folder : null);
    }, () => { if (live) setFolder(null); });
    return () => { live = false; };
  }, [chatId, ask]);
  return folder;
}

const pathsOf = (tool: string, input: Record<string, unknown>): string[] =>
  (tool === 'SendUserFile' ? (Array.isArray(input.files) ? input.files : []) : [input.file_path ?? input.path])
    .filter((p): p is string => typeof p === 'string' && p.length > 0);

/**
 * Records, in the COPY's own file list, the files the watched chat's tool calls name (the running device's list does not travel). Draws nothing.
 * WHY from the conversation on screen and through the live tracker: it covers the history already loaded and what arrives after, and records each call once.
 */
export function WatchedFileRecords({ sessionId, folder }: { sessionId: string; folder: string }) {
  const chatId = useWatchState(sessionId)?.chatId;
  const toolCalls = useChatState(sessionId).toolCalls;
  const dispatch = useArtifactDispatch();
  const tracker = useRef<ArtifactToolUseTracker | null>(null);
  const done = useRef(new Set<string>());
  useEffect(() => {
    done.current = new Set();
    tracker.current = createArtifactToolUseTracker({
      getSessions: () => [{ id: sessionId, cwd: folder }],
      getSessionArtifacts: () => [],
      appendVersion: (root, id, args) => window.claude.artifacts.appendVersion(root, id, args),
      listSession: (id, root) => window.claude.artifacts.listSession(id, root),
      onSessionArtifacts: (id, artifacts) => dispatch({ type: 'SESSION_ARTIFACTS_LOADED', sessionId: id, artifacts: artifacts as never }),
    });
    return () => { tracker.current?.dispose(); tracker.current = null; };
  }, [sessionId, folder, dispatch]);
  useEffect(() => {
    if (!chatId) return undefined;
    // (a delivery is recorded only once it is known to have gone through)
    const fresh = [...toolCalls.values()].filter((c) => !done.current.has(c.toolUseId) && (c.toolName !== 'SendUserFile' || c.status === 'complete') && pathsOf(c.toolName, c.input).length > 0);
    if (fresh.length === 0) return undefined;
    let live = true;
    void window.claude.mesh?.watchedFiles?.({ chatId, paths: fresh.flatMap((c) => pathsOf(c.toolName, c.input)) }).then((r) => {
      if (!live || !r.ok) return;
      const here = new Map(r.files.map((f) => [f.path, f.here]));
      for (const c of fresh) {
        const files = pathsOf(c.toolName, c.input).map((p) => here.get(p)).filter((p): p is string => !!p);
        if (files.length === 0) continue;   // not in the copy (yet): asked again at the next change
        done.current.add(c.toolUseId);
        const data = { toolUseId: c.toolUseId, toolName: c.toolName, toolInput: c.toolName === 'SendUserFile' ? { ...c.input, files } : { ...c.input, file_path: files[0] } };
        tracker.current?.handle({ type: 'tool-use', sessionId, data } as never);
        if (c.toolName === 'SendUserFile') tracker.current?.handle({ type: 'tool-result', sessionId, data: { toolUseId: c.toolUseId } } as never);
      }
    }, () => { /* benign: asked again at the next change */ });
    return () => { live = false; };
  }, [toolCalls, chatId, sessionId]);
  return null;
}
