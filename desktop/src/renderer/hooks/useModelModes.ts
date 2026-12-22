import { useEffect, useState } from 'react';

/**
* Saved Fast and Effort for the status chips. `read` stays false until a real answer, so chips hide instead of showing
* defaults as a choice; a failed answer keeps what is there. Re-reads when `reloadKey` changes.
*/
export function useModelModes(reloadKey: unknown) {
  const [fast, setFast] = useState(false);
  const [effort, setEffort] = useState('auto');
  const [read, setRead] = useState(false);
  useEffect(() => {
    const api = window.claude?.modes;
    if (!api) return;
    let cancelled = false;
    Promise.resolve(api.get()).then((m: { fast?: boolean; effort?: string }) => {
      if (cancelled || !m || typeof m !== 'object') return;
      setFast(!!m.fast);
      if (m.effort) setEffort(m.effort);
      setRead(true);
    }).catch(() => { /* stay hidden / keep last values — silence over a false notice */ });
    return () => { cancelled = true; };
  }, [reloadKey]);
  return { fast, effort, read };
}
