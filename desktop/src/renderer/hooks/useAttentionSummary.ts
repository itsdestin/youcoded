import { useEffect, useRef, useState } from 'react';
import type { AttentionSummary } from '../../shared/types';

const EMPTY: AttentionSummary = { anyNeedsAttention: false, perSession: {} };

/**
* Main's merge of every window's finished dot colours. status:data's attentionMap only says
* red or amber; this can say green. Pull first, then subscribe: the push fires only on change.
*/
export function useAttentionSummary(): AttentionSummary {
  const [summary, setSummary] = useState<AttentionSummary>(EMPTY);
  // Re-render only when a colour or "needs you" changes, not on every push from a peer window.
  const signatureRef = useRef<string>('');
  useEffect(() => {
    let cancelled = false;
    // Shape guard: the workbench mock answers unimplemented channels with `[]`.
    const accept = (s: unknown) => {
      if (cancelled || !s || typeof s !== 'object') return;
      const perSession = (s as AttentionSummary).perSession;
      if (!perSession || typeof perSession !== 'object') return;
      const signature = `${(s as AttentionSummary).anyNeedsAttention}|${Object.keys(perSession).sort()
        .map((id) => `${id}:${perSession[id]?.status ?? ''}`).join(',')}`;
      if (signature === signatureRef.current) return;
      signatureRef.current = signature;
      setSummary(s as AttentionSummary);
    };
    try {
      Promise.resolve(window.claude?.attention?.getSummary?.()).then(accept).catch(() => {});
    } catch { /* bridge not exposed yet — the push below still lands */ }
    // Buddy windows may not have the preload yet.
    if (!window.claude?.buddy?.onAttentionSummary) return () => { cancelled = true; };
    const unsub = window.claude.buddy.onAttentionSummary(accept as (s: AttentionSummary) => void);
    return () => { cancelled = true; unsub?.(); };
  }, []);
  return summary;
}
