import { useEffect, useMemo, useState } from 'react';
import { namingApi } from './naming-api';

/**
 * Apply names renamed in THIS window to an already-fetched list (renaming a saved session
 * broadcasts nothing). Projected before render, so label, title and filter agree.
 */
export function useRenamedSessions(sources: Record<string, string>) {
  const [names, setNames] = useState<Record<string, { title: string; source: string }>>({});
  useEffect(() => {
    if (!namingApi()) return;
    const update = (event: Event) => {
      const { id, title } = (event as CustomEvent<{ id: string; title: string }>).detail;
      setNames((old) => ({ ...old, [id]: { title, source: sources[id] } }));
    };
    window.addEventListener('youcoded:session-renamed', update);
    return () => window.removeEventListener('youcoded:session-renamed', update);
  }, [sources]);
  // Only bridges a stale snapshot: once it advances, its own name wins.
  return useMemo(() => Object.fromEntries(Object.entries(names)
    .filter(([id, value]) => value.source === sources[id])
    .map(([id, value]) => [id, value.title])), [names, sources]);
}
