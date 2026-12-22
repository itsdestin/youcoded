import { useEffect, useState } from 'react';
import type { ResolvedConversation } from '../../shared/chatsearch-refs';

export interface ResolvedState {
  results: ResolvedConversation[];
  loading: boolean;
  unavailable: boolean;
}

/**
* Resolve short ids against the chatsearch index. Keyed on the JOINED ids: the array is new every render and would cancel the
* lookup forever. `[]` makes no call at all.
*/
export function useResolvedConversations(ids: string[]): ResolvedState {
  const key = ids.join(' ');
  const [state, setState] = useState<ResolvedState>(
    key ? { results: [], loading: true, unavailable: false } : { results: [], loading: false, unavailable: false },
  );
  useEffect(() => {
    if (!key) { setState({ results: [], loading: false, unavailable: false }); return; }
    let cancelled = false;
    setState({ results: [], loading: true, unavailable: false });
    (async () => {
      try {
        const res = await window.claude.chatsearch.resolve(key.split(' '));
        if (cancelled) return;
        setState(res?.ok ? { results: res.results, loading: false, unavailable: false } : { results: [], loading: false, unavailable: true });
      } catch {
        if (!cancelled) setState({ results: [], loading: false, unavailable: true });
      }
    })();
    return () => { cancelled = true; };
  }, [key]);
  return state;
}
