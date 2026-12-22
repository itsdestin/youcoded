import { useEffect, useState } from 'react';
import { canonicalize } from '../../shared/artifacts/canonicalize';

export interface ActiveProject {
  id: string;
  name: string;
  path: string;
}

/** The session's project (id/name/path) for the artifact drawer's save, resolved when enabled. On any miss it falls back to
*  the raw cwd: the save handler takes a filesystem path. Shared by ChatView and TerminalRightSlot. */
export function useActiveProject(cwd: string | undefined, enabled: boolean): ActiveProject | null {
  const [activeProject, setActiveProject] = useState<ActiveProject | null>(null);

  useEffect(() => {
    if (!enabled || !cwd) {
      setActiveProject(null);
      return;
    }
    let cancelled = false;
    window.claude.artifacts.listProjectsIndex().then((res: any) => {
      if (cancelled) return;
      if (!res || !res.ok || !Array.isArray(res.projects)) {
        setActiveProject({ id: '', name: 'project', path: cwd });
        return;
      }
      // Windows backslashes.
      const normalizedCwd = cwd.replace(/\\/g, '/');
      // The index stores canonical paths (lowercased drive letter, no trailing slash).
      const canonicalCwd = canonicalize(cwd, null);
      const candidate = (res.projects as ActiveProject[]).find(
        (p) => p.path === cwd || p.path === normalizedCwd || p.path === normalizedCwd.toLowerCase()
          || p.path === canonicalCwd,
      );
      setActiveProject(candidate ?? { id: '', name: 'project', path: cwd });
    }).catch(() => {
      // IPC failure: still give the cwd.
      if (!cancelled && cwd) setActiveProject({ id: '', name: 'project', path: cwd });
    });
    return () => { cancelled = true; };
  }, [cwd, enabled]);

  return activeProject;
}
