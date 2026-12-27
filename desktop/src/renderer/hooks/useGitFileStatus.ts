// Footer data for the git surface: git:file-status for the open file, refreshed on
// artifacts:changed (worktree edits), git:changed (.git and the repo's own ignore rules) and coming back to the window. Where
// git is refused every call rejects and the hook settles to null.
import { useEffect, useRef, useState } from 'react';
import type { GitFileStatusResult } from '../../shared/git-types';
import { REMOTE_RECONNECTED_EVENT } from '../remote-events';

// One answer costs three git subprocesses, and artifacts:changed arrives in bursts.
// git:changed is not debounced (see below).
const REFRESH_DEBOUNCE_MS = 300;

// Ignore-rule files change what counts as untracked for any file, so the per-file filter
// lets them through (matches the path form of the id only).
const IGNORE_RULE_FILE = /(^|[/\\])\.git(ignore|attributes)$/;

/** Can this artifacts:changed event alter what git says about the open file? Another file's edit cannot; a null
 *  id means the sender could not name the file (exclude handler, Android append-version). */
export function changeTouchesFile(evt: any, projectRoot: string, relPath: string, artifactId?: string | null): boolean {
  if (evt?.projectRoot !== projectRoot || evt.kind === 'list') return false;
  const id = evt?.artifactId;
  return id == null || IGNORE_RULE_FILE.test(id) || id === relPath || id === artifactId;
}

export function useGitFileStatus(
  projectRoot: string,
  relPath: string | null,
  enabled: boolean,
  // The watcher reports a tracked file by sidecar id, others by relative path.
  artifactId?: string | null,
): GitFileStatusResult | null {
  const [status, setStatus] = useState<GitFileStatusResult | null>(null);
  // The file the answer is for: a new artifactId for the same file keeps the answer on screen.
  const answeredFor = useRef<string | null>(null);

  useEffect(() => {
    const fileKey = enabled && relPath && projectRoot ? `${projectRoot}\0${relPath}` : null;
    if (answeredFor.current !== fileKey || fileKey === null) setStatus(null);
    answeredFor.current = fileKey;
    if (!fileKey) return;
    const api = (window as any).claude?.git;
    if (!api?.fileStatus) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const refresh = () => {
      api.fileStatus(projectRoot, relPath)
        .then((r: GitFileStatusResult) => { if (alive) setStatus(r?.ok ? r : null); })
        .catch(() => { if (alive) setStatus(null); });
    };
    const refreshSoon = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { timer = null; refresh(); }, REFRESH_DEBOUNCE_MS);
    };
    refresh();   // the first answer is immediate; only the re-reads are debounced
    // benign: the footer still refreshes when files change
    const watch = () => Promise.resolve(api.watch?.(projectRoot, relPath)).catch(() => {});
    let watching = watch();
    // The computer forgets a phone's watch when its connection drops.
    const onReconnect = () => { watching = watch(); refresh(); };
    window.addEventListener(REMOTE_RECONNECTED_EVENT, onReconnect);
    // An ignore file in a folder between here and the repo's own is not watched.
    window.addEventListener('focus', refreshSoon);
    // git:changed stays unfiltered (any commit or checkout changes the branch and history) and
    // undebounced (producers already coalesce; GitReviewView above must not disagree).
    const offGit = api.onChanged?.(() => refresh()) ?? (() => {});
    const offArtifacts = window.claude?.artifacts?.onChanged?.((evt: any) => {
      if (changeTouchesFile(evt, projectRoot, relPath!, artifactId)) refreshSoon();
    }) ?? (() => {});

    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
      window.removeEventListener(REMOTE_RECONNECTED_EVENT, onReconnect);
      window.removeEventListener('focus', refreshSoon);
      offGit();
      offArtifacts();
      // After the answer, or a quick leave would arrive before the watch it ends.
      void watching.then(() => api.unwatch?.(projectRoot, relPath)).catch(() => {}); // benign: the window's watches go when it does
    };
  }, [projectRoot, relPath, enabled, artifactId]);

  return status;
}
