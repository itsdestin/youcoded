// The usage view's two reads. Fetched while something showing them is on screen, never otherwise.
import { useCallback, useEffect, useState } from 'react';
import type { UsageAccounts, UsageHistory } from '../../../shared/usage-types';

/** The computer's own window counts usage; a phone or browser keeps its website links instead. */
export const usageSupported = (): boolean => window.claude?.usage?.supported === true;

const ACCOUNTS_EVERY_MS = 60_000;
const READING_EVERY_MS = 3000;

/** Limits and balances as they stand now. null until read, and `{}` when they cannot be: a line that cannot be
 *  answered is absent rather than wrong. */
export function useUsageAccounts(): UsageAccounts | null {
  const [accounts, setAccounts] = useState<UsageAccounts | null>(null);
  useEffect(() => {
    if (!usageSupported()) return;
    let live = true;
    const read = () => window.claude.usage.accounts().then(
      (a) => { if (live) setAccounts(a ?? {}); },
      () => { if (live) setAccounts((held) => held ?? {}); },
    );
    void read();
    const every = setInterval(() => { if (document.visibilityState === 'visible') void read(); }, ACCOUNTS_EVERY_MS);
    return () => { live = false; clearInterval(every); };
  }, []);
  return accounts;
}

export function useUsageHistory(): { history: UsageHistory | null; failed: boolean; retry: () => void } {
  const [history, setHistory] = useState<UsageHistory | null>(null);
  const [failed, setFailed] = useState(false);
  const [round, setRound] = useState(0);
  const retry = useCallback(() => { setFailed(false); setHistory(null); setRound((n) => n + 1); }, []);
  useEffect(() => {
    let live = true;
    let again: ReturnType<typeof setTimeout> | undefined;
    const read = () => window.claude.usage.history().then(
      (h) => {
        if (!live) return;
        if (!h) { setFailed(true); return; }
        setHistory(h);
        // Claude Code's records are still being read: the numbers fill in on their own.
        if (h.stillReading) again = setTimeout(read, READING_EVERY_MS);
      },
      () => { if (live) setFailed(true); },
    );
    void read();
    return () => { live = false; clearTimeout(again); };
  }, [round]);
  return { history, failed, retry };
}
