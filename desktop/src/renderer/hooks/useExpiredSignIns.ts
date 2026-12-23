// Is any connected sign-in expired (the gear's red dot)? Read on app open, when a sign-in finishes and when a reply fails
// with "sign-in failed". No timer, by design.
import { useEffect, useState } from 'react';
import { useSignInPhase } from '../state/provider-sign-in-store';

const recheckers = new Set<() => void>();
/** Call when a reply comes back "sign-in failed". */
export function recheckExpiredSignIns(): void { for (const r of recheckers) r(); }

export function useExpiredSignIns(): boolean {
  const [expired, setExpired] = useState(false);
  const [nonce, setNonce] = useState(0);
  // A sign-in that finishes anywhere is a reason to look again.
  const phases = [useSignInPhase('claude').phase, useSignInPhase('chatgpt').phase, useSignInPhase('openrouter').phase].join();
  useEffect(() => {
    const again = () => setNonce((n) => n + 1);
    recheckers.add(again);
    return () => { recheckers.delete(again); };
  }, []);
  useEffect(() => {
    let alive = true;
    const api = window.claude;
    // A missing channel says nothing, never "expired".
    void Promise.all([
      Promise.resolve(api?.claudeCode?.status?.(nonce > 0 ? { refresh: true } : undefined)).catch(() => null),
      api?.chatgpt?.supported === true ? Promise.resolve(api.chatgpt.status()).catch(() => null) : null,
      Promise.resolve(api?.providers?.list?.()).catch(() => null),
    ]).then(([claude, chatgpt, providers]: any[]) => {
      if (!alive) return;
      setExpired(
        (claude?.state === 'signed-in' && claude.expired === true)
        || (chatgpt?.state === 'signed-out' && chatgpt.expired === true)
        || (Array.isArray(providers) && providers.some((p: any) => p?.type === 'openrouter' && p.hasKey && p.health?.verdict === 'rejected')),
      );
    });
    return () => { alive = false; };
  }, [nonce, phases]);
  return expired;
}
