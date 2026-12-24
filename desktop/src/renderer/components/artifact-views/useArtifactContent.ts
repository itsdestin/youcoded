// The single owner of the artifacts:get read lifecycle. It keeps "loading", "deleted" and
// "read failed" apart (ArtifactContentState) instead of all being content === null.
import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import type { ArtifactContentInfo, ArtifactContentState } from './ActiveArtifactView';
import { rendersFromBytesOnly } from './RendererRegistry';
// Error codes → words, shared with the tapped-path note.
import { describeReadError } from './read-error-copy';
import { plainMessage } from '../../utils/ipc-error';

export interface UseArtifactContentResult {
  content: string | null;
  /** Hosts pass this straight through as onContentChange — saves and
   * external-change refetches update content without re-running the read.
   * Delivering real content also reconciles the phase (missing/error →
   * ready), so a file that reappears on disk recovers without a reselect. */
  setContent: (content: string | null) => void;
  contentInfo: ArtifactContentInfo | null;
  contentState: ArtifactContentState;
  /** Re-runs the read after an error — wired to ErrorState's Retry. */
  retryRead: () => void;
  /** Deliver a WHOLE artifacts:get response — text AND the facts about the text
   * in one call. Prefer this over setContent for anything that came off disk. */
  applyDiskRead: (res: any) => void;
}

/**
 * The path to hand useArtifactContent: null when the host must judge the location first. An
 * unrepaired `../` record holds a RELATIVE absolutePath, which byte viewers would resolve
 * against the app's own folder and call missing; artifacts:get says what really happened.
 */
export function contentPathFor(record: { kind: string; path: string; absolutePath: string | null } | undefined | null): string | null {
  if (!record) return null;
  if (record.kind !== 'internal' && record.absolutePath && !/^(?:[A-Za-z]:[\\/]|[\\/])/.test(record.absolutePath)) return null;
  return record.path;
}

export function useArtifactContent(
  projectRoot: string,
  artifactId: string | null | undefined,
  // Needed to know whether the viewer reads its own bytes BEFORE asking for text.
  artifactPath?: string | null,
): UseArtifactContentResult {
  const [content, setContent] = useState<string | null>(null);
  // What the content string cannot carry: binary sniff, truncated, the file's real size.
  const [contentInfo, setContentInfo] = useState<ArtifactContentInfo | null>(null);
  const [contentState, setContentState] = useState<ArtifactContentState>({ phase: 'loading' });
  // Bumped by Retry.
  const [retryToken, setRetryToken] = useState(0);
  const [selection, setSelection] = useState({ projectRoot, artifactId, artifactPath, retryToken });
  // Reset during render, not in an effect: a new file must never paint with the previous
  // file's state, stale iframe text or old resolvedPath.
  if (selection.projectRoot !== projectRoot || selection.artifactId !== artifactId
      || selection.artifactPath !== artifactPath || selection.retryToken !== retryToken) {
    setSelection({ projectRoot, artifactId, artifactPath, retryToken });
    setContent(null);
    setContentInfo(null);
    setContentState({ phase: 'loading' });
  }

  // A captured callback outlives its selection (even A→B→A or Retry), so every delivery
  // checks its scope is still mounted.
  const deliveryScope = useMemo(() => ({ active: false }), [selection]);
  useLayoutEffect(() => {
    deliveryScope.active = true;
    return () => { deliveryScope.active = false; };
  }, [deliveryScope]);

  useEffect(() => {
    // No selection: park in loading.
    if (!artifactId) {
      setContent(null);
      setContentInfo(null);
      setContentState({ phase: 'loading' });
      return;
    }
    // Byte viewers read through artifacts:read-binary with its own cap; asking for their text
    // would apply the editor's 2 MB cap. Settle as a binary read (which also blocks editing).
    if (artifactPath && rendersFromBytesOnly(artifactPath)) {
      setContent(null);
      setContentInfo({ binary: true });
      setContentState({ phase: 'ready' });
      return;
    }
    let cancelled = false;
    // Clear the previous content first: the viewer remounts, and HtmlView's iframe given an
    // old srcDoc then a new one stays blank.
    setContent(null);
    setContentInfo(null);
    setContentState({ phase: 'loading' });
    window.claude.artifacts.get(projectRoot, artifactId).then((res: any) => {
      if (cancelled || !deliveryScope.active) return;
      if (res && res.ok) {
        setContent(res.content ?? null);
        setContentInfo({ binary: res.binary, truncated: res.truncated, sizeBytes: res.sizeBytes, olderEncoding: res.olderEncoding, secret: res.secret, ...(typeof res.resolvedPath === 'string' ? { resolvedPath: res.resolvedPath } : {}) });
        // Only orphan:true may render "no longer on disk".
        setContentState(res.orphan ? { phase: 'missing' } : { phase: 'ready' });
      } else {
        // Keep code and size: the remote too-large answer renders a file card from them.
        setContentState({ phase: 'error', message: describeReadError(res?.error, res?.code), code: res?.error, sizeBytes: res?.sizeBytes, ...(typeof res?.resolvedPath === 'string' ? { resolvedPath: res.resolvedPath } : {}) });
      }
    }).catch((e: any) => {
      // A rejected invoke is a read failure, not a deletion.
      if (!cancelled && deliveryScope.active) {
        setContentState({ phase: 'error', message: describeReadError(plainMessage(e, 'unknown error')) });
      }
    });
    return () => { cancelled = true; };
  }, [projectRoot, artifactId, artifactPath, retryToken, deliveryScope]);

  const retryRead = useCallback(() => setRetryToken((t) => t + 1), []);

  // Content delivered from outside (the watcher refetch) also flips missing/error to ready,
  // so a recreated file recovers. A null delivery flips nothing: only get() detects deletion.
  const reconciledSetContent = useCallback((next: string | null) => {
    if (!deliveryScope.active) return;
    setContent(next);
    if (next !== null) {
      setContentState((prev) =>
        prev.phase === 'missing' || prev.phase === 'error' ? { phase: 'ready' } : prev);
    }
  }, [deliveryScope]);

  // Content and metadata always together: a stale sizeBytes would keep Edit on a file grown
  // past the cap, and saving would write the prefix over it. Callers rely on this callback's
  // identity changing with selection and Retry, not while typing.
  const applyDiskRead = useCallback((res: any) => {
    if (!deliveryScope.active || !res || !res.ok || res.orphan) return;
    setContent(res.content ?? null);
    setContentInfo({ binary: res.binary, truncated: res.truncated, sizeBytes: res.sizeBytes, olderEncoding: res.olderEncoding, secret: res.secret, ...(typeof res.resolvedPath === 'string' ? { resolvedPath: res.resolvedPath } : {}) });
    setContentState({ phase: 'ready' });
  }, [deliveryScope]);

  return { content, setContent: reconciledSetContent, contentInfo, contentState, retryRead, applyDiskRead };
}
