// The files panel of a chat another device runs: this device's synced copy of the chat's project, when it has one. Every file and folder the panel then
// reads is this device's own, so it is the ordinary panel. A project that is not synced here keeps the one-line notice.
import { useEffect, useRef, useState } from 'react';
import { useChatState } from '../../state/chat-context';
import { useArtifactDispatch } from '../../state/ArtifactContext';
import { useWatchState } from '../../state/watch-state';
import { setChatCopyFolder } from '../../utils/chat-shell';
import { createArtifactToolUseTracker, type ArtifactToolUseTracker } from '../../state/artifact-tool-use-tracker';
import type { ArtifactRecord } from '../../../shared/artifacts/types';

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

type Call = { toolUseId: string; toolName: string; input: Record<string, unknown>; status: string };
const RETRY_MS = 3000;
/** How often a file that is not in the copy yet is looked for again: about a minute. */
const PLACE_TRIES = 20;

/**
 * The files the running device lists for the chat, as the calls that made them. WHY asked for at all: a long chat loads only its newest part here,
 * and that device's own list has every file.
 */
function useTheirFiles(sessionId: string): Call[] {
  const [calls, setCalls] = useState<Call[]>([]);
  useEffect(() => {
    let live = true;
    let again: ReturnType<typeof setTimeout> | undefined;
    setCalls([]);
    const ask = (): void => void window.claude.mesh?.watchCall?.(sessionId, 'artifacts:list-session').then((r) => {
      if (!live) return;
      // (an app that cannot answer this is not asked again: the chat on screen still names its files)
      if (!r.ok) { if (r.reason !== 'not-allowed' && r.reason !== 'update-needed') again = setTimeout(ask, RETRY_MS); return; }
      const rows = (r.result as { artifacts?: ArtifactRecord[] } | null)?.artifacts ?? [];
      setCalls(rows.flatMap((a) => {
        const file = a.kind === 'external' ? a.absolutePath : a.path;
        const v = a.versions.find((x) => x.type !== 'read') ?? a.versions[0];
        if (!file || !v) return [];
        const toolName = v.type === 'delivered' ? 'SendUserFile' : v.type === 'create' ? 'Write' : v.type === 'read' ? 'Read' : 'Edit';
        return [{ toolUseId: v.toolUseId ?? `their-${a.id}`, toolName, input: toolName === 'SendUserFile' ? { files: [file] } : { file_path: file }, status: 'complete' }];
      }));
    }, () => { /* benign: the chat on screen still names its files */ });
    ask();
    return () => { live = false; clearTimeout(again); };
  }, [sessionId]);
  return calls;
}

/**
 * Records, in the COPY's own file list, the files the watched chat made: what its tool calls and its helpers' calls on screen name, and what the running
 * device lists. Draws nothing. WHY through the live tracker: it records each call once.
 */
export function WatchedFileRecords({ sessionId, folder }: { sessionId: string; folder: string }) {
  const chatId = useWatchState(sessionId)?.chatId;
  const toolCalls = useChatState(sessionId).toolCalls;
  const theirs = useTheirFiles(sessionId);
  const [look, setLook] = useState(0);
  const tries = useRef(0);
  useEffect(() => { tries.current = 0; }, [toolCalls, theirs]);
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
    // (a file is recorded only once its call is known to have gone through, so a call still running is looked at again)
    const onScreen = [...toolCalls.values()].flatMap((c): Call[] => [c, ...(c.subagentSegments ?? []).flatMap((s) => (s.type === 'tool' ? [s as Call] : []))]);
    const fresh = [...new Map([...theirs, ...onScreen].map((c) => [c.toolUseId, c])).values()].filter((c) => !done.current.has(c.toolUseId) && (c.toolName === 'Read' || c.status === 'complete') && pathsOf(c.toolName, c.input).length > 0);
    if (fresh.length === 0) return undefined;
    let live = true;
    let again: ReturnType<typeof setTimeout> | undefined;
    void window.claude.mesh?.watchedFiles?.({ chatId, paths: fresh.flatMap((c) => pathsOf(c.toolName, c.input)) }).then((r) => {
      if (!live || !r.ok) return;
      const here = new Map(r.files.map((f) => [f.path, f.here]));
      for (const c of fresh) {
        const files = pathsOf(c.toolName, c.input).map((p) => here.get(p)).filter((p): p is string => !!p);
        if (files.length === 0) continue;   // not in the copy (yet): looked for again
        done.current.add(c.toolUseId);
        const data = { toolUseId: c.toolUseId, toolName: c.toolName, toolInput: c.toolName === 'SendUserFile' ? { ...c.input, files } : { ...c.input, file_path: files[0] } };
        tracker.current?.handle({ type: 'tool-use', sessionId, data } as never);
        tracker.current?.handle({ type: 'tool-result', sessionId, data: { toolUseId: c.toolUseId } } as never);
      }
      // WHY on a timer too: the file often arrives after the last thing said in the chat
      if (fresh.some((c) => !done.current.has(c.toolUseId)) && tries.current++ < PLACE_TRIES) again = setTimeout(() => setLook((n) => n + 1), RETRY_MS);
    }, () => { /* benign: asked again at the next change */ });
    return () => { live = false; clearTimeout(again); };
  }, [toolCalls, theirs, look, chatId, sessionId]);
  return null;
}
